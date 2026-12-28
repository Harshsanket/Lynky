import assert from 'node:assert/strict';

export async function checkDeployment(frontend, backend, request = fetch) {
  async function read(origin, path, html = false) {
    const url = new URL(path, origin);
    assert.equal(url.protocol, 'https:', 'Deployment checks require HTTPS');
    const response = await request(url, { redirect: 'manual', signal: AbortSignal.timeout(12000) });
    assert.equal(response.status, 200, `${url.host}${path} returned HTTP ${response.status}`);
    if (html) return response.text();
    assert.match(response.headers.get('content-type') || '', /^application\/json/i, `Expected JSON at ${path}`);
    return response.json();
  }
  const [health, ready, proxy, status, flags, page] = await Promise.all([
    read(backend, '/health'), read(backend, '/ready'), read(frontend, '/api/v1/ready'),
    read(frontend, '/api/v1/status'), read(frontend, '/lynky-config.json'), read(frontend, '/sysadmin', true),
  ]);
  assert.equal(health.status, 'ok');
  assert.equal(status.online, true, 'Public status is offline');
  // Check the backend after the frontend has read the same summary.
  const direct = await request(new URL('/api/v1/status', backend), {
    redirect: 'manual', signal: AbortSignal.timeout(12000),
  });
  assert.equal(direct.status, 403, 'Backend status must require the frontend proxy');
  assert.match(page, /id="root"/, 'Sysadmin application shell missing');
  for (const result of [ready, proxy]) {
    for (const key of ['db', 'blocklist', 'config']) assert.equal(result[key]?.status, 'ok', key + ' unavailable');
    assert.ok(result.config.artifactVersion, 'Missing compiled configuration');
    assert.equal(result.config.artifactVersion, ready.config.artifactVersion, 'Proxy configuration differs from backend');
    assert.equal(result.status, result.cache?.available ? 'ready' : 'degraded');
    if (!result.cache?.available) console.warn('::warning::Cache unavailable. Check Redis and quota headroom.');
    for (const key of ['home', 'redirect', 'sysadmin']) {
      assert.equal(typeof flags[key], 'boolean', 'Missing frontend flag for ' + key);
      assert.equal(result.turnstile?.[key], flags[key], 'Turnstile mismatch for ' + key);
    }
  }
}

if (import.meta.main) {
  const { LYNKY_FRONTEND_URL, LYNKY_BACKEND_URL } = process.env;
  await checkDeployment(LYNKY_FRONTEND_URL, LYNKY_BACKEND_URL);
  console.log('Deployment checks passed');
}
