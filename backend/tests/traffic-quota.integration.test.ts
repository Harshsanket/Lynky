import test from "node:test";
import assert from "node:assert/strict";

const mongo = process.env.TEST_MONGODB_URI;
Object.assign(process.env, {
  NODE_ENV: "test",
  MONGODB_URI: mongo ?? "mongodb://127.0.0.1:1/traffic-quota-skipped",
  ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef",
  PUBLIC_URL: "https://lynky.test",
  EXPIRATION_DAYS: "30",
});
const { connectDatabase } = await import("../database/index.database.js");
const { refundRoutineAdminMetric, reserveTrafficQuota } = await import("../service/traffic-quota.service.js");

test("reserves monthly and quarter capacity atomically and resets both windows in UTC", { skip: !mongo }, async () => {
  const mongoose = await connectDatabase();
  const ledger = mongoose.connection.db!.collection<{ _id: string }>("trafficquotas");
  const ids: [string, string, string] = ["sysadmin:2077-05", "sysadmin:2077-06", "api:2077-05"];
  const limits = { monthlyRedisCommands: 5, per15Minutes: 3, perHour: 10 };
  const first = new Date("2077-05-31T23:30:00Z");
  const lastQuarter = new Date("2077-05-31T23:45:00Z");
  const nextMonth = new Date("2077-06-01T00:00:00Z");

  try {
    await ledger.deleteMany({ _id: { $in: ids } });
    const dashboards = await Promise.all([
      reserveTrafficQuota("sysadmin", limits, 2, 2, first),
      reserveTrafficQuota("sysadmin", limits, 2, 2, first),
    ]);
    assert.equal(dashboards.filter(({ reservation }) => reservation).length, 1);
    assert.equal(dashboards.find(({ window }) => window === "quarter")?.retryAt, lastQuarter.getTime());

    assert.equal((await reserveTrafficQuota("sysadmin", limits, 1, 2, lastQuarter)).reservation, ids[0]);
    assert.equal((await reserveTrafficQuota("sysadmin", limits, 1, 2, lastQuarter)).retryAt, nextMonth.getTime());
    await refundRoutineAdminMetric(ids[0]);
    assert.equal((await reserveTrafficQuota("sysadmin", limits, 1, 2, lastQuarter)).reservation, ids[0]);
    assert.equal((await reserveTrafficQuota("sysadmin", limits, 2, 2, nextMonth)).reservation, ids[1]);
    assert.equal((await reserveTrafficQuota("api", limits, 1, 5, first)).reservation, ids[2]);
    assert.equal((await reserveTrafficQuota("api", limits, 1, 1, first)).window, "month");
  } finally {
    await ledger.deleteMany({ _id: { $in: ids } });
    await mongoose.disconnect();
  }
});
