import fs from 'node:fs';
import { shortLinkRewrites } from '../src/lib/redirect-path.js';

const file = new URL('../vercel.json', import.meta.url);
const config = JSON.parse(fs.readFileSync(file, 'utf8'));
const index = config.rewrites.findIndex(rule => rule.destination === '/redirect.html');
if (index < 1 || config.rewrites[index - 1].destination !== '/index.html') {
  throw new Error('Expected the reserved-page rule immediately before the short-link rule');
}
config.rewrites.splice(index - 1, 2, ...shortLinkRewrites());
fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
