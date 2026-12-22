import fs from 'node:fs';
import { shortLinkRewrites } from '../src/lib/redirect-path.js';

const file = new URL('../vercel.json', import.meta.url);
const config = JSON.parse(fs.readFileSync(file, 'utf8'));
const start = config.rewrites.findIndex(rule => rule.source === '/');
const end = config.rewrites.findIndex(rule => rule.destination === '/redirect.html');
if (start < 0 || end <= start) throw new Error('Expected the homepage before the short-link rule');
config.rewrites.splice(start + 1, end - start, ...shortLinkRewrites());
fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
