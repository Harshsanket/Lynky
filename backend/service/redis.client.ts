import type { Redis } from "@upstash/redis";
import { env } from "../src/config/env.js";
import { getUpstashRedis } from "../lib/redis.js";
import { logInfo, logWarn } from "./logger.js";

/**
 * Small cache-store contract shared by the Upstash implementation and the
 * in-memory development/test store. Redis is cache-only (Mongo remains the
 * source of truth), so every operation is allowed to fail without breaking a
 * request.
 */
export type CachePipelineCommand =
  | { type: "hSet"; key: string; field: string; value: string }
  | { type: "hIncrBy"; key: string; field: string; delta: number }
  | { type: "expire"; key: string; ttlSeconds: number }
  | { type: "del"; key: string };

/**
 * Fixed field whitelist for the per-minute metric hash. Anything outside this
 * set is rejected before Redis is touched.
 */
export const MINUTE_METRIC_FIELDS = [
  "requests",
  "latencySum",
  "latencyCount",
  "success",
  "failed",
  "status4xx",
  "status5xx",
  "status429",
  "errorCount",
  "cacheHit",
  "cacheMiss",
  "redisHit",
  "redisMiss",
  "mongoCalls",
  "redisCalls",
  "authFailures",
  "shortCodeExhausted",
  "linksGenerated",
  "linksCreated",
  "redirects",
] as const;

export type MinuteMetricField = (typeof MINUTE_METRIC_FIELDS)[number];

export interface RecordMinuteMetricsInput {
  key: string;
  pendingKey: string;
  routesKey: string;
  ttlSeconds: number;
  epoch: string;
  route: string;
  durationMs: number;
  maxDurationMs?: number;
  fields: Record<string, number>;
}

const MINUTE_METRIC_FIELD_SET = new Set<string>(
  MINUTE_METRIC_FIELDS
);

/** Validate a minute-metric write before touching Redis. */
export const validateMinuteMetricsInput = (
  input: RecordMinuteMetricsInput
): void => {
  if (
    !input ||
    typeof input.key !== "string" ||
    !input.key ||
    typeof input.pendingKey !== "string" ||
    !input.pendingKey ||
    typeof input.routesKey !== "string" ||
    !input.routesKey ||
    typeof input.epoch !== "string" ||
    !input.epoch ||
    typeof input.route !== "string" ||
    !input.route
  ) {
    throw new Error("invalid minute metric key");
  }

  if (
    !Number.isInteger(input.ttlSeconds) ||
    input.ttlSeconds <= 0
  ) {
    throw new Error("invalid minute metric ttl");
  }

  if (
    !Number.isInteger(input.durationMs) ||
    input.durationMs < 0 ||
    (input.maxDurationMs !== undefined &&
      (!Number.isInteger(input.maxDurationMs) || input.maxDurationMs < input.durationMs))
  ) {
    throw new Error("invalid minute metric duration");
  }

  for (const [field, delta] of Object.entries(
    input.fields ?? {}
  )) {
    if (!MINUTE_METRIC_FIELD_SET.has(field)) {
      throw new Error(`unexpected minute metric field: ${field}`);
    }

    if (!Number.isInteger(delta) || delta <= 0) {
      throw new Error(`invalid minute metric delta: ${field}`);
    }
  }
};

export interface CacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  del(...keys: string[]): Promise<void>;
  appendMetricBatch(payload: string): Promise<void>;
  readMetricBatches(limit: number): Promise<Array<{ id: string; payload: string }>>;
  deleteMetricBatches(ids: string[]): Promise<void>;
  delIfEquals(key: string, value: string): Promise<boolean>;
  incrBy(key: string, delta: number, ttlSeconds?: number): Promise<number>;
  incrByWithTtl(
    key: string,
    delta: number,
    ttlSeconds: number
  ): Promise<{ count: number; ttlMs: number }>;
  decrByIfExists(key: string, delta: number): Promise<number | null>;
  expire(key: string, ttlSeconds: number): Promise<void>;
  hGetAll(key: string): Promise<Record<string, string>>;
  getHashAndDelete(key: string): Promise<Record<string, string>>;
  claimCounterBatch(key: string, id: string): Promise<Record<string, string>>;
  acknowledgeCounterBatch(key: string, id: string, options?: CounterBatchAcknowledgement): Promise<void>;
  recordClicks(input: ClickCounterInput): Promise<string[]>;
  dueClicks(key: string, now: number, limit: number): Promise<string[]>;
  hIncrBy(key: string, field: string, delta: number): Promise<number>;
  setNx(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  hSet(key: string, field: string, value: string): Promise<void>;
  hDel(key: string, ...fields: string[]): Promise<void>;
  sAdd(key: string, member: string): Promise<void>;
  sMembers(key: string): Promise<string[]>;
  sRem(key: string, member: string): Promise<void>;
  recordMinuteMetrics(
    input: RecordMinuteMetricsInput
  ): Promise<void>;
  pipeline(commands: CachePipelineCommand[]): Promise<void>;
  redirectPreflight(
    rateLimitKey: string,
    linkKey: string
  ): Promise<{ count: number; cachedRaw: string | null }>;
}

