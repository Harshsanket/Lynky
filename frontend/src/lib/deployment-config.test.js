import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import proxyRequest from '../../middleware.js';
import { pageFile, pageHtml, pageMetadataPlugin } from '../../scripts/page-html.mjs';
import { publicPaths } from './page-metadata.js';

const projectDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

test('public pages have matching HTML, canonical URLs, previews and sitemap entries', () => {
  const origin = 'https://lynky.test';
  const template = fs.readFileSync(path.join(projectDir, 'index.html'), 'utf8');
  const { rewrites } = JSON.parse(fs.readFileSync(path.join(projectDir, 'vercel.json'), 'utf8'));
  const index = { source: template };
  const assets = new Map([['index.html', index]]);
  const plugin = pageMetadataPlugin(origin);
  plugin.generateBundle.handler.call({
    emitFile: asset => assets.set(asset.fileName, asset),
  }, {}, { 'index.html': index });

  const titles = new Set();
  for (const route of publicPaths) {
    const file = pageFile(route);
    const url = origin + route;
    const html = assets.get(file).source;
    const rewrite = rewrites.find(rule => rule.destination === '/' + file);
    assert.ok(rewrite);
    assert.match(route, new RegExp('^' + rewrite.source + '$'));
    assert.equal(html.match(/rel="canonical"/g)?.length, 1);
    assert.ok(html.includes('rel="canonical" href="' + url + '"'));
    assert.ok(html.includes('property="og:url" content="' + url + '"'));
    assert.ok(html.includes('name="twitter:description"'));
    const structured = JSON.parse(html.match(/<script type="application\/ld\+json"[^>]*>(.*?)<\/script>/)[1]);
    assert.equal(structured.url, url);
    assert.ok(assets.get('sitemap.xml').source.includes('<loc>' + url + '</loc>'));
    titles.add(html.match(/<title[^>]*>(.*?)<\/title>/)[1]);
  }
  assert.equal(titles.size, publicPaths.length);
  assert.ok(assets.get('robots.txt').source.includes(origin + '/sitemap.xml'));
  assert.equal(rewrites.at(-1).destination, '/pages/private.html');
  assert.match(assets.get('pages/private.html').source, /noindex/);
  for (const route of ['/sysadmin', '/api/usage', '/not-found']) {
    const html = pageHtml(template, route, origin);
    assert.match(html, /noindex/);
    assert.doesNotMatch(html, /rel="canonical"|application\/ld\+json/);
    assert.ok(!assets.get('sitemap.xml').source.includes('<loc>' + origin + route + '</loc>'));
  }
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
    return Response.json({ public: true }, { headers: {
      'x-ratelimit-remaining': '17', 'cache-control': 'no-store', 'vercel-cdn-cache-control': 'no-store',
    } });
  });

  const read = await status.fetch(new Request('https://front.example/api/v1/status?view=stats'));
  assert.equal(read.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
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
  const summary = await stats.fetch(new Request('https://front.example/api/v1/stats'));
  assert.equal(summary.headers.get('cache-control'), 'public, max-age=30');
  assert.match(summary.headers.get('vercel-cdn-cache-control'), /s-maxage=30\b/);
  assert.deepEqual(targets, [['/api/v1/status', 'GET'], ['/api/v1/status', 'POST'],
    ['/api/v1/stats', 'GET'], ['/api/v1/stats', 'GET']]);
});

