import { redirectFailure } from '../src/lib/redirect-failure.js';

import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

async function failNavigation(route, { status, json }, now = Date.now()) {
  const code = new URL(route.request().url()).pathname.split('/').at(-1);
  const response = await redirectFailure(Response.json(json, { status }), code, { development: true, now });
  return route.fulfill({ status, contentType: 'text/html', body: await response.text() });
}

const widget = `window.turnstile = {
  render(_container, options) {
    window.expireFixtureToken = options['expired-callback'];
    setTimeout(() => options.callback('fixture-turnstile-token'), 0);
    return 'fixture-widget';
  },
  remove() {},
};`;

async function viteOrigin(t, {
  home = 'true', redirect = 'true', sysadmin = 'false', api = '/api/v1',
} = {}) {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    env: {
      ...process.env,
      VITE_API_URL: api,
      VITE_SHORT_URL: origin,
      VITE_TURNSTILE_SITE_KEY: 'fixture-site-key',
      VITE_TURNSTILE_HOME_ENABLED: home,
      VITE_TURNSTILE_REDIRECT_ENABLED: redirect,
      VITE_TURNSTILE_SYSADMIN_ENABLED: sysadmin,
      VITE_TURNSTILE_REDIRECT_SITE_KEY: 'fixture-redirect-site-key',
    },
    stdio: 'ignore',
  });
  t.after(() => vite.kill());
  for (let attempt = 0; attempt < 100; attempt++) {
    if (vite.exitCode !== null) throw new Error(`Vite stopped with status ${vite.exitCode}`);
    try {
      if ((await fetch(origin)).ok) return origin;
    } catch {
      await delay(100);
    }
  }
  throw new Error('Vite did not start');
}

