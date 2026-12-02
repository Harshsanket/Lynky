import test from "node:test";
import assert from "node:assert/strict";

import {
  clearNegative,
  clearNegativeCacheForTests,
  getCachedMiss,
  isNegativelyCached,
  markNegative,
} from "../service/negative-cache.service.js";

test("marks and clears a code", () => {
  clearNegativeCacheForTests();

  assert.equal(isNegativelyCached("abc123"), false);

  markNegative("abc123");
  assert.equal(isNegativelyCached("abc123"), true);

  clearNegative("abc123");
  assert.equal(isNegativelyCached("abc123"), false);
});

test("keeps the newest 10,000 inserted codes and refreshes existing entries in place", (t) => {
  clearNegativeCacheForTests();
  t.after(clearNegativeCacheForTests);
  t.mock.method(Date, "now", () => 100_000);
  for (let i = 0; i < 10_000; i++) markNegative(String(i));

  markNegative("1", 500, false);
  assert.ok(isNegativelyCached("0"), "refreshing a code must not evict another code");
  assert.deepEqual(getCachedMiss("1"), { expiresAt: 100_500, confirmed: false });

  for (let i = 10_000; i < 12_000; i++) markNegative(String(i));
  for (let i = 0; i < 12_000; i++) {
    assert.equal(isNegativelyCached(String(i)), i >= 2_000, `code ${i}`);
  }
});

test("a full-cache insertion inspects only the oldest key", (t) => {
  clearNegativeCacheForTests();
  t.after(clearNegativeCacheForTests);
  t.mock.method(Date, "now", () => 100_000);
  for (let i = 0; i < 10_000; i++) markNegative(String(i));

  // Count iterator steps during the insertion, independent of machine speed.
  const iterator = Object.getPrototypeOf(new Map().keys());
  const next = t.mock.method(iterator, "next");
  const forEach = t.mock.method(Map.prototype, "forEach");
  markNegative("new");
  next.mock.restore();
  forEach.mock.restore();

  assert.equal(next.mock.callCount(), 1);
  assert.equal(forEach.mock.callCount(), 0);
  assert.equal(getCachedMiss("0"), null);
  assert.ok(getCachedMiss("new"));
});

test("a refreshed miss expires at its new deadline", (t) => {
  clearNegativeCacheForTests();
  t.after(clearNegativeCacheForTests);
  let now = 10_000;
  t.mock.method(Date, "now", () => now);
  markNegative("renewed", 10);
  now += 5;
  markNegative("renewed", 20);
  now += 19;
  assert.ok(getCachedMiss("renewed"));
  now++;
  assert.equal(getCachedMiss("renewed"), null);
});