test('short links preserve backend redirects without forwarding the query or following Location', async (t) => {
  const previous = process.env.VITE_TURNSTILE_REDIRECT_ENABLED;
  t.after(() => {
    if (previous === undefined) delete process.env.VITE_TURNSTILE_REDIRECT_ENABLED;
    else process.env.VITE_TURNSTILE_REDIRECT_ENABLED = previous;
  });
  process.env.VITE_TURNSTILE_REDIRECT_ENABLED = 'false';
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.pathname, '/api/v1/r/AbC123');
    assert.equal(url.search, '');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.has('cookie'), false);
    assert.equal(init.headers.has('authorization'), false);
    return Response.redirect('https://example.org/destination', 302);
  });
  const request = new Request('https://front.example/AbC123/?ignore=1', {
    headers: { cookie: 'unused=1', authorization: 'Bearer unused' },
  });
  const result = await proxyRequest(request);
  assert.equal(result.status, 302);
  assert.equal(result.headers.get('location'), 'https://example.org/destination');
  assert.equal(await proxyRequest(new Request('https://front.example/sysadmin')), undefined);
  process.env.VITE_TURNSTILE_REDIRECT_ENABLED = 'true';
  assert.equal(await proxyRequest(request), undefined);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test('failed browser navigations show the short-link error page and preserve HTTP status', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    code: 'short_link_missing', cacheForMs: 9000,
  }, { status: 404 }));
  const response = await proxyRequest(new Request('https://front.example/api/v1/r/AbC123', {
    method: 'POST', headers: { accept: 'text/html' }, body: new URLSearchParams({ turnstileToken: 'fixture' }),
  }));
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(await response.text(), /data-code="AbC123" data-status="404" data-until="[1-9]\d+"/);
});

test('resolver network errors provide a retryable HTML page without caching failures', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  const response = await proxyRequest(new Request('https://front.example/api/v1/r/Retry7', {
    method: 'POST', headers: { accept: 'text/html' }, body: new URLSearchParams({ turnstileToken: 'fixture' }),
  }));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '5');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(await response.text(), /data-code="Retry7" data-status="503"/);
});

test('static Vercel rules match the shared short-link router', async () => {
  const { codePattern, shortLinkRewrites, shortLinkTarget } = await import('./redirect-path.js');
  const { config } = await import('../../middleware.js');
  const { rewrites } = JSON.parse(fs.readFileSync(path.join(projectDir, 'vercel.json')));
  const home = rewrites.findIndex(rule => rule.source === '/');
  assert.deepEqual(rewrites.slice(home + 1, -1), shortLinkRewrites(), 'Run node scripts/sync-routes.mjs');
  assert.ok(config.matcher.includes('/:code(' + codePattern + ')'));
  assert.equal(shortLinkTarget('/SysAdmin/', 'GET', false), null);
  assert.equal(shortLinkTarget('/Ab7/', 'HEAD', false), '/api/v1/r/Ab7');
  assert.equal(shortLinkTarget('/Ab7', 'POST', false), null);
  assert.equal(shortLinkTarget('/Ab7', 'GET', true), '/redirect.html');
});

test('every deployed proxy route requires TLS and only admin receives cookies', async (t) => {
  const old = { ...process.env };
  t.after(() => { process.env = old; });
  process.env.VERCEL = '1';
  process.env.BACKEND_ORIGIN = 'http://backend.example';
  const forwarded = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    forwarded.push(init.headers);
    return Response.json({});
  });
  const paths = ['/api/v1/api/urls', '/api/v1/mcp', '/api/v1/stats', '/sysadmin/api/session'];
  const call = path => proxyRequest(new Request('https://front.example' + path, {
    headers: { cookie: 'session=test', authorization: 'Bearer test', 'x-csrf-token': 'test', 'x-extra': 'untrusted' },
  }));
  for (const path of paths) assert.equal((await call(path)).status, 503);
  delete process.env.VERCEL;
  process.env.VERCEL_ENV = 'production';
  process.env.BACKEND_ORIGIN = 'http://127.0.0.1';
  for (const path of paths) assert.equal((await call(path)).status, 503);
  assert.equal(forwarded.length, 0);
  process.env.BACKEND_ORIGIN = 'https://backend.example';
  for (const path of paths) await call(path);
  for (const [i, headers] of forwarded.entries()) {
    assert.equal(headers.has('x-extra'), false);
    assert.equal(headers.has('authorization'), i < 2);
    assert.equal(headers.has('cookie'), i === 3);
    assert.equal(headers.has('x-csrf-token'), i === 3);
  }
});

test('site headers protect all HTML documents and restrict scripts', () => {
  const { headers } = JSON.parse(fs.readFileSync(path.join(projectDir, 'vercel.json')));
  const csp = headers.find(h => h.source === '/(.*)').headers.find(h => h.key === 'Content-Security-Policy').value;
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /script-src-attr 'none'/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe/);
});
