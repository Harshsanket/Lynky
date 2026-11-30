import { env } from "../src/config/env.js";
import type { StageTimings } from "./stage-timing.service.js";

const MAX_SAMPLES = 2000;
const MAX_RECENT_LOGS = 50;

class TimingSeries {
  private values: number[] = [];
  private sum = 0;
  private min = Infinity;
  private max = 0;
  private count = 0;

  push(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;

    this.count += 1;
    this.sum += ms;
    if (ms < this.min) this.min = ms;
    if (ms > this.max) this.max = ms;

    if (this.values.length < MAX_SAMPLES) {
      this.values.push(ms);
    } else {
      this.values[this.count % MAX_SAMPLES] = ms;
    }
  }

  summary() {
    if (this.count === 0) {
      return { count: 0, avgMs: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
    }

    const sorted = [...this.values].sort((a, b) => a - b);
    const pct = (p: number) => {
      const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
      return Math.round((sorted[idx] ?? 0) * 1000) / 1000;
    };

    return {
      count: this.count,
      avgMs: Math.round((this.sum / this.count) * 1000) / 1000,
      minMs: Math.round(this.min * 1000) / 1000,
      p50Ms: pct(50),
      p95Ms: pct(95),
      p99Ms: pct(99),
      maxMs: Math.round(this.max * 1000) / 1000,
    };
  }

  reset(): void {
    this.values = [];
    this.sum = 0;
    this.min = Infinity;
    this.max = 0;
    this.count = 0;
  }
}

export interface TempMetricLogEntry {
  at: string;
  kind: "create" | "redirect" | "client-redirect";
  source: "public" | "api" | "resolve" | "browser";
  status: number;
  outcome: string;
  timings: Record<string, number>;
}

const state = {
  totalLinkEntries: 0,
  totalLinkOutput: 0,
  createdNew: 0,
  adoptedExisting: 0,
  publicEntries: 0,
  publicOutput: 0,
  apiEntries: 0,
  apiOutput: 0,
  apiQuotaRejected: 0,
  apiAuthRejected: 0,
  validationRejected: 0,
  turnstileRejected: 0,
  rateLimited429: 0,
  errors5xx: 0,

  redirectAttempts: 0,
  redirectSuccess: 0,
  redirectHotCacheHits: 0,
  redirectColdMongoHits: 0,
  redirectNegativeCacheHits: 0,
  redirectInvalidFormat: 0,
  redirect404: 0,
  redirect410: 0,

  createValidation: new TimingSeries(),
  createCleaning: new TimingSeries(),
  createDedupe: new TimingSeries(),
  createCodegen: new TimingSeries(),
  createDbInsert: new TimingSeries(),
  createTotal: new TimingSeries(),

  redirectCacheLookup: new TimingSeries(),
  redirectMongoLookup: new TimingSeries(),
  redirectDecryptValidate: new TimingSeries(),
  redirectTotalLookup: new TimingSeries(),
  clientRedirectTotal: new TimingSeries(),

  recentLogs: [] as TempMetricLogEntry[],
};

const pushLog = (entry: TempMetricLogEntry): void => {
  state.recentLogs.unshift(entry);
  if (state.recentLogs.length > MAX_RECENT_LOGS) {
    state.recentLogs.length = MAX_RECENT_LOGS;
  }
};

export const recordTempCreateMetric = (params: {
  source: "public" | "api";
  status: number;
  outcome:
    | "created"
    | "adopted"
    | "validation_error"
    | "turnstile_rejected"
    | "api_quota"
    | "api_auth"
    | "rate_limited"
    | "error";
  totalMs: number;
  timings?: StageTimings | null;
}): void => {
  if (!env.TEMP_METRICS_ENABLED) return;

  state.totalLinkEntries += 1;
  if (params.source === "api") state.apiEntries += 1;
  else state.publicEntries += 1;

  if (params.outcome === "created" || params.outcome === "adopted") {
    state.totalLinkOutput += 1;
    if (params.outcome === "created") state.createdNew += 1;
    else state.adoptedExisting += 1;

    if (params.source === "api") state.apiOutput += 1;
    else state.publicOutput += 1;
  } else if (params.outcome === "validation_error") {
    state.validationRejected += 1;
  } else if (params.outcome === "turnstile_rejected") {
    state.turnstileRejected += 1;
  } else if (params.outcome === "api_quota") {
    state.apiQuotaRejected += 1;
  } else if (params.outcome === "api_auth") {
    state.apiAuthRejected += 1;
  } else if (params.outcome === "rate_limited") {
    state.rateLimited429 += 1;
  } else {
    state.errors5xx += 1;
  }

  const t = params.timings;
  if (t) {
    state.createValidation.push(t.validationMs);
    state.createCleaning.push(t.cleaningMs);
    if (t.dedupeMs > 0) state.createDedupe.push(t.dedupeMs);
    state.createCodegen.push(t.codegenMs);
    state.createDbInsert.push(t.insertMs);
  }
  state.createTotal.push(params.totalMs);

  pushLog({
    at: new Date().toISOString(),
    kind: "create",
    source: params.source,
    status: params.status,
    outcome: params.outcome,
    timings: {
      totalMs: Math.round(params.totalMs * 1000) / 1000,
      ...(t
        ? {
            validationMs: Math.round(t.validationMs * 1000) / 1000,
            cleaningMs: Math.round(t.cleaningMs * 1000) / 1000,
            dedupeMs: Math.round(t.dedupeMs * 1000) / 1000,
            codegenMs: Math.round(t.codegenMs * 1000) / 1000,
            dbInsertMs: Math.round(t.insertMs * 1000) / 1000,
          }
        : {}),
    },
  });
};

export const recordTempRedirectMetric = (params: {
  status: number;
  outcome:
    | "hot_cache"
    | "cold_mongo"
    | "negative_cache"
    | "invalid_format"
    | "not_found"
    | "gone"
    | "rate_limited"
    | "error";
  cacheLookupMs: number;
  mongoLookupMs: number;
  decryptValidateMs: number;
  totalLookupMs: number;
}): void => {
  if (!env.TEMP_METRICS_ENABLED) return;

  state.redirectAttempts += 1;

  if (params.outcome === "hot_cache") {
    state.redirectSuccess += 1;
    state.redirectHotCacheHits += 1;
  } else if (params.outcome === "cold_mongo") {
    state.redirectSuccess += 1;
    state.redirectColdMongoHits += 1;
  } else if (params.outcome === "negative_cache") {
    state.redirectNegativeCacheHits += 1;
    state.redirect404 += 1;
  } else if (params.outcome === "invalid_format") {
    state.redirectInvalidFormat += 1;
    state.redirect404 += 1;
  } else if (params.outcome === "not_found") {
    state.redirect404 += 1;
  } else if (params.outcome === "gone") {
    state.redirect410 += 1;
  } else if (params.outcome === "rate_limited") {
    state.rateLimited429 += 1;
  } else {
    state.errors5xx += 1;
  }

  state.redirectCacheLookup.push(params.cacheLookupMs);
  if (params.mongoLookupMs > 0) {
    state.redirectMongoLookup.push(params.mongoLookupMs);
  }
  if (params.decryptValidateMs > 0) {
    state.redirectDecryptValidate.push(params.decryptValidateMs);
  }
  state.redirectTotalLookup.push(params.totalLookupMs);

  pushLog({
    at: new Date().toISOString(),
    kind: "redirect",
    source: "resolve",
    status: params.status,
    outcome: params.outcome,
    timings: {
      cacheLookupMs: Math.round(params.cacheLookupMs * 1000) / 1000,
      mongoLookupMs: Math.round(params.mongoLookupMs * 1000) / 1000,
      decryptValidateMs: Math.round(params.decryptValidateMs * 1000) / 1000,
      totalLookupMs: Math.round(params.totalLookupMs * 1000) / 1000,
    },
  });
};

export const recordTempClientRedirectMetric = (totalMs: number): void => {
  if (!env.TEMP_METRICS_ENABLED) return;
  if (!Number.isFinite(totalMs) || totalMs < 0 || totalMs > 60_000) return;

  state.clientRedirectTotal.push(totalMs);
  pushLog({
    at: new Date().toISOString(),
    kind: "client-redirect",
    source: "browser",
    status: 200,
    outcome: "browser_redirect",
    timings: { clientRedirectTotalMs: Math.round(totalMs * 1000) / 1000 },
  });
};

export const recordTempRateLimitHit = (): void => {
  if (!env.TEMP_METRICS_ENABLED) return;
  state.rateLimited429 += 1;
};

export const getTempMetricsSnapshot = () => ({
  enabled: env.TEMP_METRICS_ENABLED,
  capturedAt: new Date().toISOString(),
  counts: {
    totalLinkEntries: state.totalLinkEntries,
    totalLinkOutput: state.totalLinkOutput,
    createdNew: state.createdNew,
    adoptedExisting: state.adoptedExisting,
    publicEntries: state.publicEntries,
    publicOutput: state.publicOutput,
    apiEntries: state.apiEntries,
    apiOutput: state.apiOutput,
    apiQuotaRejected: state.apiQuotaRejected,
    apiAuthRejected: state.apiAuthRejected,
    validationRejected: state.validationRejected,
    turnstileRejected: state.turnstileRejected,
    rateLimited429: state.rateLimited429,
    errors5xx: state.errors5xx,
    redirectAttempts: state.redirectAttempts,
    redirectSuccess: state.redirectSuccess,
    redirectHotCacheHits: state.redirectHotCacheHits,
    redirectColdMongoHits: state.redirectColdMongoHits,
    redirectNegativeCacheHits: state.redirectNegativeCacheHits,
    redirectInvalidFormat: state.redirectInvalidFormat,
    redirect404: state.redirect404,
    redirect410: state.redirect410,
  },
  createTimings: {
    validation: state.createValidation.summary(),
    cleaning: state.createCleaning.summary(),
    dedupe: state.createDedupe.summary(),
    codegen: state.createCodegen.summary(),
    dbInsert: state.createDbInsert.summary(),
    totalToUser: state.createTotal.summary(),
  },
  redirectTimings: {
    cacheLookup: state.redirectCacheLookup.summary(),
    mongoLookup: state.redirectMongoLookup.summary(),
    decryptValidate: state.redirectDecryptValidate.summary(),
    totalLookup: state.redirectTotalLookup.summary(),
    clientRedirectToUser: state.clientRedirectTotal.summary(),
  },
  recentLogs: state.recentLogs,
});

export const resetTempMetrics = (): void => {
  state.totalLinkEntries = 0;
  state.totalLinkOutput = 0;
  state.createdNew = 0;
  state.adoptedExisting = 0;
  state.publicEntries = 0;
  state.publicOutput = 0;
  state.apiEntries = 0;
  state.apiOutput = 0;
  state.apiQuotaRejected = 0;
  state.apiAuthRejected = 0;
  state.validationRejected = 0;
  state.turnstileRejected = 0;
  state.rateLimited429 = 0;
  state.errors5xx = 0;
  state.redirectAttempts = 0;
  state.redirectSuccess = 0;
  state.redirectHotCacheHits = 0;
  state.redirectColdMongoHits = 0;
  state.redirectNegativeCacheHits = 0;
  state.redirectInvalidFormat = 0;
  state.redirect404 = 0;
  state.redirect410 = 0;
  state.createValidation.reset();
  state.createCleaning.reset();
  state.createDedupe.reset();
  state.createCodegen.reset();
  state.createDbInsert.reset();
  state.createTotal.reset();
  state.redirectCacheLookup.reset();
  state.redirectMongoLookup.reset();
  state.redirectDecryptValidate.reset();
  state.redirectTotalLookup.reset();
  state.clientRedirectTotal.reset();
  state.recentLogs = [];
};