export interface CounterBatchIndex {
  membersKey: string;
  member: string;
  parentKey: string;
  parentMember: string;
}

interface CounterBatchAcknowledgement {
  metricIndex?: CounterBatchIndex;
  clickDueKey?: string;
}

interface ClickCounterInput {
  keys: string[];
  dueKey: string;
  success: boolean;
  now: number;
  intervalMs: number;
  threshold: number;
  ttlSeconds: number;
}

const processingFor = (key: string) => `${key}:processing`;
const COUNTER_RETRY_TTL = 2 * 60 * 60;

export interface MetricKeyTtl {
  key: string;
  ttl: number;
}

/** Maintenance-only surface; unavailable on the memory fallback. */
export interface MetricMaintenanceStore {
  listOrphanedMetricKeys(
    pattern: string
  ): Promise<MetricKeyTtl[]>;
  deleteOrphanedMetricKeys(pattern: string): Promise<number>;
}

interface MemoryEntry {
  expiresAt: number | null;
  value: string | Map<string, string> | Set<string>;
}

const KEY_PREFIX =
  env.NODE_ENV === "test" ? "lynky:test:" : "lynky:";

const prefixed = (key: string): string => `${KEY_PREFIX}${key}`;
const metricStreamKey = prefixed("metrics:stream:v1");

/**
 * HGETALL may arrive as a flat [field, value, ...] array (automatic
 * deserialization is disabled) or as a plain object from newer client paths.
 */
export const normalizeHash = (raw: unknown): Record<string, string> => {
  if (Array.isArray(raw)) {
    if (raw.length % 2 !== 0) {
      logWarn("cache_hash_shape_unexpected", {
        errorCode: "cache_hash_shape",
        shape: "odd_array",
      });
    }

    const result: Record<string, string> = {};

    for (let index = 0; index < raw.length; index += 2) {
      const field = raw[index];
      const value = raw[index + 1];

      if (typeof field === "string" && typeof value === "string") {
        result[field] = value;
      } else {
        logWarn("cache_hash_shape_unexpected", {
          errorCode: "cache_hash_shape",
          shape: "malformed_pair",
        });
      }
    }

    return result;
  }

  if (raw && typeof raw === "object") {
    return Object.fromEntries(
      Object.entries(raw as Record<string, unknown>).map(
        ([field, value]) => [field, String(value)]
      )
    );
  }

  if (raw !== null && raw !== undefined) {
    logWarn("cache_hash_shape_unexpected", {
      errorCode: "cache_hash_shape",
      shape: typeof raw,
    });
  }

  return {};
};

/**
 * Process-local store used for development and tests. A restart loses all
 * entries; that is intentional because development must not touch Upstash.
 */
export class MemoryCacheStore implements CacheStore {
  private readonly entries = new Map<string, MemoryEntry>();
  private readonly clickDue = new Map<string, Map<string, number>>();
  private readonly metricBatches = new Map<string, string>();
  private nextMetricBatch = 0;

  private getEntry(key: string): MemoryEntry | null {
    const entry = this.entries.get(prefixed(key));

    if (!entry) {
      return null;
    }

    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.entries.delete(prefixed(key));
      return null;
    }

