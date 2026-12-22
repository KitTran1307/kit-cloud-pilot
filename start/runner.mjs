// The process side of `start`: give claude a terminal and relay its output. Windows: the built-in ConPTY through
// Windows PowerShell (conpty.ps1), nothing to install; Python's pty_run.py is the fallback there and the way on macOS/Linux.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { setting } from '../hub/lib/config.mjs';
import { resolveExe, resolveSystemExe, safeCwd } from '../hub/lib/exe.mjs';
import { StartError } from './lib.mjs';

export const PTY_SCRIPT = fileURLToPath(new URL('./pty_run.py', import.meta.url));
export const CONPTY_SCRIPT = fileURLToPath(new URL('./conpty.ps1', import.meta.url));
const PROBE = "import sys; print(str(sys.version_info[0]) + '.' + str(sys.version_info[1]))";
const MIN_PYTHON = [3, 7];

// The pywinpty release installed into the Windows venv. Pinned (not "latest"): this is the version the terminal helper
// was tried with, so a later release cannot change how claude is started. To move to a newer one: try it in a scratch
// venv (CLOUD_PILOT_PYTHON=<that venv>\Scripts\python.exe), then change this line and the version in start/README.md.
// (pip's --require-hashes could pin the files too; not done, since the hashes differ per Python version and platform.)
export const PYWINPTY_SPEC = 'pywinpty==3.1.2';

// Programs are started by full path (found on PATH without looking in the current folder) and from the home folder, so a
// repository that holds a python.exe or py.exe cannot supply the interpreter.
const defaultExec = (cmd, args, opts = {}) => execFileSync(resolveExe(cmd), args, {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 30000, cwd: safeCwd(), ...opts,
});

