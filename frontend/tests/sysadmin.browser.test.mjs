import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import test from 'node:test';
import { chromium } from 'playwright';
import { createServer as createVite } from 'vite';

const mongo = process.env.TEST_MONGODB_URI;
const widget = `window.turnstile = {
  render(_container, options) {
    setTimeout(() => options.callback('fixture-turnstile-token'), 0);
    return 'fixture-widget';
  },
  remove() {},
};`;

async function browserWithPasskey(browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  await session.send('WebAuthn.enable');
  const { authenticatorId } = await session.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true,
  } });
  await context.route('https://challenges.cloudflare.com/turnstile/**', (route) => route.fulfill({ contentType: 'text/javascript', body: widget }));
  return { context, page, session, authenticatorId };
}

const statusUrl = '/sysadmin/api/session';
const expectDashboard = (page) => page.getByRole('button', { name: /sign out/i }).waitFor({ timeout: 12_000 });
const expectSignIn = (page) => page.getByRole('button', { name: 'Sign in with passkey' }).waitFor({ timeout: 12_000 });

async function enroll(page) {
  const register = page.getByRole('button', { name: 'Create passkey' });
  await register.click();
  const activation = page.waitForResponse((res) => res.url().endsWith('/auth/activate/verify'));
  await page.getByRole('button', { name: 'Verify new passkey' }).click();
  const result = await activation;
  assert.equal(result.status(), 200, await result.text());
  const { data } = await result.json();
  assert.match(data.recoveryCode, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.equal(result.headers()['cache-control'], 'no-store');
  const downloadButton = page.getByRole('button', { name: 'Download backup code PDF' });
  const downloaded = page.waitForEvent('download');
  await downloadButton.click();
  const file = await downloaded;
  assert.equal(file.suggestedFilename(), 'lynky-sysadmin-recovery.pdf');
  assert.match((await readFile(await file.path())).subarray(0, 8).toString(), /^%PDF-/);
  await downloadButton.waitFor({ state: 'hidden' });
  return data.recoveryCode;
}

test('Sysadmin enrolls a passkey, rotates sessions, and recovers once with the PDF code', { skip: !mongo, timeout: 85_000 }, async (t) => {
  const db = new URL(mongo);
  assert.equal(db.hostname, '127.0.0.1', 'The browser test requires a disposable loopback MongoDB');
  db.pathname = `/lynky_sysadmin_browser_${randomBytes(6).toString('hex')}`;
  const portFinder = createServer().listen(0, 'localhost');
  await once(portFinder, 'listening');
  const frontendPort = portFinder.address().port;
  await new Promise((resolve) => portFinder.close(resolve));
  const origin = `http://localhost:${frontendPort}`;
  Object.assign(process.env, {
    NODE_ENV: 'test', MONGODB_URI: db.href, FRONTEND_URL: origin, PUBLIC_URL: origin,
    ENCRYPTION_KEY: randomBytes(32).toString('base64'), EXPIRATION_DAYS: '30',
    SYSADMIN_RECOVERY_PEPPER: randomBytes(32).toString('hex'), TURNSTILE_SECRET_KEY: 'fixture-secret',
    VITE_SHORT_URL: origin, VITE_TURNSTILE_SITE_KEY: 'fixture-site-key',
    TURNSTILE_HOME_ENABLED: 'false', TURNSTILE_REDIRECT_ENABLED: 'false', TURNSTILE_SYSADMIN_ENABLED: 'true',
    VITE_TURNSTILE_HOME_ENABLED: 'false', VITE_TURNSTILE_REDIRECT_ENABLED: 'false', VITE_TURNSTILE_SYSADMIN_ENABLED: 'true',
    METRICS_MODE: 'stream', QSTASH_METRICS_URL: 'http://localhost/internal/metrics/drain',
    QSTASH_CURRENT_SIGNING_KEY: 'fixture-current', QSTASH_NEXT_SIGNING_KEY: 'fixture-next',
  });
  const { default: app } = await import('../../backend/src/app.js');
  const { connectDatabase } = await import('../../backend/database/index.database.js');
  const { provisionSysadmin } = await import('../../backend/service/admin-auth.service.js');
  const { SysadminAccount } = await import('../../backend/models/sysadmin-auth.models.js');
  const { ErrorLog } = await import('../../backend/models/metrics.models.js');
  const { ProviderUsageSnapshot } = await import('../../backend/models/provider-usage.models.js');
  const { encryptProviderUsage } = await import('../../backend/service/encryption.service.js');
  const { recordMonthlyMetrics } = await import('../../backend/service/monthly-metrics.service.js');
  const { flushBackgroundTasksForTests } = await import('../../backend/src/utils/background.js');
  const realFetch = globalThis.fetch;
  let validations = 0;
  let action = 'sysadmin_recovery';
  let hostname = 'localhost';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url) === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      validations++;
      assert.equal(new URLSearchParams(options.body).get('response'), 'fixture-turnstile-token');
      return Response.json({ success: true, action, hostname });
    }
    return realFetch(url, options);
  });
  const mongoose = await connectDatabase();
  await SysadminAccount.init();
  const now = new Date();
  const snapshotId = `mongodb:${now.toISOString().slice(0, 10)}`;
  await ProviderUsageSnapshot.create({
    _id: snapshotId,
    provider: 'mongodb',
    checkedAt: now,
    observedAt: now,
    status: 'ok',
    encryptedUsage: encryptProviderUsage(JSON.stringify([{
      id: 'storage', label: 'Data and indexes', value: 125, limit: 512, unit: 'MiB', period: 'At collection',
    }]), snapshotId),
  });
  const olderMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 18, 1));
  const olderMonthName = olderMonth.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });
  await recordMonthlyMetrics(olderMonth, '/api/v1/urls', { linksGenerated: 41, linksCreated: 40 });
  await ErrorLog.insertMany(Array.from({ length: 8 }, (_, index) => ({
    at: new Date(now.getTime() - index * 1000),
    expireAt: new Date(now.getTime() + 90 * 86_400_000),
    route: '/api/v1/fixture',
    status: 500,
    errorCode: 'test_error',
    requestId: `fixture-${index}`,
    message: 'Test error.',
  })));
  const back = app.listen(0, 'localhost');
  await once(back, 'listening');
  const base = `http://localhost:${back.address().port}`;
  process.env.VITE_API_URL = `${base}/api/v1`;
  const vite = await createVite({ server: { host: 'localhost', port: frontendPort, strictPort: true }, mode: 'development' });
  await vite.listen();
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await vite.close();
    await new Promise((resolve) => back.close(resolve));
    await flushBackgroundTasksForTests();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  const primary = await browserWithPasskey(browser);
  await primary.page.setViewportSize({ width: 390, height: 844 });
  const startupRequests = [];
  const recordStartupRequest = (request) => startupRequests.push(new URL(request.url()).pathname);
  primary.page.on('request', recordStartupRequest);
  await primary.page.goto(origin);
  await primary.page.getByRole('heading', { name: 'Every link tells on you.' }).waitFor();
  primary.page.off('request', recordStartupRequest);
  assert.ok(startupRequests.includes('/src/pages/Home.jsx'));
  assert.ok(!startupRequests.some((path) => /\/src\/pages\/(SysAdmin|SysAdminEnroll|Blog|About)\.jsx|\/sysadmin\/api\//.test(path)));

  const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  await primary.page.clock.setFixedTime(new Date(hour - 5_000));
  const token = await provisionSysadmin('sysuser', origin);
  await primary.page.goto(`${origin}/sysadmin/setup`);
  await primary.page.getByLabel('One-time setup token').fill(token);
  await primary.page.getByRole('button', { name: 'Continue' }).click();
  const oldCode = await enroll(primary.page);
  await assert.rejects(provisionSysadmin('sysuser', origin), { statusCode: 409 });
  const stored = await SysadminAccount.findOne().lean();
  assert.deepEqual(Object.keys(stored).sort(), ['_id', 'encrypted', 'revision']);
  assert.equal(stored.encrypted.includes(oldCode), false);

  await primary.page.getByRole('link', { name: 'Back to sign-in' }).click();
  await expectSignIn(primary.page);
  const dashboardRequests = [];
  primary.page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() !== 'OPTIONS' && /^\/sysadmin\/api\/(dashboard|metrics)/.test(pathname)) {
      dashboardRequests.push(`${request.method()} ${pathname}`);
    }
  });
  await primary.page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  });
  await primary.page.getByRole('button', { name: 'Sign in with passkey' }).click();
  await expectDashboard(primary.page);
  const infrastructure = primary.page.getByRole('region', { name: 'Provider usage' });
  assert.equal(await infrastructure.getByText('Loading usage…', { exact: true }).count(), 4);
  assert.deepEqual(dashboardRequests, []);
  const providerResponse = primary.page.waitForResponse((res) => res.url().endsWith('/sysadmin/api/metrics/providers'));
  await primary.page.evaluate(() => {
    Reflect.deleteProperty(document, 'visibilityState');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const providerReading = await providerResponse;
  assert.equal(providerReading.request().method(), 'POST');
  assert.equal(providerReading.status(), 200);
  await infrastructure.getByText('125 / 512 MiB', { exact: true }).waitFor();
  assert.equal(await infrastructure.locator('article').count(), 4);
  assert.equal((await primary.page.locator('main h2').allTextContents())[0], 'Provider usage');
  const refreshUrl = `${base}/sysadmin/api/metrics/refresh`;
  const refreshButton = primary.page.getByRole('button', { name: 'Refresh metrics now' });
  await refreshButton.waitFor();
  const initialReads = ['GET /sysadmin/api/dashboard', 'POST /sysadmin/api/metrics/providers'];
  assert.deepEqual([...dashboardRequests].sort(), initialReads);
  assert.equal(await primary.page.getByRole('timer').textContent(), '0:05');
  assert.equal((await primary.context.request.post(refreshUrl, { headers: { origin } })).status(), 403);
  await flushBackgroundTasksForTests();
  const metricsFlushed = primary.page.waitForResponse((res) => res.url() === refreshUrl);
  await refreshButton.click();
  const refreshed = await metricsFlushed;
  assert.equal(refreshed.status(), 200, await refreshed.text());
  assert.equal(refreshed.headers()['cache-control'], 'no-store');
  const { data: refreshData } = await refreshed.json();
  assert.ok(refreshData.drained > 0);
  assert.ok(refreshData.metrics.stats.metricsRolledUpAt);
  await primary.page.getByRole('status').filter({ hasText: 'Metrics refreshed.' }).waitFor();
  await primary.page.clock.setFixedTime(new Date(hour + 61_000));
  await primary.page.getByRole('timer').filter({ hasText: '58:59' }).waitFor();
  const sessionCheck = primary.page.waitForResponse((res) => res.url().endsWith(statusUrl) && res.request().method() === 'GET');
  await primary.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  assert.equal((await sessionCheck).status(), 200);
  assert.deepEqual([...dashboardRequests].sort(), [
    ...initialReads, 'POST /sysadmin/api/metrics/providers', 'POST /sysadmin/api/metrics/refresh',
  ]);
  const monthly = primary.page.getByRole('region', { name: 'Link, error, and runtime metrics' });
  await monthly.getByRole('button', { name: 'Older month' }).click();
  await monthly.getByText(`${olderMonthName} · UTC`).waitFor();
  assert.equal(await monthly.getByText('41', { exact: true }).count(), 1);
  await monthly.getByRole('button', { name: 'Current month' }).click();
  await monthly.getByText(`${olderMonthName} · UTC`).waitFor({ state: 'hidden' });
  assert.ok((await primary.page.locator('main h2').allTextContents()).indexOf('API keys') <
    (await primary.page.locator('main h2').allTextContents()).indexOf('Link, error, and runtime metrics'));
  await primary.page.getByText('Mumbai production and Docker · client time to first byte').waitFor();
  await primary.page.getByRole('button', { name: 'Load recent errors' }).click();
  const errors = primary.page.getByRole('region', { name: 'Recent errors' });
  await errors.waitFor();
  assert.equal(await errors.locator('tbody tr').count(), 8);
  const scroll = await errors.evaluate((element) => {
    const rows = [...element.querySelectorAll('tbody tr')];
    const bottom = element.getBoundingClientRect().bottom;
    return {
      fiveFit: rows[4].getBoundingClientRect().bottom <= bottom,
      sixFit: rows[5].getBoundingClientRect().bottom <= bottom,
      canScroll: element.scrollHeight > element.clientHeight,
    };
  });
  assert.deepEqual(scroll, { fiveFit: true, sixFit: false, canScroll: true });
  assert.equal(await primary.page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth), true);
  assert.equal((await primary.context.request.get(`${base}/sysadmin/api/metrics/monthly?month=2026-00`)).status(), 400);
  const primaryStatus = await (await primary.context.request.get(`${base}${statusUrl}`)).json();
  assert.equal(primaryStatus.data.username, 'sysuser');
  assert.equal(Date.parse(primaryStatus.data.expiresAt) - Date.parse(primaryStatus.data.lastSeenAt), 15 * 60_000);
  assert.equal((await primary.context.request.get(`${base}${statusUrl}`).then((res) => res.json())).data.expiresAt, primaryStatus.data.expiresAt);

  const second = await browserWithPasskey(browser);
  const { credentials } = await primary.session.send('WebAuthn.getCredentials', { authenticatorId: primary.authenticatorId });
  await second.session.send('WebAuthn.addCredential', { authenticatorId: second.authenticatorId, credential: credentials[0] });
  await second.page.goto(`${origin}/sysadmin`);
  await second.page.getByRole('button', { name: 'Sign in with passkey' }).click();
  await expectDashboard(second.page);
  const staleLogout = await primary.context.request.post(`${base}/sysadmin/api/logout`, {
    headers: { origin, 'x-csrf-token': primaryStatus.data.csrfToken },
  });
  assert.equal(staleLogout.status(), 401);
  assert.equal((await second.context.request.get(`${base}${statusUrl}`).then((res) => res.json())).data.authenticated, true);
  await primary.page.bringToFront();
  await primary.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expectSignIn(primary.page);
  await primary.page.reload();
  await expectSignIn(primary.page);

  // Verify that the UI independently locks when offline at the advertised deadline.
  await second.page.route(`**${statusUrl}`, async (route) => {
    const resp = await route.fetch();
    const json = await resp.json();
    json.data.expiresAt = new Date(Date.parse(json.data.serverTime) + 1200).toISOString();
    await route.fulfill({ response: resp, json });
  });
  await second.page.reload();
  await expectDashboard(second.page);
  await second.context.setOffline(true);
  await expectSignIn(second.page);
  await second.context.setOffline(false);

  const replacement = await browserWithPasskey(browser);
  await replacement.page.goto(`${origin}/sysadmin/recover`);
  const recoverRequest = (code) => replacement.context.request.post(`${base}/sysadmin/api/auth/recovery`, {
    headers: { origin }, data: { code, turnstileToken: 'fixture-turnstile-token' },
  });
  // A wrong action or hostname must never consume the code or revoke the session.
  action = 'shorten';
  assert.equal((await recoverRequest(oldCode)).status(), 403);
  assert.equal((await second.context.request.get(`${base}${statusUrl}`).then((res) => res.json())).data.authenticated, true);
  assert.equal((await recoverRequest(oldCode)).status(), 429);
  // Keep this test fast by clearing only its disposable cooldown records.
  const { SysadminThrottle } = await import('../../backend/models/sysadmin-auth.models.js');
  await SysadminThrottle.deleteMany();
  action = 'sysadmin_recovery';
  hostname = 'other.example';
  assert.equal((await recoverRequest(oldCode)).status(), 403);
  await SysadminThrottle.deleteMany();
  hostname = 'localhost';
  await replacement.page.getByLabel('Backup code').fill(oldCode);
  await replacement.page.getByRole('button', { name: 'Continue' }).click();
  await replacement.page.getByRole('button', { name: 'Create passkey' }).waitFor();
  assert.equal((await replacement.context.request.get(`${base}/sysadmin/api/metrics`)).status(), 401);
  assert.equal((await replacement.context.request.get(`${base}/sysadmin/api/metrics/monthly`)).status(), 401);
  assert.equal((await second.context.request.get(`${base}${statusUrl}`).then((res) => res.json())).data.authenticated, false);
  const newCode = await enroll(replacement.page);
  assert.notEqual(newCode, oldCode);
  assert.equal((await recoverRequest(oldCode)).status(), 401);
  assert.equal((await recoverRequest(oldCode)).status(), 429);
  assert.equal(validations, 4);
  await replacement.page.getByRole('link', { name: 'Back to sign-in' }).click();
  await expectSignIn(replacement.page);
  await replacement.page.getByRole('button', { name: 'Sign in with passkey' }).click();
  await expectDashboard(replacement.page);
  await replacement.page.getByRole('button', { name: /sign out/i }).click();
  await expectSignIn(replacement.page);

  const oldAssertion = primary.page.waitForResponse((res) => res.url().endsWith('/auth/passkey/verify'));
  await primary.page.getByRole('button', { name: 'Sign in with passkey' }).click();
  assert.equal((await oldAssertion).status(), 401);
});