    return entry;
  }

  private setEntry(
    key: string,
    value: MemoryEntry["value"],
    ttlSeconds?: number
  ): void {
    this.entries.set(prefixed(key), {
      value,
      expiresAt:
        ttlSeconds === undefined
          ? null
          : Date.now() + ttlSeconds * 1000,
    });
  }

  async get(key: string): Promise<string | null> {
    const entry = this.getEntry(key);

    return typeof entry?.value === "string" ? entry.value : null;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    this.setEntry(key, value, ttlSeconds);
  }

  async del(...keys: string[]): Promise<void> {
    for (const key of keys) this.entries.delete(prefixed(key));
  }

  async appendMetricBatch(payload: string): Promise<void> {
    this.metricBatches.set(`${++this.nextMetricBatch}-0`, payload);
  }

  async readMetricBatches(limit: number): Promise<Array<{ id: string; payload: string }>> {
    return Array.from(this.metricBatches, ([id, payload]) => ({ id, payload })).slice(0, limit);
  }

  async deleteMetricBatches(ids: string[]): Promise<void> {
    for (const id of ids) this.metricBatches.delete(id);
  }

  async delIfEquals(key: string, value: string): Promise<boolean> {
    const entry = this.getEntry(key);

    if (!entry || entry.value !== value) {
      return false;
    }

    this.entries.delete(prefixed(key));

    return true;
  }

  async incrBy(
    key: string,
    delta: number,
    ttlSeconds?: number
  ): Promise<number> {
    const entry = this.getEntry(key);
    const current =
      typeof entry?.value === "string" ? Number(entry.value) : 0;
    const next = (Number.isFinite(current) ? current : 0) + delta;

    if (entry) {
      entry.value = String(next);

      if (ttlSeconds !== undefined && entry.expiresAt === null) {
        entry.expiresAt = Date.now() + ttlSeconds * 1000;
      }
    } else {
      this.setEntry(key, String(next), ttlSeconds);
    }

    return next;
  }

  async incrByWithTtl(
    key: string,
    delta: number,
    ttlSeconds: number
  ): Promise<{ count: number; ttlMs: number }> {
    const entry = this.getEntry(key);
    const current =
      typeof entry?.value === "string" ? Number(entry.value) : 0;
    const count = (Number.isFinite(current) ? current : 0) + delta;
    const now = Date.now();

    if (entry) {
      entry.value = String(count);

      if (entry.expiresAt === null) {
        entry.expiresAt = now + ttlSeconds * 1000;
      }
    } else {
      this.setEntry(key, String(count), ttlSeconds);
    }

    const expiresAt = this.getEntry(key)?.expiresAt ?? null;

    return {
      count,
      ttlMs:
        expiresAt === null
          ? ttlSeconds * 1000
          : Math.max(0, expiresAt - now),
    };
  }

  async decrByIfExists(
    key: string,
    delta: number
  ): Promise<number | null> {
    const entry = this.getEntry(key);

    if (typeof entry?.value !== "string") {
      return null;
    }

    const current = Number(entry.value);
    const next = (Number.isFinite(current) ? current : 0) - delta;

    entry.value = String(next);

    return next;
  }

  async expire(key: string, ttlSeconds: number): Promise<void> {
    const entry = this.getEntry(key);

    if (entry) {
      entry.expiresAt = Date.now() + ttlSeconds * 1000;
    }
  }

  async hGetAll(key: string): Promise<Record<string, string>> {
    const entry = this.getEntry(key);

    if (!(entry?.value instanceof Map)) {
      return {};
    }

    return Object.fromEntries(entry.value);
  }

  async getHashAndDelete(
    key: string
  ): Promise<Record<string, string>> {
    const entry = this.getEntry(key);

    if (!(entry?.value instanceof Map)) {
      return {};
    }

    const result = Object.fromEntries(entry.value);

    this.entries.delete(prefixed(key));

    return result;
  }

  async claimCounterBatch(key: string, id: string): Promise<Record<string, string>> {
    const processing = processingFor(key);
    const claimed = this.getEntry(processing);
    if (claimed?.value instanceof Map) return Object.fromEntries(claimed.value);

    const active = this.getEntry(key);
    if (!(active?.value instanceof Map)) return {};
    active.value.set("batchId", id);
    this.setEntry(processing, active.value, COUNTER_RETRY_TTL);
    this.entries.delete(prefixed(key));
    return Object.fromEntries(active.value);
  }

  async acknowledgeCounterBatch(key: string, id: string, options?: CounterBatchAcknowledgement): Promise<void> {
    const processing = this.getEntry(processingFor(key));
    if (processing?.value instanceof Map && processing.value.get("batchId") === id) {
      this.entries.delete(prefixed(processingFor(key)));
    }
    if (this.getEntry(key) || this.getEntry(processingFor(key))) return;
    if (options?.clickDueKey) this.clickDue.get(options.clickDueKey)?.delete(key);
    const index = options?.metricIndex;
    if (!index) return;
    const members = this.getEntry(index.membersKey);
    if (members?.value instanceof Set) members.value.delete(index.member);
    if (!(members?.value instanceof Set) || members.value.size === 0) {
      await this.sRem(index.parentKey, index.parentMember);
    }
  }

  async recordClicks(input: ClickCounterInput): Promise<string[]> {
    const due = this.clickDue.get(input.dueKey) ?? new Map<string, number>();
    this.clickDue.set(input.dueKey, due);
    return input.keys.filter((key) => {
      const entry = this.getEntry(key);
      const hash = entry?.value instanceof Map ? entry.value : new Map<string, string>();
      const attempts = Number(hash.get("attempts") ?? 0) + 1;
      const outcome = input.success ? "success" : "failed";
      const startedAt = Number(hash.get("startedAtMs") ?? input.now);
      hash.set("startedAtMs", String(startedAt));
      hash.set("lastVisitedAtMs", String(input.now));
      hash.set("attempts", String(attempts));
      hash.set(outcome, String(Number(hash.get(outcome) ?? 0) + 1));
      if (!due.has(key)) due.set(key, startedAt + input.intervalMs);
      this.setEntry(key, hash, input.ttlSeconds);
      return attempts >= input.threshold || startedAt + input.intervalMs <= input.now;
    });
  }

  async dueClicks(key: string, now: number, limit: number): Promise<string[]> {
    const due = this.clickDue.get(key);
    if (!due) return [];
    for (const counter of due.keys()) {
      if (!this.getEntry(counter) && !this.getEntry(processingFor(counter))) due.delete(counter);
    }
    return [...due].filter(([, at]) => at <= now)
      .sort((a, b) => a[1] - b[1]).slice(0, limit).map(([counter]) => counter);
  }

  async setNx(
    key: string,
    value: string,
    ttlSeconds: number
  ): Promise<boolean> {
    if (this.getEntry(key)) {
      return false;
    }

    this.setEntry(key, value, ttlSeconds);

    return true;
  }

  async hIncrBy(
    key: string,
    field: string,
    delta: number
  ): Promise<number> {
    const entry = this.getEntry(key);
    let hash: Map<string, string>;

    if (entry?.value instanceof Map) {
      hash = entry.value;
    } else {
      hash = new Map();
      this.setEntry(key, hash);
    }

    const current = Number(hash.get(field) ?? 0);
    const next = (Number.isFinite(current) ? current : 0) + delta;

    hash.set(field, String(next));

    return next;
  }

  async hSet(key: string, field: string, value: string): Promise<void> {
    const entry = this.getEntry(key);
    let hash: Map<string, string>;

    if (entry?.value instanceof Map) {
      hash = entry.value;
    } else {
      hash = new Map();
      this.setEntry(key, hash);
    }

    hash.set(field, value);
  }

  async hDel(key: string, ...fields: string[]): Promise<void> {
    const entry = this.getEntry(key);

    if (!(entry?.value instanceof Map)) {
      return;
    }

    for (const field of fields) {
      entry.value.delete(field);
    }

    if (entry.value.size === 0) {
      this.entries.delete(prefixed(key));
    }
  }

  async sAdd(key: string, member: string): Promise<void> {
    const entry = this.getEntry(key);
    let set: Set<string>;

    if (entry?.value instanceof Set) {
      set = entry.value;
    } else {
      set = new Set();
      this.setEntry(key, set);
    }

    set.add(member);
  }

  async sMembers(key: string): Promise<string[]> {
    const entry = this.getEntry(key);

    return entry?.value instanceof Set ? [...entry.value] : [];
  }

  async sRem(key: string, member: string): Promise<void> {
    const entry = this.getEntry(key);

    if (!(entry?.value instanceof Set)) {
      return;
    }

    entry.value.delete(member);

    if (entry.value.size === 0) {
      this.entries.delete(prefixed(key));
    }
  }

  async recordMinuteMetrics(
    input: RecordMinuteMetricsInput
  ): Promise<void> {
    validateMinuteMetricsInput(input);

    const existing = this.getEntry(input.key)?.value;
    const hash = existing instanceof Map ? existing : new Map<string, string>();
    for (const [field, delta] of Object.entries(input.fields)) {
      hash.set(field, String(Number(hash.get(field) ?? 0) + delta));
    }
    hash.set("minMs", String(Math.min(Number(hash.get("minMs") ?? Infinity), input.durationMs)));
    hash.set("maxMs", String(Math.max(Number(hash.get("maxMs") ?? 0), input.maxDurationMs ?? input.durationMs)));
    this.setEntry(input.key, hash, input.ttlSeconds);
    for (const [key, member] of [[input.pendingKey, input.epoch], [input.routesKey, input.route]] as const) {
      const previous = this.getEntry(key)?.value;
      const set = previous instanceof Set ? previous : new Set<string>();
      set.add(member);
      this.setEntry(key, set, input.ttlSeconds);
    }
  }

  async pipeline(commands: CachePipelineCommand[]): Promise<void> {
    for (const command of commands) {
      if (command.type === "hSet") {
        await this.hSet(command.key, command.field, command.value);
      } else if (command.type === "hIncrBy") {
        await this.hIncrBy(command.key, command.field, command.delta);
      } else if (command.type === "expire") {
        await this.expire(command.key, command.ttlSeconds);
      } else {
        await this.del(command.key);
      }
    }
  }

  async redirectPreflight(
    rateLimitKey: string,
    linkKey: string
  ): Promise<{ count: number; cachedRaw: string | null }> {
    const count = await this.incrBy(rateLimitKey, 1, 3600);
    const cachedRaw = await this.get(linkKey);

    return { count, cachedRaw };
  }
}

