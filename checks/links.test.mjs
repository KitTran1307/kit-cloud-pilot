// Every image and link of the public Markdown files that points into this repository names a file that is here. Not the
// changelog: an old entry may name what is gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OWN = /^https:\/\/(?:raw\.githubusercontent\.com\/KitTran1307\/kit-cloud-pilot|github\.com\/KitTran1307\/kit-cloud-pilot\/(?:blob|tree|raw))\/main\/([^#?]+)/;
const SKIP = new Set(['node_modules', '.git', '.private']);
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (SKIP.has(e.name) ? [] : e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.md') && e.name !== 'CHANGELOG.md' ? [join(dir, e.name)] : []));
const links = (md) => [...md.replace(/^```[^]*?^```/gm, '').replace(/`[^`\n]*`/g, '').matchAll(/\]\(\s*<?([^)\s>]+)|\b(?:src|href)="([^"]+)"/g)].map((m) => m[1] ?? m[2]);

test('no broken image or link into this repository in a public Markdown file', () => {
  const files = walk(ROOT);
  assert.ok(files.length > 3);
  const bad = files.flatMap((file) => links(readFileSync(file, 'utf8')).filter((link) => {
    const own = OWN.exec(link)?.[1];
    if (!own && /^(?:[a-z]+:|#)/i.test(link)) return false;
    const target = own ? join(ROOT, own) : join(dirname(file), decodeURIComponent(link.replace(/[#?].*$/, '')));
    if (relative(ROOT, target).startsWith('..')) return !/^(?:\.\.\/)+(?:issues|releases|discussions)\b/.test(link); // a page of the repository on GitHub
    return !existsSync(target);
  }).map((link) => `${relative(ROOT, file)}: ${link}`));
  assert.deepEqual(bad, []);
});
