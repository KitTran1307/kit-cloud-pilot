// Which session a Claude Code process runs now. Claude Code keeps <config dir>/sessions/<pid>.json (pid, sessionId,
// cwd) for each running session; it is not a public interface, so anything missing or unexpected reads as unknown
// (null) and the hub falls back to the pid alone. Only those three fields are read.
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function sessionOfPid(pid, configDir, { home = homedir(), read = (f) => readFileSync(f, 'utf8') } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  for (const dir of [...new Set([configDir, join(home, '.claude')].filter(Boolean))]) {
    try {
      const j = JSON.parse(read(join(dir, 'sessions', `${pid}.json`)));
      if (j && j.pid === pid && typeof j.sessionId === 'string' && j.sessionId) return { sessionId: j.sessionId, cwd: typeof j.cwd === 'string' ? j.cwd : '' };
    } catch { /* not there, or not readable: unknown */ }
  }
  return null;
}

// Whether a Claude Code process runs this session now, whatever pid the hub last saw it under (a resume has a new one).
export function sessionRuns(sessionId, configDir, isAlive, { home = homedir() } = {}) {
  for (const dir of [...new Set([configDir, join(home, '.claude')].filter(Boolean))]) {
    let names = [];
    try { names = readdirSync(join(dir, 'sessions')); } catch { continue; }
    for (const name of names) {
      const pid = Number(/^(\d+)\.json$/.exec(name)?.[1]);
      if (pid && isAlive(pid) && sessionOfPid(pid, dir, { home })?.sessionId === sessionId) return true;
    }
  }
  return false;
}
