import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { Request } from "express";

const testMongoUri = process.env.TEST_MONGODB_URI?.replace(/\/[^/?]+(\?.*)?$/, "/lynky-admin-passkey-tests$1");
Object.assign(process.env, {
  NODE_ENV: "test", MONGODB_URI: testMongoUri ?? "mongodb://127.0.0.1:1/lynky-auth-test",
  ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef", PUBLIC_URL: "https://lynky.test",
  EXPIRATION_DAYS: "30", SYSADMIN_RECOVERY_PEPPER: "ab".repeat(32),
  SYSADMIN_RATE_LIMIT_PER_HOUR: "1",
});

const { default: mongoose } = await import("mongoose");
const { connectDatabase } = await import("../database/index.database.js");
const { SysadminAccount, SysadminChallenge, SysadminThrottle } = await import("../models/sysadmin-auth.models.js");
const { seedAdminSession } = await import("./fixtures/sysadmin-session.js");
const {
  ADMIN_SESSION_COOKIE, ADMIN_SESSION_SLIDING_MS, ADMIN_SESSION_ABSOLUTE_MS,
  getAdminOrigin, getAdminSessionFromRequest, touchAdminSession, endAdminSession, newAdminToken,
  provisionSysadmin, startEnrollment, getSetupState, enrollmentOptions,
} = await import("../service/admin-auth.service.js");
const { reserveAdminAttempt, coolDownAdminAttempt } = await import("../service/admin-throttle.service.js");
const run = testMongoUri ? test : test.skip;

before(async () => {
  if (testMongoUri) {
    await connectDatabase();
    await Promise.all([SysadminAccount.deleteMany(), SysadminChallenge.deleteMany(), SysadminThrottle.deleteMany()]);
  }
});
after(async () => {
  if (testMongoUri) {
    await Promise.all([SysadminAccount.deleteMany(), SysadminChallenge.deleteMany(), SysadminThrottle.deleteMany()]);
    await mongoose.disconnect();
  }
});

const request = (session: { sessionId: string; csrfToken: string }): Request => ({
  cookies: { [ADMIN_SESSION_COOKIE]: session.sessionId },
  get: (header: string) => header === "x-csrf-token" ? session.csrfToken : undefined,
}) as unknown as Request;

run("setup token is one-time and enrollment is bound to its initiating browser", async () => {
  const token = await provisionSysadmin("sysuser", "http://localhost:5173");
  const browser = newAdminToken();
  await startEnrollment("setup", token, browser);
  await assert.rejects(startEnrollment("setup", token, newAdminToken()));
  await assert.rejects(enrollmentOptions(newAdminToken()));
  assert.equal((await getSetupState(browser)).stage, "register");
  const { challengeId } = await enrollmentOptions(browser);
  const row = await SysadminChallenge.findById(challengeId).lean();
  assert.ok(row?.encrypted);
  assert.equal(Object.hasOwn(row!, "challenge"), false);
});

run("idle and absolute deadlines reject expired sessions independently", async () => {
  const now = Date.now();
  const idle = await seedAdminSession({ lastSeenAt: now - ADMIN_SESSION_SLIDING_MS, createdAt: now - ADMIN_SESSION_SLIDING_MS });
  assert.equal(await getAdminSessionFromRequest(request(idle)), null);
  const absolute = await seedAdminSession({ createdAt: now - ADMIN_SESSION_ABSOLUTE_MS, lastSeenAt: now });
  assert.equal(await getAdminSessionFromRequest(request(absolute)), null);
  await assert.rejects(touchAdminSession(request(absolute)));
});

run("session polling does not extend inactivity and older logout cannot revoke a replacement", async () => {
  const first = await seedAdminSession({ lastSeenAt: Date.now() - 60_000 });
  const firstRead = await getAdminSessionFromRequest(request(first));
  assert.ok(firstRead);
  assert.equal((await getAdminSessionFromRequest(request(first)))?.expiresAt, firstRead.expiresAt);
  assert.ok((await touchAdminSession(request(first))).expiresAt > firstRead.expiresAt);
  const second = await seedAdminSession();
  await assert.rejects(endAdminSession(request(first)));
  assert.ok(await getAdminSessionFromRequest(request(second)));
  await endAdminSession(request(second));
  assert.equal(await getAdminSessionFromRequest(request(second)), null);
});

run("session checks, activity and sign-out remain available after the dashboard hits its limit", async (t) => {
  const { default: app } = await import("../src/app.js");
  const { flushBackgroundTasksForTests } = await import("../src/utils/background.js");
  const { sessionId, csrfToken } = await seedAdminSession();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await flushBackgroundTasksForTests();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/sysadmin/api`;
  const headers = {
    cookie: `${ADMIN_SESSION_COOKIE}=${sessionId}`,
    origin: getAdminOrigin(),
    "x-csrf-token": csrfToken,
  };
  const call = (path: string, method = "GET") => fetch(base + path, { method, headers });

  assert.equal((await call("/session")).status, 200);
  assert.equal((await call("/api-keys")).status, 200);
  assert.equal((await call("/api-keys")).status, 429);
  const check = await call("/session");
  assert.equal(check.headers.get("cache-control"), "no-store");
  assert.equal((await check.json()).data.authenticated, true);
  assert.equal((await call("/session/activity", "POST")).status, 200);
  assert.equal((await call("/logout", "POST")).status, 200);
  assert.equal((await call("/session").then((response) => response.json())).data.authenticated, false);
});

run("cooldown is shared by scope and source and stops further reservations", async () => {
  const first = await reserveAdminAttempt("recovery", "client-one", 5);
  await coolDownAdminAttempt(first);
  await assert.rejects(reserveAdminAttempt("recovery", "client-one", 5), { statusCode: 429 });
  assert.equal((await reserveAdminAttempt("signin", "client-one", 5)).attempts, 1);
  assert.equal((await reserveAdminAttempt("recovery", "client-two", 5)).attempts, 1);
  const limited = await Promise.allSettled(Array.from({ length: 10 }, () => reserveAdminAttempt("hard-cap", "client-one", 3)));
  assert.equal(limited.filter((result) => result.status === "fulfilled").length, 3);
});
