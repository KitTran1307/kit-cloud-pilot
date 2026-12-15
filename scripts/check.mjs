// Syntax check (node --check) of every .mjs file in the repo. Exit code is non-zero if any file fails.
import { readdirSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const SKIP = new Set(['.git', 'node_modules', 'types'])
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  SKIP.has(e.name) ? [] : e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.mjs') ? [join(dir, e.name)] : [])

const files = walk('.')
const bad = files.filter((f) => spawnSync(process.execPath, ['--check', f], { stdio: 'inherit' }).status !== 0)
console.log(`${files.length - bad.length} of ${files.length} .mjs files parse`)
// Typecheck needs the git-ignored .claude-plugin/types and installed typescript; skip with a notice when absent (CI, fresh clone).
let tscBad = false
if (existsSync('.claude-plugin/types') && existsSync('node_modules/typescript')) {
  tscBad = spawnSync('npx', ['tsc', '--noEmit', '-p', 'tsconfig.json'], { stdio: 'inherit', shell: true }).status !== 0
} else console.log('tsc skipped: run npm install and copy .claude-plugin/types to typecheck')
process.exit(bad.length || tscBad ? 1 : 0)
