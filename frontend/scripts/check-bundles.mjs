import { readFileSync, readdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const dist = new URL('../dist/', import.meta.url);
const sizes = new Map();
function check(name, bytes, limit) {
  console.log(`${name} gzip ${(bytes / 1024).toFixed(1)} / ${limit} KiB`);
  if (bytes > limit * 1024) process.exitCode = 1;
}
for (const file of readdirSync(new URL('assets/', dist), { recursive: true })) {
  if (!/\.(js|css)$/.test(file)) continue;
  const bytes = gzipSync(readFileSync(new URL('assets/' + file, dist))).length;
  sizes.set('/assets/' + file, bytes);
  if (bytes > 190 * 1024) check(file, bytes, 190);
}
for (const [entry, limit] of [['index.html', 110], ['redirect.html', 7]]) {
  const html = readFileSync(new URL(entry, dist), 'utf8');
  const refs = new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.(?:css|js))"/g)].map(match => match[1]));
  if (![...refs].some(path => path.endsWith('.js'))) throw new Error('Missing script in ' + entry);
  let total = gzipSync(html).length;
  for (const path of refs) {
    if (!sizes.has(path)) throw new Error('Missing bundle ' + path);
    total += sizes.get(path);
  }
  check(entry, total, limit);
}
check('All JS and CSS', [...sizes.values()].reduce((a, b) => a + b, 0), 385);