const quote = (s) => (/[\s"]/.test(s) ? `"${s}"` : s);
const shown = (python) => [python.cmd, ...python.args].map(quote).join(' ');

// The Pythons to try, in order. CLOUD_PILOT_PYTHON replaces the list.
export function pythonCandidates(env = process.env, platform = process.platform) {
  const forced = setting('PYTHON', env);
  if (forced) return [{ cmd: forced, args: [] }];
  const list = [{ cmd: 'python3', args: [] }, { cmd: 'python', args: [] }];
  if (platform === 'win32') list.push({ cmd: 'py', args: ['-3'] });
  return list;
}

// The first candidate that runs and is Python 3.7 or newer: { cmd, args, version } or null. A Windows Store stub
// ("python was not found") prints no version, so it never counts.
export function findPython({ env = process.env, platform = process.platform, exec = defaultExec } = {}) {
  for (const c of pythonCandidates(env, platform)) {
    try {
      const m = /^(\d+)\.(\d+)/.exec(String(exec(c.cmd, [...c.args, '-I', '-c', PROBE])).trim());
      if (m && (Number(m[1]) > MIN_PYTHON[0] || (Number(m[1]) === MIN_PYTHON[0] && Number(m[2]) >= MIN_PYTHON[1]))) return { ...c, version: `${m[1]}.${m[2]}` };
    } catch { /* not this one */ }
  }
  return null;
}

// Whether this Python can open a pseudo-terminal (on Windows: has pywinpty).
export function canPty(python, exec = defaultExec) {
  try {
    exec(python.cmd, [...python.args, '-I', PTY_SCRIPT, '--check']);
    return true;
  } catch {
    return false;
  }
}

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// A lock nobody has touched for this long belongs to a dead process. The holder touches it before and after each step
// (see below), and one step (creating the venv 2 min, pip 10 min) never runs longer than 10 minutes.
export const VENV_LOCK_STALE_MS = 15 * 60_000;
export const VENV_LOCK_WAIT_MS = 5 * 60_000;

// One process at a time sets up the venv; the others wait for it, then find it ready. `fn(touch)` gets a function that
// renews the lock's timestamp: call it between steps so a slow setup is not taken for a dead one.
export function withVenvLock(dir, fn, { staleMs = VENV_LOCK_STALE_MS, waitMs = VENV_LOCK_WAIT_MS, sleep = sleepMs } = {}) {
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, 'venv.lock');
  const started = Date.now();
  for (;;) {
    try { mkdirSync(lock); break; } catch {
      try { if (Date.now() - statSync(lock).mtimeMs > staleMs) rmSync(lock, { recursive: true, force: true }); } catch { /* gone */ }
      if (Date.now() - started > waitMs) throw new StartError(`another process has been setting up pywinpty for ${Math.round(waitMs / 60_000)} minutes; delete ${lock} if it is stale and retry`);
      sleep(500);
    }
  }
  const touch = () => { try { const now = new Date(); utimesSync(lock, now, now); } catch { /* the lock is gone: nothing to renew */ } };
  try { return fn(touch); } finally { rmSync(lock, { recursive: true, force: true }); }
}

const GET_PYTHON = {
  darwin: 'run "xcode-select --install" (it brings python3)',
  linux: 'install the python3 package of your distribution',
};

// The Python to build on, or a StartError that says what to install.
function basePython({ env, platform, exec }) {
  const base = findPython({ env, platform, exec });
  if (!base) {
    throw new StartError(setting('PYTHON', env)
      ? `CLOUD_PILOT_PYTHON is set to "${setting('PYTHON', env)}", which is not a working Python 3.7 or newer`
      : `Python 3.7 or newer is required to give claude a terminal, and none was found: ${GET_PYTHON[platform] ?? 'install it from https://www.python.org/downloads/ (python3, python or "py -3" must run)'}, or set CLOUD_PILOT_PYTHON to a Python 3 executable`);
  }
  if (platform !== 'win32' && !canPty(base, exec)) throw new StartError(`this Python (${shown(base)}) has no "pty" module: use a standard Python 3 build for macOS or Linux, or set CLOUD_PILOT_PYTHON`);
  return base;
}

// For `doctor`: whether `start` will have a terminal, installing nothing: { ok } or { ok: false, problem }. On Windows a
// plain Python is enough: `start` adds pywinpty by itself.
export function checkTerminal({ env = process.env, platform = process.platform, exec = defaultExec } = {}) {
  if (platform === 'win32' && !setting('PYTHON', env) && canConpty(exec, env)) return { ok: true };
  try { basePython({ env, platform, exec }); return { ok: true }; } catch (err) { return { ok: false, problem: err.message }; }
}

// The Python that will run pty_run.py. macOS and Linux: any Python 3. Windows: one that has pywinpty, else a venv
// under <data dir>/venv, created once and reused.
export function preparePython({ env = process.env, platform = process.platform, dataDir, exec = defaultExec, exists = existsSync } = {}) {
  const base = basePython({ env, platform, exec });
  if (platform !== 'win32') return base;
  if (canPty(base, exec)) return base; // pywinpty is already there
  const venv = join(dataDir, 'venv');
  const venvPython = { cmd: join(venv, 'Scripts', 'python.exe'), args: [] };
  const ready = () => exists(venvPython.cmd) && canPty(venvPython, exec);
  if (ready()) return venvPython;
  const manual = `Run these once, then retry:\n  ${shown(base)} -m venv "${venv}"\n  "${venvPython.cmd}" -m pip install ${PYWINPTY_SPEC}`;
  withVenvLock(dataDir, (touch) => {
    if (ready()) return;
    const step = (what, cmd, args, timeout) => {
      touch(); // the lock is renewed before and after each step: only a lock nobody has touched for VENV_LOCK_STALE_MS is stale
      try { exec(cmd, args, { timeout }); } catch (err) {
        const detail = String(err?.stderr || err?.message || err).trim().split('\n').slice(-3).join(' | ').slice(0, 400);
        throw new StartError(`could not set up pywinpty, which Windows needs to give claude a terminal (${what} failed: ${detail}). ${manual}`);
      }
      touch();
    };
    if (!exists(venvPython.cmd)) step('creating the virtual environment', base.cmd, [...base.args, '-I', '-m', 'venv', '--clear', venv], 120000);
    step('installing pywinpty', venvPython.cmd, ['-I', '-m', 'pip', 'install', '--disable-pip-version-check', '--quiet', '--only-binary=:all:', PYWINPTY_SPEC], 600000);
    if (!canPty(venvPython, exec)) throw new StartError(`pywinpty was installed but cannot be imported. ${manual}`);
  });
  return venvPython;
}

// The ConPTY helper: conpty.ps1 run by Windows PowerShell as an encoded command (so no execution policy applies to a
// script file). Same protocol as pty_run.py.
export function conptyHelper(read = readFileSync) {
  const encoded = Buffer.from(read(CONPTY_SCRIPT, 'utf8'), 'utf16le').toString('base64');
  return { cmd: resolveSystemExe('powershell.exe'), args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], label: 'Windows PowerShell (ConPTY)' };
}

