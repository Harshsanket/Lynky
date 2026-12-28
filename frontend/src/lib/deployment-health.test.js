import assert from 'node:assert/strict';
import test from 'node:test';
import { checkDeployment } from '../../scripts/check-deployment.mjs';

function check(overrides = {}) {
  const turnstile = { home: true, redirect: false, sysadmin: true };
  const ready = {
    status: 'ready', cache: { available: true }, db: { status: 'ok' },
    blocklist: { status: 'ok' }, config: { status: 'ok', artifactVersion: 'v1' }, turnstile,
  };
  const routes = {
    '/health': { status: 'ok' }, '/ready': ready, '/api/v1/ready': ready,
    '/api/v1/status': { online: true }, '/lynky-config.json': turnstile,
    '/sysadmin': new Response('<div id="root"></div>'), ...overrides,
  };
  return checkDeployment('https://front.example', 'https://back.example', async (url, options) => {
    assert.equal(options.redirect, 'manual');
    if (url.host === 'back.example' && url.pathname === '/api/v1/status') {
      return overrides.direct ?? new Response(null, { status: 403 });
    }
    assert.equal(url.host, ['/health', '/ready'].includes(url.pathname) ? 'back.example' : 'front.example');
    const body = routes[url.pathname];
    return body instanceof Response ? body : Response.json(body);
  });
}

test('deployment checks require a working proxy, app shell and matching challenge flags', async () => {
  await check();
  await assert.rejects(check({ direct: Response.json({ online: true }) }), /require the frontend proxy/);
  await assert.rejects(check({ '/api/v1/ready': new Response(null, { status: 403 }) }), /403/);
  await assert.rejects(check({ '/lynky-config.json': new Response('<html>') }), /Expected JSON/);
  await assert.rejects(check({ '/lynky-config.json': { home: false } }), /mismatch for home/);
  await assert.rejects(check({ '/sysadmin': new Response(null, { status: 302 }) }), /302/);
});
