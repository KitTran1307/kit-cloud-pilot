// /pilot doctor: plain lines instead of JSON, and a slow run is never reported as a missing Node.
import { expect, test } from 'claude-code/testing'

const run = { command: 'pilot', args: 'doctor' } as const

test('doctor prints what is missing in plain lines', async ($, on) => {
  on('clock.now', () => ({ value: 0 }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '{"ok":false,"problems":["gh is not signed in: run gh auth login"]}\n', stderr: '' } }))
  expect((await $.command.run(run)).text).toBe('cloud-pilot needs:\n- gh is not signed in: run gh auth login')
})

test('doctor says ready, and gets more than the 30 s of the other commands', async ($, on) => {
  let limit = 0
  on('clock.now', () => ({ value: 0 }))
  on('process.run', (_, e) => {
    limit = e.init?.timeoutMs ?? 0
    return { value: { exitCode: 0, stdout: '{"ok":true,"node":"v22","gh":"2.108.0","dir":"/d","running":true,"problems":[]}\n', stderr: '' } }
  })
  expect((await $.command.run(run)).text).toMatch(/^cloud-pilot is ready: node v22, gh 2\.108\.0 signed in/)
  expect(limit > 200_000).toBe(true)
})

test('a run that outlasts its limit is slow, not a missing Node', async ($, on) => {
  let now = 0
  on('clock.now', () => ({ value: now }))
  on('process.run', (_, e) => { now += e.init?.timeoutMs ?? 0; return { deny: 'still running' } })
  const { text } = await $.command.run(run)
  expect(text).toMatch(/did not finish/)
  expect(text).not.toMatch(/Install Node/)
})

test('doctor passes on how old the last look is; status --all reaches the CLI', async ($, on) => {
  const ran: string[][] = []
  on('clock.now', () => ({ value: 0 }))
  on('process.run', (_, e) => {
    ran.push(e.argv.slice(2))
    return { value: { exitCode: 0, stdout: '{"ok":true,"node":"v22","gh":"2","dir":"/d","running":true,"problems":[],"note":"the last complete look at GitHub was 6 min ago"}\n', stderr: '' } }
  })
  expect((await $.command.run(run)).text).toMatch(/Note: the last complete look at GitHub was 6 min ago\.$/)
  await $.command.run({ command: 'pilot', args: 'status --all' })
  await $.command.run({ command: 'pilot', args: 'status' })
  expect(ran).toEqual([['doctor'], ['status', '--all'], ['status']])
})