// Whether ConPTY works here: Windows 10 1809 or later, and PowerShell allowed to compile its small helper.
export function canConpty(exec = defaultExec, env = process.env) {
  const h = conptyHelper();
  try {
    exec(h.cmd, h.args, { env: { ...env, CLOUD_PILOT_PTY_CHECK: '1' }, timeout: 60000 });
    return true;
  } catch {
    return false;
  }
}

// The terminal helper `start` runs: { cmd, args, label }. Windows: ConPTY unless CLOUD_PILOT_PYTHON asks for Python or
// ConPTY is unavailable (then Python with pywinpty, set up as before). macOS and Linux: Python's pty module.
export function prepareHelper({ env = process.env, platform = process.platform, dataDir, exec = defaultExec, exists = existsSync } = {}) {
  if (platform === 'win32' && !setting('PYTHON', env) && canConpty(exec, env)) return conptyHelper();
  const python = preparePython({ env, platform, dataDir, exec, exists });
  return { cmd: python.cmd, args: [...python.args, '-I', PTY_SCRIPT], label: shown(python) };
}

// Starts `argv` inside a terminal through the helper (prepareHelper; or a Python from preparePython). Returns a handle:
//   onData(fn)   fn(text) for each piece of output
//   onClose(fn)  fn({ code, stderr }) once the helper has ended
//   stop()       close the terminal and the command; resolves when the helper has exited
export function startPty({ helper, python, argv, cwd, env = process.env, rows = 50, cols = 200 }) {
  const h = helper ?? { cmd: python.cmd, args: [...python.args, '-I', PTY_SCRIPT] };
  // The helper starts in the home folder (the folder claude runs in travels in the request, not as the helper's own).
  const child = spawn(resolveExe(h.cmd), h.args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: safeCwd() });
  const decoder = new StringDecoder('utf8');
  const dataFns = [];
  const closeFns = [];
  let stderr = '';
  let closed = false;
  let result = null;
  child.stdout.on('data', (buf) => { const text = decoder.write(buf); if (text) for (const fn of dataFns) fn(text); });
  child.stderr.on('data', (buf) => { stderr = (stderr + buf).slice(-4000); });
  child.stdin.on('error', () => { /* the helper already ended */ });
  child.on('error', (err) => { stderr += `\n${err.message}`; });
  const ended = new Promise((resolve) => {
    child.on('close', (code) => {
      closed = true;
      result = { code, stderr: stderr.trim() };
      for (const fn of closeFns) fn(result);
      resolve();
    });
  });
  child.stdin.write(`${JSON.stringify({ argv, cwd, rows, cols })}\n`);
  return {
    onData: (fn) => { dataFns.push(fn); },
    onClose: (fn) => { if (closed) fn(result); else closeFns.push(fn); },
    async stop() {
      if (!closed) {
        try { child.stdin.end(); } catch { /* already closed */ }
        const killer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 6000);
        await ended;
        clearTimeout(killer);
      }
    },
  };
}

// What the helper's exit status and messages mean for the person running the tool. `python` is the helper (or a Python).
export function helperFailure(info, python) {
  const name = python?.label ?? shown(python);
  const msg = String(info.stderr || '').split('\n').filter((l) => l.startsWith('pty_run:')).map((l) => l.slice(8).trim()).join('; ');
  if (info.code === 3) return `no pseudo-terminal available: ${msg || 'pywinpty is missing'} (helper: ${name})`;
  if (info.code === 4) return `claude could not be started: ${msg}`;
  if (info.code && info.code !== 0) return `the terminal helper failed (exit ${info.code}): ${msg || String(info.stderr || '').slice(-300)}`;
  return '';
}

export function childExit(info) {
  const m = /child exited with code (-?\d+)/.exec(info?.stderr ?? '');
  return m ? Number(m[1]) : null;
}
