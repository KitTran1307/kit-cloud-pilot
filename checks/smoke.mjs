// Smoke: runs the real CLI (bin/cloud-pilot.mjs) in a throwaway CLOUD_PILOT_DIR and key dir, never the real hub or keys.
// No network, no GitHub. Usage: node checks/smoke.mjs   (exit code non-zero on any failed step; the release tool then stops, nothing is published)
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(fileURLToPath(import.meta.url), '..', '..')
const pluginVersion = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).version
const dir = mkdtempSync(join(tmpdir(), 'cloud-pilot-e2e-'))
const env = { ...process.env, CLOUD_PILOT_DIR: dir, CLOUD_PILOT_KEY_DIR: join(dir, 'keys') }
delete env.CLOUD_PILOT_PRIVATE_KEY
delete env.KIT_HUB_PRIVATE_KEY
let failed = 0

function run(args) {
  const r = spawnSync(process.execPath, [join(root, 'bin', 'cloud-pilot.mjs'), ...args], { cwd: root, env, encoding: 'utf8', timeout: 60_000 })
  if (r.error) throw new Error('spawn failed: ' + r.error.message)
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }
}
function step(name, fn) {
  try {
    fn()
    console.log('ok   ' + name)
  } catch (e) {
    failed++
    console.error('FAIL ' + name + ': ' + e.message)
  }
}
function expect(cond, msg) {
  if (!cond) throw new Error(msg)
}

try {
  step('help lists the commands', () => {
    const r = run(['help'])
    expect(r.code === 0 && /cloud-pilot start/.test(r.out) && /cloud-pilot wait/.test(r.out), 'help output: ' + r.out.slice(0, 200))
  })
  step('version matches plugin.json', () => {
    const r = run(['version'])
    expect(r.code === 0 && JSON.parse(r.out).version === pluginVersion, 'version output: ' + r.out)
  })
  step('status --json on an empty hub folder', () => {
    const r = run(['status', '--json'])
    const j = JSON.parse(r.out)
    expect(r.code === 0 && Array.isArray(j.rows) && j.rows.length === 0, 'status output: ' + r.out)
  })
  step('unknown command exits 1 with a usage message', () => {
    const r = run(['no-such-command'])
    expect(r.code === 1 && JSON.parse(r.out).status === 'usage', 'exit ' + r.code + ': ' + r.out)
  })
  step('stop on a folder with no hub', () => {
    const r = run(['stop'])
    expect(r.code === 0 && JSON.parse(r.out).wasRunning === false, 'stop output: ' + r.out)
  })
  step('channel keygen then fingerprint in a throwaway key dir', () => {
    const k = run(['channel', 'keygen'])
    expect(k.code === 0 && !/PRIVATE KEY-----/.test(k.out), 'keygen output: ' + k.out.slice(0, 200))
    const f = run(['channel', 'fingerprint'])
    expect(f.code === 0 && /[0-9a-f]{64}/.test(f.out), 'fingerprint output: ' + f.out.slice(0, 200))
  })
} finally {
  rmSync(dir, { recursive: true, force: true })
}
console.log(failed ? failed + ' smoke step(s) failed' : 'smoke passed')
process.exit(failed ? 1 : 0)