test('API usage refreshes only on demand and waits out Retry-After without retrying', async (t) => {
  const origin = await viteOrigin(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install();
  let reads = 0;
  await page.route('**/api/v1/api/stats/usage', (route) => {
    reads++;
    if (reads === 2) {
      return route.fulfill({ status: 429, headers: { 'Retry-After': '60' }, json: { message: 'Too many requests.' } });
    }
    return route.fulfill({ json: { success: true, data: { currentUsage: 40 + reads, monthlyLimit: 100 } } });
  });
  await page.goto(`${origin}/api/usage`);
  const key = page.getByLabel('API key', { exact: true });
  await key.fill('x'.repeat(Number(await key.getAttribute('maxlength'))));
  await page.getByRole('button', { name: 'View usage' }).click();
  const refresh = page.getByRole('button', { name: 'Refresh usage' });
  await refresh.waitFor();
  await page.clock.fastForward(65_000);
  assert.equal(reads, 1);
  await refresh.click();
  await page.getByRole('alert').filter({ hasText: 'Try again after' }).waitFor();
  assert.equal(await refresh.isDisabled(), true);
  assert.equal(await page.getByText('41', { exact: true }).isVisible(), true);
  await page.clock.fastForward(61_000);
  await page.getByRole('alert').filter({ hasText: 'Try again after' }).waitFor({ state: 'hidden' });
  assert.equal(reads, 2);
  await refresh.click();
  await page.getByText('43', { exact: true }).waitFor();
  assert.equal(reads, 3);
});

test('Turnstile failure and expiry can be retried with the original URL', async (t) => {
  const origin = await viteOrigin(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const url = 'https://example.com/file?a=%2f';
  let requests = 0;
  let submitted = 0;
  await page.route('**/*', async (route) => {
    const target = new URL(route.request().url());
    if (target.hostname === 'challenges.cloudflare.com' && target.pathname.endsWith('/api.js')) {
      // Fail the head script and the loader's automatic retry.
      if (requests++ < 2) return route.abort('failed');
      return route.fulfill({ contentType: 'application/javascript', body: widget });
    }
    if (target.origin !== origin) return route.abort();
    if (target.pathname === '/api/v1/urls') {
      submitted++;
      assert.deepEqual(route.request().postDataJSON(), { url, turnstileToken: 'fixture-turnstile-token' });
      if (submitted === 1) {
        return route.fulfill({ status: 403, json: { success: false, code: 'turnstile_failed', message: 'Verification failed.' } });
      }
      return route.fulfill({ status: 201, json: { success: true, data: { shortUrl: `${origin}/fixture` } } });
    }
    if (target.pathname.startsWith('/api/v1/')) return route.fulfill({ json: { success: true, data: {} } });
    return route.continue();
  });
  await page.goto(origin);
  const input = page.locator('form input');
  await input.fill(url);
  const status = page.getByRole('status').filter({ hasText: /Verification (failed|expired)/ });
  const retry = page.getByRole('button', { name: 'Retry verification' });
  await status.filter({ hasText: 'Verification failed.' }).waitFor();
  await retry.click();
  await page.waitForFunction(() => typeof window.expireFixtureToken === 'function');
  await status.waitFor({ state: 'hidden' });
  await page.evaluate(() => window.expireFixtureToken());
  await status.filter({ hasText: 'Verification expired.' }).waitFor();
  assert.equal(await input.inputValue(), url);
  await retry.click();
  await status.waitFor({ state: 'hidden' });
  await page.getByText('Waiting for verification…').waitFor({ state: 'hidden' });
  const submit = page.getByRole('button', { name: 'Submit link' });
  await submit.click();
  await status.filter({ hasText: 'Verification failed.' }).waitFor();
  assert.equal(await input.inputValue(), url);
  await retry.click();
  await page.getByText('Waiting for verification…').waitFor({ state: 'hidden' });
  await submit.click();
  await page.getByRole('button', { name: /copy/i }).waitFor();
  assert.equal(submitted, 2);
});

test('short links verify silently or present the challenge on the redirect page', async (t) => {
  const origin = await viteOrigin(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const marks = [];
  page.on('console', (msg) => {
    if (msg.text().startsWith('redirect-marks ')) marks.push(JSON.parse(msg.text().slice(15)));
  });
  await page.addInitScript(() => {
    const mark = performance.mark.bind(performance);
    performance.mark = (name, options) => {
      const entry = mark(name, options);
      if (name === 'lynky.redirect.post-start') {
        const stages = performance.getEntriesByType('mark').map((item) => item.name)
          .filter((stage) => stage.startsWith('lynky.redirect.')).map((stage) => stage.slice('lynky.redirect.'.length));
        console.debug('redirect-marks ' + JSON.stringify(stages));
      }
      return entry;
    };
  });
  const destination = origin + '/lynky-redirect.svg';
  const submissions = [];
  const entryRequests = [];
  let scriptRequests = 0;
  page.on('request', (request) => {
    const target = new URL(request.url());
    if (target.origin === origin) entryRequests.push(target.pathname);
  });

  await page.route('**/*', async (route) => {
    const request = route.request();
    const target = new URL(request.url());
    if (target.hostname === 'challenges.cloudflare.com' && target.pathname.endsWith('/api.js')) {
      scriptRequests++;
      return route.fulfill({
        contentType: 'application/javascript',
        body: `window.turnstile = {
          render(container, options) {
            window.redirectWidgetOptions = options;
            if (options.cData === 'Silent1') {
              queueMicrotask(() => options.callback('Silent1-token'));
            } else {
              options['before-interactive-callback']();
              const button = document.createElement('button');
              button.textContent = 'Solve fixture challenge';
              button.onclick = () => options.callback(options.cData + '-token');
              container.append(button);
              window.expireRedirectToken = options['expired-callback'];
            }
            return container;
          },
          remove(container) { container.replaceChildren(); },
        };`,
      });
    }
    if (target.href === destination) return route.fulfill({ body: 'Destination' });
    if (target.origin !== origin) return route.abort();
    if (target.pathname.startsWith('/api/v1/r/')) {
      const code = target.pathname.split('/').at(-1);
      submissions.push(code);
      assert.equal(request.method(), 'POST');
      assert.deepEqual(request.postDataJSON(), { turnstileToken: `${code}-token` });
      if (code === 'Prompt1' && submissions.filter((item) => item === code).length === 1) {
        return failNavigation(route, { status: 403, json: { code: 'turnstile_failed', message: 'Verification failed.' } });
      }
      return route.fulfill({ status: 303, headers: { location: destination } });
    }
    if (target.pathname.startsWith('/api/v1/')) return route.fulfill({ json: { success: true, data: {} } });
    return route.continue();
  });

  await page.goto(`${origin}/Silent1`);
  await page.waitForURL(destination);
  assert.deepEqual(submissions, ['Silent1']);
  assert.equal(scriptRequests, 1, 'head and widget share one script download');
  assert.deepEqual(marks[0], ['attempt', 'visit-checked', 'script-ready', 'widget-render', 'token',
    'post-start']);
  assert.ok(entryRequests.includes('/src/redirect-main.js'));
  assert.ok(!entryRequests.includes('/src/main.jsx'));
  assert.ok(!entryRequests.includes('/src/pages/Blog.jsx'));

  await page.goto(`${origin}/Prompt1`);
  await page.getByRole('heading', { name: 'Verify to continue' }).waitFor();
  const widget = await page.evaluate(() => {
    const { sitekey, appearance, action, cData } = window.redirectWidgetOptions;
    return { sitekey, appearance, action, cData };
  });
  assert.deepEqual(widget, {
    sitekey: 'fixture-redirect-site-key', appearance: 'interaction-only', action: 'redirect', cData: 'Prompt1',
  });
  assert.deepEqual(submissions, ['Silent1']);
  assert.equal(scriptRequests, 2, 'each redirect document downloads the script once');
  const initiator = await page.evaluate(() => performance.getEntriesByType('resource')
    .find((entry) => entry.name.startsWith('https://challenges.cloudflare.com/turnstile/'))?.initiatorType);
  assert.equal(initiator, 'script');

  const solve = page.getByRole('button', { name: 'Solve fixture challenge' });
  const retry = page.getByRole('button', { name: 'Try again' });
  await page.evaluate(() => window.expireRedirectToken());
  await page.getByText('Verification expired. Please try again.').waitFor();
  await retry.click();
  await solve.click();
  await page.getByText('Verification failed. Please try again.').waitFor();
  await retry.click();
  await solve.click();
  await page.waitForURL(destination);
  assert.deepEqual(submissions, ['Silent1', 'Prompt1', 'Prompt1']);
});

test('confirmed misses survive refresh and a second tab, with bounded retries and visible challenges', async (t) => {
  const origin = await viteOrigin(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const posts = [];
  const widgets = [];
  let response = { status: 404, json: { success: false, code: 'short_link_missing', cacheForMs: 10_000 } };
  const epoch = Date.now();
  let now = epoch;
  const setTime = (tab, time) => {
    now = time;
    return tab.clock.setFixedTime(time);
  };
  await context.exposeFunction('fixtureRendered', (options) => widgets.push(options));
  await context.route('**/*', async (route) => {
    const target = new URL(route.request().url());
    if (target.hostname === 'challenges.cloudflare.com') {
      return route.fulfill({ contentType: 'application/javascript', body: `window.turnstile = {
        render(el, options) {
          window.fixtureRendered({ code: options.cData, appearance: options.appearance });
          if (options.appearance === 'always' || options.cData === 'Manual1') {
            options['before-interactive-callback']();
            const solve = document.createElement('button');
            solve.textContent = 'Complete fixture verification';
            solve.onclick = () => options.callback('verified');
            el.append(solve);
          } else queueMicrotask(() => options.callback('verified'));
          return el;
        },
        remove(el) { el.replaceChildren(); },
      };` });
    }
    if (target.origin !== origin) return route.abort();
    if (target.pathname.startsWith('/api/v1/r/')) {
      posts.push(target.pathname);
      assert.deepEqual(route.request().postDataJSON(), { turnstileToken: 'verified' });
      if (response.status === 200) return route.fulfill({ status: 303, headers: { location: response.json.data.url } });
      return failNavigation(route, response, now);
    }
    return route.continue();
  });

  const page = await context.newPage();
  const second = await context.newPage();
  const missing = (tab) => tab.getByRole('heading', { name: 'This link went missing.' }).waitFor();
  const solve = (tab) => tab.getByRole('button', { name: 'Complete fixture verification' }).click();
  const cooldown = (tab) => tab.getByRole('heading', { name: 'This link is on cooldown' }).waitFor();

  await setTime(page, epoch);
  await page.goto(origin + '/NoLink');
  await missing(page);
  assert.equal(posts.length, 1);
  await setTime(page, epoch + 4_000);
  await page.reload();
  await missing(page);
  assert.equal(posts.length, 1);
  assert.equal(widgets.length, 1);
  await setTime(second, epoch + 8_000);
  await second.goto(origin + '/NoLink');
  await second.getByRole('heading', { name: 'Verify to continue' }).waitFor();
  await solve(second);
  await cooldown(second);
  assert.equal(posts.length, 1);
  assert.deepEqual(widgets.at(-1), { code: 'NoLink', appearance: 'always' });

  // The 10s negative marker and 60s idle history both expire before the cooldown.
  response = { status: 200, json: { success: true, data: { url: origin + '/lynky-redirect.svg' } } };
  await setTime(second, epoch + 10_001);
  await second.reload();
  await cooldown(second);
  await setTime(page, epoch + 107_000);
  await page.reload();
  await cooldown(page);
  assert.equal(posts.length, 1);
  assert.equal(widgets.length, 2);
  await page.goto(origin + '/noLink');
  await page.waitForURL(origin + '/lynky-redirect.svg');
  assert.equal(posts.length, 2, 'a different case-sensitive code can still resolve');

  await setTime(second, epoch + 108_000);
  await second.reload();
  await second.waitForURL(origin + '/lynky-redirect.svg');
  assert.equal(posts.length, 3, 'the original deadline survives visits in either tab');

  response = { status: 404, json: { success: false, code: 'short_link_missing', cacheForMs: 10_000 } };
  await page.goto(origin + '/Timed1');
  await missing(page);
  await setTime(page, epoch + 140_100);
  await page.reload();
  await page.getByRole('heading', { name: 'Verify to continue' }).waitFor();
  assert.equal(posts.length, 4);
  await solve(page);
  await cooldown(page);
  assert.equal(posts.length, 5, 'a fresh confirmed miss after verification starts a cooldown');
  await setTime(second, epoch + 239_100);
  await second.goto(origin + '/Timed1');
  await cooldown(second);
  assert.equal(posts.length, 5);

  // An interactive first visit can also earn a cooldown, but only on a confirmed miss.
  response = { status: 503, json: { success: false, message: 'Service temporarily unavailable' } };
  await second.goto(origin + '/Manual1');
  await solve(second);
  await second.getByRole('heading', { name: 'Could not open this link' }).waitFor();
  response = { status: 404, json: { success: false, code: 'short_link_missing', cacheForMs: 10_000 } };
  await second.getByRole('button', { name: 'Try again' }).click();
  await solve(second);
  await cooldown(second);

  for (const status of [404, 410, 403, 429, 503]) {
    response = { status, json: { success: false, message: 'Fixture response' } };
    const count = posts.length;
    await page.goto(origin + '/Other' + status);
    const result = page.getByRole('heading', { name: status === 404 || status === 410
      ? 'This link went missing.' : 'Could not open this link' });
    await result.waitFor();
    await page.reload();
    await result.waitFor();
    assert.equal(posts.length, count + 2, `uncacheable ${status} is retried`);
  }
});

test('redirect verification can be disabled even when the site key is configured', async (t) => {
  const origin = await viteOrigin(t, { redirect: 'false' });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const destination = origin + '/lynky-redirect.svg';
  const requests = [];
  let scriptRequests = 0;
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname === 'challenges.cloudflare.com') {
      scriptRequests++;
      return route.abort();
    }
    if (!['/Missing1', '/Expired1', '/Valid1'].includes(url.pathname)) return route.continue();
    assert.equal(request.method(), 'GET');
    requests.push(url.pathname);
    if (url.pathname === '/Valid1') return route.fulfill({ status: 302, headers: { location: destination } });
    return failNavigation(route, {status: url.pathname === '/Expired1' ? 410 : 404, json: {}});
  });
  for (const code of ['Missing1', 'Expired1']) {
    await page.goto(origin + '/' + code);
    await page.getByRole('heading', { name: 'This link went missing.' }).waitFor();
  }
  await page.goto(origin + '/Valid1');
  await page.waitForURL(destination);
  assert.deepEqual(requests, ['/Missing1', '/Expired1', '/Valid1']);
  assert.equal(scriptRequests, 0);
});

test('disabled homepage and Sysadmin recovery submit without loading Turnstile', async (t) => {
  const origin = await viteOrigin(t, { home: 'false', redirect: 'false', sysadmin: 'false' });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  let scriptRequests = 0;
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname === 'challenges.cloudflare.com') {
      scriptRequests++;
      return route.abort();
    }
    if (url.pathname === '/api/v1/urls' && request.method() === 'POST') {
      assert.deepEqual(request.postDataJSON(), { url: 'https://example.com/file' });
      return route.fulfill({ json: { success: true, data: { shortUrl: origin + '/Valid1' } } });
    }
    if (url.pathname.endsWith('/sysadmin/api/auth/status')) {
      return route.fulfill({ json: { success: true, data: { active: true } } });
    }
    if (url.pathname.endsWith('/sysadmin/api/auth/recovery')) {
      assert.deepEqual(request.postDataJSON(), { code: 'ABCDEFGH' });
      return route.fulfill({ json: { success: true, data: { stage: 'register' } } });
    }
    if (url.pathname.startsWith('/api/v1/')) return route.fulfill({ json: { success: true, data: {} } });
    return route.continue();
  });

  await page.goto(origin);
  await page.locator('form input').fill('https://example.com/file');
  await page.getByRole('button', { name: 'Submit link' }).click();
  await page.getByRole('button', { name: /copy/i }).waitFor();
  await page.goto(origin + '/sysadmin/recover');
  await page.getByLabel('Backup code').fill('ABCDEFGH');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Create passkey' }).waitFor();
  assert.equal(scriptRequests, 0);
});

test('local resolver preserves HTTP redirects and renders retry pages only for browsers', async t => {
  const { createServer } = await import('node:http');
  const backend = createServer((req, res) => {
    if (req.url === '/api/v1/r/Go7') {
      res.writeHead(302, { Location: 'https://example.org/' }).end();
      return;
    }
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '8' }).end('{}');
  }).listen(0, '127.0.0.1');
  await once(backend, 'listening');
  t.after(() => backend.close());
  const origin = await viteOrigin(t, {
    redirect: 'false', api: 'http://127.0.0.1:' + backend.address().port + '/api/v1',
  });
  const options = { headers: { accept: 'text/html' }, redirect: 'manual' };
  const success = await fetch(origin + '/Go7?private=1', options);
  assert.equal(success.status, 302);
  assert.equal(success.headers.get('location'), 'https://example.org/');
  const failure = await fetch(origin + '/api/v1/r/Wait7', { ...options, method: 'POST', body: 'fixture' });
  assert.equal(failure.status, 429);
  assert.equal(failure.headers.get('retry-after'), '8');
  assert.match(await failure.text(), /data-code="Wait7" data-status="429"/);
  const client = await fetch(origin + '/api/v1/r/Wait7');
  assert.deepEqual(await client.json(), {});
});
