import type { Request, Response } from "express";
import mongoose from "mongoose";
import { connectDatabase } from "../database/index.database.js";
import { getEngineRuntime } from "../service/engines/runtime.js";
import { getCacheStatus } from "../service/redis.client.js";
import { getRequestContext } from "../service/request-context.service.js";
import { readRuntimeTelemetry } from "../service/telemetry.service.js";
import { env } from "../src/config/env.js";

/** Liveness: the process is up. Never touches MongoDB or config artifacts. */
export const healthController = (_req: Request, res: Response) => {
  return res.status(200).json({
    status: "ok",
    uptime: process.uptime(),
    ...(env.SERVER_STAGE_TIMINGS
      ? { telemetry: readRuntimeTelemetry({ reset: false }) }
      : {}),
    timestamp: new Date().toISOString(),
  });
};

const DB_PROBE_TIMEOUT_MS = 3000;
const DB_PROBE_TTL_MS = 1000;

type ReadyRuntime = {
  artifacts: {
    manifest: {
      artifactVersion: string;
      validatorVersion: string;
      sources?: { file: string; fetchedAt?: string | undefined }[];
    };
  };
  blocklist: {
    getState: () => {
      status: string;
      decision: string;
      reason?: string;
    };
  };
};

type ReadyDeps = {
  probeWrite?: () => Promise<unknown>;
  connectDatabase?: () => Promise<unknown>;
  getRuntime?: () => ReadyRuntime;
  getCacheStatus?: typeof getCacheStatus;
};

const withTimeout = async <T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("database probe timed out")),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
};

export const createReadyController = (
  deps: ReadyDeps = {}
) => {
  const connect = deps.connectDatabase ?? connectDatabase;
  const getRuntime = deps.getRuntime ?? getEngineRuntime;
  const getCache = deps.getCacheStatus ?? getCacheStatus;

  const write = deps.probeWrite ?? (async () => {
    const db = mongoose.connection.db;
    if (!db) throw new Error("Database unavailable");
    await db.collection<{ _id: string; checkedAt: Date }>("readiness").updateOne(
      { _id: "write" },
      { $currentDate: { checkedAt: true } },
      { upsert: true, timeoutMS: DB_PROBE_TIMEOUT_MS }
    );
  });
  let pending: Promise<boolean> | undefined;
  let cached = false;
  let validUntil = 0;

  const probeDatabase = (): Promise<boolean> => {
    if (pending) return pending;
    if (Date.now() < validUntil && (!cached || mongoose.connection.readyState === 1)) {
      return Promise.resolve(cached);
    }
    const probe = async () => {
      if (mongoose.connection.readyState !== 1) await connect();
      await write();
    };
    pending = withTimeout(probe(), DB_PROBE_TIMEOUT_MS)
      .then(() => true, () => false)
      .then((available) => {
        cached = available;
        validUntil = Date.now() + DB_PROBE_TTL_MS;
        pending = undefined;
        return available;
      });
    return pending;
  };

  return async (_req: Request, res: Response) => {
    const [databaseReady, cache] = await Promise.all([probeDatabase(), getCache()]);
    const runtime = getRuntime();
    const blocklistState = runtime.blocklist.getState();

    const config = {
      status: "ok",
      artifactVersion: runtime.artifacts.manifest.artifactVersion,
      validatorVersion: runtime.artifacts.manifest.validatorVersion,
    };

    const feedDates = runtime.artifacts.manifest.sources
      ?.filter(source => source.file.startsWith("blocklists/") && source.file.endsWith(".txt"))
      .map(source => Date.parse(source.fetchedAt ?? "")) ?? [];
    const oldest = Math.min(...feedDates);
    const blocklist = {
      oldestFeedAt: Number.isFinite(oldest) ? new Date(oldest).toISOString() : null,
      stale: !Number.isFinite(oldest) || Date.now() - oldest > 72 * 60 * 60 * 1000,
      status: blocklistState.status,
      decision: blocklistState.decision,
      ...(blocklistState.reason
        ? { reason: blocklistState.reason }
        : {}),
    };

    const ready =
      config.status === "ok" &&
      blocklist.status === "ok" &&
      databaseReady;

    return res.status(ready ? 200 : 503).json({
      status: ready && cache.available ? "ready" : "degraded",
      config,
      turnstile: {
        home: env.TURNSTILE_HOME_ENABLED,
        redirect: env.TURNSTILE_REDIRECT_ENABLED,
        sysadmin: env.TURNSTILE_SYSADMIN_ENABLED,
      },
      blocklist,
      db: {
        status: databaseReady ? "ok" : "unavailable",
      },
      cache,
      version: runtime.artifacts.manifest.artifactVersion,
      requestId: getRequestContext()?.requestId ?? null,
      timestamp: new Date().toISOString(),
    });
  };
};

export const readyController = createReadyController();