const LIST_ORPHANED_METRIC_KEYS_SCRIPT =
  "local keys = redis.call('KEYS', ARGV[1]); " +
  "local out = {}; " +
  "for i = 1, #keys do " +
  "local ttl = redis.call('TTL', keys[i]); " +
  "if ttl == -1 then " +
  "table.insert(out, keys[i]); " +
  "table.insert(out, tostring(ttl)); " +
  "end; " +
  "end; " +
  "return out";

const DELETE_ORPHANED_METRIC_KEYS_SCRIPT =
  "local keys = redis.call('KEYS', ARGV[1]); " +
  "local deleted = 0; " +
  "for i = 1, #keys do " +
  "if redis.call('TTL', keys[i]) == -1 then " +
  "redis.call('DEL', keys[i]); " +
  "deleted = deleted + 1; " +
  "end; " +
  "end; " +
  "return deleted";

const RECORD_MINUTE_METRICS_SCRIPT =
  "local ttl = tonumber(ARGV[1]); " +
  "local epoch = ARGV[2]; " +
  "local route = ARGV[3]; " +
  "local duration = tonumber(ARGV[4]); " +
  "local maxDuration = tonumber(ARGV[5]); " +
  "for i = 6, #ARGV, 2 do " +
  "redis.call('HINCRBY', KEYS[1], ARGV[i], ARGV[i + 1]); " +
  "end; " +
  "local min = redis.call('HGET', KEYS[1], 'minMs'); " +
  "local max = redis.call('HGET', KEYS[1], 'maxMs'); " +
  "if not min or duration < tonumber(min) then " +
  "redis.call('HSET', KEYS[1], 'minMs', duration); " +
  "end; " +
  "if not max or maxDuration > tonumber(max) then " +
  "redis.call('HSET', KEYS[1], 'maxMs', maxDuration); " +
  "end; " +
  "redis.call('EXPIRE', KEYS[1], ttl); " +
  "redis.call('SADD', KEYS[2], epoch); " +
  "redis.call('EXPIRE', KEYS[2], ttl); " +
  "redis.call('SADD', KEYS[3], route); " +
  "redis.call('EXPIRE', KEYS[3], ttl); " +
  "return 1";

