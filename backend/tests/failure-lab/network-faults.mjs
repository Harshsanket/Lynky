import { once } from "node:events";
import { connect, createServer } from "node:net";
import { MongoClient } from "mongodb";
import Redis from "ioredis";

async function interceptLoopback(target, defaultPort) {
  const upstreamPort = Number(target.port || defaultPort);
  const connections = new Set();
  let paused = false;
  const server = createServer((client) => {
    if (paused) return client.destroy();
    const upstream = connect({ host: "127.0.0.1", port: upstreamPort });
    connections.add(client);
    connections.add(upstream);
    const closePair = () => {
      client.destroy();
      upstream.destroy();
      connections.delete(client);
      connections.delete(upstream);
    };
    client.on("error", closePair).on("close", closePair);
    upstream.on("error", closePair).on("close", closePair);
    client.setNoDelay(true).pipe(upstream);
    upstream.setNoDelay(true).pipe(client);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  target.port = String(server.address().port);
  return {
    pause() {
      paused = true;
      for (const socket of connections) socket.destroy();
    },
    restore() { paused = false; },
    close() {
      for (const socket of connections) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function openFaultConnections(mongoUrl, redisUrl) {
  const mongoControl = new MongoClient(mongoUrl.href, {
    serverSelectionTimeoutMS: 1500, appName: "lynky-failure-control",
  });
  const redisControl = new Redis(redisUrl.href, { maxRetriesPerRequest: 1 });
  await Promise.all([mongoControl.connect(), redisControl.ping()]);
  const [mongo, redis] = await Promise.all([interceptLoopback(mongoUrl, 27017), interceptLoopback(redisUrl, 6379)]);
  mongoUrl.searchParams.set("retryWrites", "false");
  mongoUrl.searchParams.set("retryReads", "false");
  mongoUrl.searchParams.set("appName", "lynky-failure-app");
  return {
    mongo, redis, mongoControl: mongoControl.db("admin"), redisControl,
    restore() { mongo.restore(); redis.restore(); },
    async close() {
      await Promise.all([mongo.close(), redis.close(), mongoControl.close(), redisControl.quit()]);
    },
  };
}
