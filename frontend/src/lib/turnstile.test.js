import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTurnstileScript, TURNSTILE_SCRIPT_ID } from './turnstile.js';

test('the widget adopts the in-flight head script and retries a failed load once requested', async (t) => {
  let script = { remove() { script = null; } };
  let appended = 0;
  globalThis.window = {};
  globalThis.document = {
    getElementById(id) {
      assert.equal(id, TURNSTILE_SCRIPT_ID);
      return script;
    },
    createElement: () => ({}),
    head: { appendChild(element) { script = element; appended++; } },
  };
  t.after(() => {
    delete globalThis.document;
    delete globalThis.window;
  });
  const first = loadTurnstileScript();
  assert.equal(loadTurnstileScript(), first);
  assert.equal(appended, 0);
  script.onerror();
  await assert.rejects(first, /Failed to load/);
  const retry = loadTurnstileScript();
  assert.equal(appended, 1);
  assert.equal(script.fetchPriority, 'high');
  window.turnstile = {};
  script.onload();
  assert.equal(await retry, window.turnstile);
  assert.equal(await loadTurnstileScript(), window.turnstile);
  assert.equal(appended, 1);
});