const CLAIM_COUNTER_BATCH = `
  if redis.call('EXISTS', KEYS[2]) == 0 and redis.call('EXISTS', KEYS[1]) == 1 then
    redis.call('RENAME', KEYS[1], KEYS[2])
    redis.call('HSET', KEYS[2], 'batchId', ARGV[1])
    redis.call('EXPIRE', KEYS[2], ARGV[2])
  end
  return redis.call('HGETALL', KEYS[2])
`;

const ACK_COUNTER_BATCH = `
  if redis.call('HGET', KEYS[2], 'batchId') == ARGV[1] then
    redis.call('DEL', KEYS[2])
  end
  if redis.call('EXISTS', KEYS[1], KEYS[2]) ~= 0 then return 0 end
  if #KEYS == 3 then redis.call('ZREM', KEYS[3], ARGV[2]) end
  if #KEYS == 4 then
    redis.call('SREM', KEYS[3], ARGV[2])
    if redis.call('SCARD', KEYS[3]) == 0 then redis.call('SREM', KEYS[4], ARGV[3]) end
  end
  return 1
`;

const RECORD_CLICKS = `
  local ready = {}
  local now, interval, threshold = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
  for i = 2, #KEYS do
    local key = KEYS[i]
    redis.call('HSETNX', key, 'startedAtMs', ARGV[1])
    local started = tonumber(redis.call('HGET', key, 'startedAtMs'))
    local attempts = redis.call('HINCRBY', key, 'attempts', 1)
    redis.call('HINCRBY', key, ARGV[4], 1)
    redis.call('HSET', key, 'lastVisitedAtMs', ARGV[1])
    redis.call('EXPIRE', key, ARGV[5])
    redis.call('ZADD', KEYS[1], 'NX', started + interval, ARGV[i + 4])
    if attempts >= threshold or started + interval <= now then table.insert(ready, ARGV[i + 4]) end
  end
  return ready
`;

