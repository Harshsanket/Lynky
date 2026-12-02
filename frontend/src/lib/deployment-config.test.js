import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import proxyRequest from '../../middleware.js';

const projectDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

test('Vercel rewrites SPA deep links to index.html', () => {
  const configPath = path.join(projectDir, 'vercel.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

  assert.ok(Array.isArray(config.rewrites));

  const catchAll = config.rewrites.find(
    (rewrite) =>
      rewrite.destination === '/index.html' &&
      (rewrite.source === '/(.*)' ||
        rewrite.source === '/:path*'),
  );

  assert.ok(
    catchAll,
    'expected a catch-all rewrite to /index.html for /blog, /api, /about, and /api/usage',
  );
});

test('the frontend proxy replaces client-supplied internal headers', async (t) => {
  const names = ['BACKEND_ORIGIN', 'INTERNAL_PROXY_SECRET', 'VERCEL'];
  const previous = names.map((name) => process.env[name]);
  t.after(() => names.forEach((name, i) => {
    if (previous[i] === undefined) delete process.env[name];
    else process.env[name] = previous[i];
  }));
  process.env.BACKEND_ORIGIN = 'https://backend.example';
  process.env.INTERNAL_PROXY_SECRET = 'fixture-proxy-credential';
  process.env.VERCEL = '1';
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.href, 'https://backend.example/api/v1/api/urls');
    assert.equal(init.headers.get('x-lynky-proxy'), 'fixture-proxy-credential');
    assert.equal(init.headers.get('x-lynky-client-ip'), '192.0.2.20');
    assert.equal(init.headers.get('authorization'), 'Bearer fixture-api-key');
    assert.equal(await new Response(init.body).text(), '{"url":"https://example.com"}');
    return Response.json({ success: true });
  });
  const response = await proxyRequest(new Request('https://front.example/api/v1/api/urls', {
    method: 'POST',
    headers: {
      'x-lynky-proxy': 'untrusted', 'x-lynky-client-ip': '192.0.2.10',
      'x-vercel-forwarded-for': '192.0.2.20', authorization: 'Bearer fixture-api-key',
    },
    body: '{"url":"https://example.com"}',
  }));
  assert.equal(response.status, 200);
});

test('only public summary reads receive CDN caching headers', async (t) => {
  const { default: status } = await import('../../api/lynky-status.js');
  const { default: stats } = await import('../../api/lynky-stats.js');
  const previousOrigin = process.env.BACKEND_ORIGIN;
  process.env.BACKEND_ORIGIN = 'https://backend.example';
  t.after(() => {
    if (previousOrigin === undefined) delete process.env.BACKEND_ORIGIN;
    else process.env.BACKEND_ORIGIN = previousOrigin;
  });

  const targets = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    targets.push([url.pathname, init.method]);
    return Response.json({ public: true }, { headers: { 'x-ratelimit-remaining': '17' } });
  });

  const read = await status.fetch(new Request('https://front.example/api/v1/status?view=stats'));
  assert.match(read.headers.get('vercel-cdn-cache-control'), /s-maxage=5\b/);
  assert.equal(read.headers.get('x-ratelimit-remaining'), null);
  const write = await status.fetch(new Request('https://front.example/api/v1/status', {
    method: 'POST', body: '{"ping":true}',
  }));
  assert.equal(write.headers.get('cache-control'), 'no-store');
  const credentialed = await stats.fetch(new Request('https://front.example/api/v1/stats', {
    headers: { authorization: 'Bearer fixture' },
  }));
  assert.equal(credentialed.headers.get('vercel-cdn-cache-control'), 'no-store');
  assert.deepEqual(targets, [['/api/v1/status', 'GET'], ['/api/v1/status', 'POST'], ['/api/v1/stats', 'GET']]);
});
