import { MongoClient } from "mongodb";
import { setTimeout as sleep } from "node:timers/promises";

// CI uses the project driver instead of installing an extra administrative shell.
const client = new MongoClient("mongodb://127.0.0.1:27017/?directConnection=true", {
  serverSelectionTimeoutMS: 60_000,
});
try {
  const admin = client.db("admin");
  await admin.command({ replSetInitiate: {
    _id: "rs0", members: [{ _id: 0, host: "127.0.0.1:27017" }],
  } });
  const deadline = Date.now() + 60_000;
  while (!(await admin.command({ hello: 1 })).isWritablePrimary) {
    if (Date.now() > deadline) throw new Error("Replica set did not elect a primary");
    await sleep(500);
  }
} finally {
  await client.close();
}