/**
 * Upstash REST store. Disabling automatic deserialization keeps all values as
 * the strings the cache contract expects; HGETALL therefore returns a flat
 * [field, value, ...] array that is normalized below.
 */
class UpstashCacheStore
  implements CacheStore, MetricMaintenanceStore
{
  constructor(private readonly client: Redis) {}

  async get(key: string): Promise<string | null> {
    return (await this.client.get<string>(prefixed(key))) ?? null;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    if (ttlSeconds === undefined) {
      await this.client.set(prefixed(key), value);
      return;
    }

    await this.client.set(prefixed(key), value, { ex: ttlSeconds });
  }

  async del(...keys: string[]): Promise<void> {
    if (keys.length) await this.client.del(...keys.map(prefixed));
  }

  async appendMetricBatch(payload: string): Promise<void> {
    await this.client.xadd(metricStreamKey, "*", { payload });
  }

  async readMetricBatches(limit: number): Promise<Array<{ id: string; payload: string }>> {
    const reply: unknown = await this.client.xrange(metricStreamKey, "-", "+", limit);
    // The client disables automatic deserialization, so XRANGE returns
    // [id, [field, value, ...]] tuples like Redis itself.
    if (!Array.isArray(reply)) throw new Error("Invalid metrics stream response");
    return reply.map((entry) => {
      const [id, fields] = entry as [unknown, unknown];
      if (typeof id !== "string" || !Array.isArray(fields) ||
        fields[0] !== "payload" || typeof fields[1] !== "string") {
        throw new Error("Invalid metrics stream entry");
      }
      return { id, payload: fields[1] };
    });
  }

  async deleteMetricBatches(ids: string[]): Promise<void> {
    if (ids.length) await this.client.xdel(metricStreamKey, ids);
  }

  async delIfEquals(key: string, value: string): Promise<boolean> {
    const result = await this.client.eval(
      "if redis.call('GET', KEYS[1]) == ARGV[1] then " +
        "return redis.call('DEL', KEYS[1]) else return 0 end",
      [prefixed(key)],
      [value]
    );

    return Number(result) === 1;
  }

  async incrBy(
    key: string,
    delta: number,
    ttlSeconds?: number
  ): Promise<number> {
    if (ttlSeconds === undefined) {
      return this.client.incrby(prefixed(key), delta);
    }

    const value = await this.client.eval(
      "local v = redis.call('INCRBY', KEYS[1], ARGV[1]); " +
        "if redis.call('TTL', KEYS[1]) < 0 then " +
        "redis.call('EXPIRE', KEYS[1], ARGV[2]) end; return v",
      [prefixed(key)],
      [String(delta), String(ttlSeconds)]
    );

    return Number(value);
  }

  async incrByWithTtl(
    key: string,
    delta: number,
    ttlSeconds: number
  ): Promise<{ count: number; ttlMs: number }> {
    const raw = await this.client.eval(
      "local v = redis.call('INCRBY', KEYS[1], ARGV[1]); " +
        "local ttl = redis.call('PTTL', KEYS[1]); " +
        "if ttl < 0 then " +
        "redis.call('EXPIRE', KEYS[1], ARGV[2]); " +
        "ttl = tonumber(ARGV[2]) * 1000 end; " +
        "return {v, ttl}",
      [prefixed(key)],
      [String(delta), String(ttlSeconds)]
    );

    const tuple = Array.isArray(raw) ? raw : [];
    const count = Number(tuple[0]);
    const ttlMs = Number(tuple[1]);

    return {
      count: Number.isFinite(count) ? count : 0,
      ttlMs: Number.isFinite(ttlMs) ? ttlMs : ttlSeconds * 1000,
    };
  }

  async decrByIfExists(
    key: string,
    delta: number
  ): Promise<number | null> {
    const raw = await this.client.eval(
      "if redis.call('EXISTS', KEYS[1]) == 1 then " +
        "return redis.call('DECRBY', KEYS[1], ARGV[1]) else return nil end",
      [prefixed(key)],
      [String(delta)]
    );

    if (raw === null || raw === undefined) {
      return null;
    }

    const value = Number(raw);

    return Number.isFinite(value) ? value : null;
  }

  async expire(key: string, ttlSeconds: number): Promise<void> {
    await this.client.expire(prefixed(key), ttlSeconds);
  }

  async hGetAll(key: string): Promise<Record<string, string>> {
    return normalizeHash(
      (await this.client.hgetall(prefixed(key))) as unknown
    );
  }

  async getHashAndDelete(
    key: string
  ): Promise<Record<string, string>> {
    const raw = await this.client.eval(
      "local v = redis.call('HGETALL', KEYS[1]); " +
        "if #v > 0 then redis.call('DEL', KEYS[1]) end; return v",
      [prefixed(key)],
      []
    );

    return normalizeHash(raw);
  }

  async claimCounterBatch(key: string, id: string): Promise<Record<string, string>> {
    const raw = await this.client.eval(CLAIM_COUNTER_BATCH,
      [prefixed(key), prefixed(processingFor(key))], [id, COUNTER_RETRY_TTL]);
    return normalizeHash(raw);
  }

  async acknowledgeCounterBatch(key: string, id: string, options?: CounterBatchAcknowledgement): Promise<void> {
    const keys = [key, processingFor(key)];
    const args = [id];
    if (options?.clickDueKey) {
      keys.push(options.clickDueKey);
      args.push(key);
    } else if (options?.metricIndex) {
      const index = options.metricIndex;
      keys.push(index.membersKey, index.parentKey);
      args.push(index.member, index.parentMember);
    }
    await this.client.eval(ACK_COUNTER_BATCH, keys.map(prefixed), args);
  }

  async recordClicks(input: ClickCounterInput): Promise<string[]> {
    return this.client.eval<string[], string[]>(RECORD_CLICKS,
      [input.dueKey, ...input.keys].map(prefixed), [
        String(input.now), String(input.intervalMs), String(input.threshold),
        input.success ? "success" : "failed", String(input.ttlSeconds), ...input.keys,
      ]);
  }

  async dueClicks(key: string, now: number, limit: number): Promise<string[]> {
    return this.client.zrange<string[]>(prefixed(key), 0, now, { byScore: true, offset: 0, count: limit });
  }

  async setNx(
    key: string,
    value: string,
    ttlSeconds: number
  ): Promise<boolean> {
    const result = await this.client.set(
      prefixed(key),
      value,
      { nx: true, ex: ttlSeconds }
    );

    return result === "OK";
  }

  async hIncrBy(
    key: string,
    field: string,
    delta: number
  ): Promise<number> {
    return this.client.hincrby(prefixed(key), field, delta);
  }

  async hSet(key: string, field: string, value: string): Promise<void> {
    await this.client.hset(prefixed(key), { [field]: value });
  }

  async hDel(key: string, ...fields: string[]): Promise<void> {
    await this.client.hdel(prefixed(key), ...fields);
  }

  async sAdd(key: string, member: string): Promise<void> {
    await this.client.sadd(prefixed(key), member);
  }

  async sMembers(key: string): Promise<string[]> {
    return this.client.smembers(prefixed(key));
  }

  async sRem(key: string, member: string): Promise<void> {
    await this.client.srem(prefixed(key), member);
  }

  async recordMinuteMetrics(
    input: RecordMinuteMetricsInput
  ): Promise<void> {
    validateMinuteMetricsInput(input);

    const args = [
      String(input.ttlSeconds),
      input.epoch,
      input.route,
      String(input.durationMs),
      String(input.maxDurationMs ?? input.durationMs),
    ];

    for (const [field, delta] of Object.entries(input.fields)) {
      args.push(field, String(delta));
    }

    await this.client.eval(
      RECORD_MINUTE_METRICS_SCRIPT,
      [
        prefixed(input.key),
        prefixed(input.pendingKey),
        prefixed(input.routesKey),
      ],
      args
    );
  }

  async listOrphanedMetricKeys(
    pattern: string
  ): Promise<MetricKeyTtl[]> {
    const raw = await this.client.eval(
      LIST_ORPHANED_METRIC_KEYS_SCRIPT,
      [],
      [pattern]
    );
    const flat = Array.isArray(raw) ? raw : [];
    const result: MetricKeyTtl[] = [];

    for (let index = 0; index + 1 < flat.length; index += 2) {
      result.push({
        key: String(flat[index]),
        ttl: Number(flat[index + 1]),
      });
    }

    return result;
  }

  async deleteOrphanedMetricKeys(pattern: string): Promise<number> {
    const raw = await this.client.eval(
      DELETE_ORPHANED_METRIC_KEYS_SCRIPT,
      [],
      [pattern]
    );

    return Number(raw);
  }

  async pipeline(commands: CachePipelineCommand[]): Promise<void> {
    if (commands.length === 0) {
      return;
    }

    const pipeline = this.client.pipeline();

    for (const command of commands) {
      if (command.type === "hSet") {
        pipeline.hset(prefixed(command.key), {
          [command.field]: command.value,
        });
      } else if (command.type === "hIncrBy") {
        pipeline.hincrby(
          prefixed(command.key),
          command.field,
          command.delta
        );
      } else if (command.type === "expire") {
        pipeline.expire(
          prefixed(command.key),
          command.ttlSeconds
        );
      } else {
        pipeline.del(prefixed(command.key));
      }
    }

    await pipeline.exec();
  }

  async redirectPreflight(
    rateLimitKey: string,
    linkKey: string
  ): Promise<{ count: number; cachedRaw: string | null }> {
    const pipeline = this.client.pipeline();

    pipeline.incrby(prefixed(rateLimitKey), 1);
    pipeline.expire(prefixed(rateLimitKey), 3600);
    pipeline.get<string>(prefixed(linkKey));

    const result = await pipeline.exec();

    return {
      count: Number(result[0] ?? 0),
      cachedRaw: (result[2] as string | null) ?? null,
    };
  }

  async ping(): Promise<void> {
    await this.client.ping();
  }
}

