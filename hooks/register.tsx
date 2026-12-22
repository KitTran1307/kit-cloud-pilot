// kit-cloud-pilot plugin: records the install for other plugins (kit-cloud's band) in <data dir>/install.json and adds
// /pilot. The work itself is done by the CLI (bin/cloud-pilot.mjs) that Claude runs through its shell; the skill
// (skills/cloud-pilot) names its path and says how. No system-prompt section: for Team and Enterprise accounts the
// built-in security plugin keeps prompt content out of reach of installed plugins, so the skill carries the path.
import type { EngineInterface, Register } from 'claude-code'

export const VERSION = '1.0.0'

const clean = (v: string | undefined) => (v ?? '').trim()
const trimSlash = (p: string) => p.replace(/[\\/]+$/, '')

/** Same folder rule as hub/lib/store.mjs: CLOUD_PILOT_DIR, the older KIT_HUB_DIR, else ~/.claude/cloud-pilot. */
async function dataDir($: EngineInterface): Promise<string> {
  const own = clean(await $.env.get('CLOUD_PILOT_DIR')) || clean(await $.env.get('KIT_HUB_DIR'))
  if (own) return trimSlash(own)
  const home = clean(await $.env.get('USERPROFILE')) || clean(await $.env.get('HOME'))
  return `${trimSlash(home)}/.claude/cloud-pilot`
}

/** The installed version from plugin.json, so other plugins can compare it; VERSION when unreadable. */
async function pluginVersion($: EngineInterface): Promise<string> {
  try {
    const v = (JSON.parse(String(await $.fs.read(`${trimSlash($.plugin.root)}/.claude-plugin/plugin.json`))) as { version?: unknown }).version
    if (typeof v === 'string' && /^\d+\.\d+\.\d+/.test(v.trim())) return v.trim()
  } catch { /* fall back */ }
  return VERSION
}

export function cliPath(root: string): string {
  return `${trimSlash(root).replace(/\\/g, '/')}/bin/cloud-pilot.mjs`
}

/** Longer than doctor's own limits added up: it is never killed while gh renews the person's login. */
const DOCTOR_TIMEOUT_MS = 6 * 60_000

async function runCli($: EngineInterface, args: string[], timeoutMs = 30_000): Promise<string> {
  const started = await $.clock.now()
  try {
    const r = await $.process.run(['node', cliPath($.plugin.root), ...args], { timeoutMs })
    return (r.stdout || r.stderr).trim() || `exit ${r.exitCode}`
  } catch (err) {
    if ((await $.clock.now()) - started >= timeoutMs - 1000) return `cloud-pilot did not finish in ${Math.round(timeoutMs / 1000)} s. Try again in a moment.`
    return `node did not run (${(err as Error).message}). Install Node 18+ and make sure node is on PATH.`
  }
}

/** doctor's JSON line in plain words; anything else as it came. */
export function doctorText(out: string): string {
  let d: { ok?: unknown; node?: unknown; gh?: unknown; dir?: unknown; running?: unknown; problems?: unknown; note?: unknown }
  try { d = JSON.parse(out) } catch { return out }
  if (d?.ok !== true) return Array.isArray(d?.problems) ? `cloud-pilot needs:\n${d.problems.map(p => `- ${p}`).join('\n')}` : out
  const note = typeof d.note === 'string' && d.note ? ` Note: ${d.note}.` : ''
  return `cloud-pilot is ready: node ${d.node}, gh ${d.gh} signed in. Data: ${d.dir}. Hub ${d.running ? 'running' : 'not running (starts when something is tracked)'}.${note}`
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({ name: 'pilot', description: 'cloud-pilot: tracked cloud sessions, doctor, help', argumentHint: '[status [--all] | doctor | help]' })
      const dir = await dataDir($)
      await $.fs.write(`${dir}/install.json`, JSON.stringify({
        root: $.plugin.root, cli: cliPath($.plugin.root), version: await pluginVersion($), updatedMs: await $.clock.now(),
      }, null, 2) + '\n')
    } catch { /* never block a session from starting */ }
    return next(e)
  })

  on('command.run', { command: 'pilot' }, async ($, e) => {
    const verb = String(e.args ?? '').trim().split(/\s+/)[0]?.toLowerCase() || 'status'
    if (verb === 'doctor') return { text: doctorText(await runCli($, ['doctor'], DOCTOR_TIMEOUT_MS)) }
    if (verb === 'help') return { text: await runCli($, ['help']) }
    if (verb === 'status') return { text: await runCli($, String(e.args).includes('--all') ? ['status', '--all'] : ['status']) }
    return { text: 'Usage: /pilot [status [--all] | doctor | help]' }
  })
}