let store: CacheStore | null = null;

const createCacheStore = (): CacheStore => {
  if (!env.isProduction) {
    return new MemoryCacheStore();
  }

  const client = getUpstashRedis();

  if (!client) {
    throw new Error(
      "Upstash Redis is required in production. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN."
    );
  }

  return new UpstashCacheStore(client);
};

export const getCacheStore = (): CacheStore => {
  store ??= createCacheStore();
  return store;
};

/** Maintenance-only: returns null on the local memory fallback. */
export const getMetricMaintenanceStore =
  (): MetricMaintenanceStore | null => {
    const cache = getCacheStore();

    return cache instanceof UpstashCacheStore ? cache : null;
  };

export const getCacheStatus = (): {
  configured: boolean;
  available: boolean;
  mode: "redis" | "memory";
} => {
  if (store instanceof UpstashCacheStore) {
    return { configured: true, available: true, mode: "redis" };
  }

  return { configured: false, available: true, mode: "memory" };
};

export const initializeCache = async (): Promise<void> => {
  const cache = getCacheStore();

  if (cache instanceof UpstashCacheStore) {
    await cache.ping();
    logInfo("upstash_configured", { mode: "upstash" });
    return;
  }

  logInfo("cache_memory_mode", { mode: "memory" });
};

/** Test hook: replace the singleton with an in-memory store. */
export const setCacheStoreForTests = (next: CacheStore): void => {
  store = next;
};
