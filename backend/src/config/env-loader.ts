import {
  isProductionNodeEnv,
  normalizeNodeEnv,
} from "./environment.js";

/**
 * Pure configuration loader.
 *
 * Kept separate from `env.ts` so tests can exercise validation without
 * requiring real secrets or triggering the module-level singleton.
 *
 * Fail-fast: values that are required for the app to function (database URI,
 * encryption key, public URL, and the production frontend origin) throw.
 */
export type ClickStorageMode = "hybrid" | "exact" | "dynamic";
export type RedirectCacheMode = "runtime" | "redis" | "mongo" | "legacy";
export type RedirectCacheWrites = "all" | "positive" | "off";
export type MetricsMode = "stream" | "legacy" | "paused";

interface ProviderUsageEnv {
  upstashEmail: string;
  upstashApiKey: string;
  redisDatabaseId: string;
  redisCommandLimit: number | null;
  redisCommandReserve: number | null;
  qstashUserId: string;
  vercelToken: string;
  vercelTeamId: string;
  vercelFrontendProjectId: string;
  vercelBackendProjectId: string;
}

export interface TrafficLimitConfig {
  perHour: number;
  per15Minutes: number;
  monthlyRedisCommands: number;
}

export interface AppEnv {
  PORT: number;
  NODE_ENV: string;
  isProduction: boolean;
  MONGODB_URI: string;
  FRONTEND_URL: string | undefined;
  ALLOWED_ORIGINS: string[];
  PUBLIC_URL: string;
  MIN_CODE_LENGTH: number;
  MAX_CODE_LENGTH: number;
  MAX_CODE_ATTEMPTS: number;
  EXPIRATION_DAYS: number;
  API_KEY_MONTHLY_LIMIT: number;
  API_KEY_LENGTH: number;
  MAX_URL_LENGTH: number;
  ENCRYPTION_KEY: string;
  ALLOW_PRIVATE_SUFFIXES: boolean;
  BLOCKLIST_FAILURE_MODE: "open" | "closed";
  CONFIG_FULL_RUNTIME_VALIDATION: boolean;
  UPSTASH_REDIS_REST_URL: string | undefined;
  UPSTASH_REDIS_REST_TOKEN: string | undefined;
  WEB_CREATE_PER_IP: number;
  WEB_CREATE_PER_MINUTE: number;
  TRAFFIC_LIMITS: Record<"api" | "sysadmin", TrafficLimitConfig>;
  REDIRECT_EMERGENCY_RATE_LIMIT_PER_MIN: number;
  SYSADMIN_EMERGENCY_RATE_LIMIT_PER_MIN: number;
  SERVER_STAGE_TIMINGS: boolean;
  HOT_VISIT_THRESHOLD: number;
  HOT_WINDOW_SECONDS: number;
  HOT_CACHE_TTL_SECONDS: number;
  CLICK_STORAGE_MODE: ClickStorageMode;
  REDIRECT_CACHE_MODE: RedirectCacheMode;
  RUNTIME_CACHE_WRITES: RedirectCacheWrites;
  METRICS_MODE: MetricsMode;
  QSTASH_METRICS: { token?: string; url: string; currentKey: string; nextKey: string } | null;
  CLICK_EXACT_BELOW_PER_HOUR: number;
  CLICK_FLUSH_EVERY_N: number;
  CLICK_FLUSH_INTERVAL_MS: number;
  CLICK_PENDING_TTL_SECONDS: number;
  SYSADMIN_RECOVERY_PEPPER: string | undefined;
  TURNSTILE_HOME_ENABLED: boolean;
  TURNSTILE_SYSADMIN_ENABLED: boolean;
  TURNSTILE_SECRET_KEY: string | undefined;
  TURNSTILE_REDIRECT_ENABLED: boolean;
  TURNSTILE_REDIRECT_SECRET_KEY: string | undefined;
  TURNSTILE_HOSTNAMES: string[];
  TURNSTILE_FAILURE_MODE: "open" | "closed";
  INTERNAL_PROXY_SECRET: string | undefined;
  TEMP_METRICS_ENABLED: boolean;
  PROVIDER_USAGE: ProviderUsageEnv;
}

/** Parse and validate configuration from an environment-like object. */
export const loadEnv = (
  source: Record<string, string | undefined> = process.env
): AppEnv => {
  /* ------------------------------------------------------------------------ */
  /*  Required values                                                          */
  /* ------------------------------------------------------------------------ */

  const MONGODB_URI = source.MONGODB_URI;

  if (!MONGODB_URI) {
    throw new Error(
      "MONGODB_URI is not defined. Set it in your environment before starting the server."
    );
  }

  if (
    !MONGODB_URI.startsWith("mongodb://") &&
    !MONGODB_URI.startsWith("mongodb+srv://")
  ) {
    throw new Error(
      "MONGODB_URI is invalid. Expected a 'mongodb://' or 'mongodb+srv://' URI."
    );
  }

  /* ------------------------------------------------------------------------ */
  /*  Optional values with safe defaults                                       */
  /* ------------------------------------------------------------------------ */

  const PORT =
    source.PORT === undefined
      ? 5001
      : Number(source.PORT);

  if (
    !Number.isInteger(PORT) ||
    PORT < 1 ||
    PORT > 65535
  ) {
    throw new Error("PORT is not configured correctly");
  }

  /*
   * A Vercel production deployment must declare its environment explicitly.
   * Otherwise a forgotten NODE_ENV would silently boot production as
   * development.
   */
  if (
    !isProductionNodeEnv(source.NODE_ENV) &&
    source.VERCEL_ENV?.trim().toLowerCase() === "production"
  ) {
    throw new Error(
      "NODE_ENV must be set to production when VERCEL_ENV=production"
    );
  }

  /*
   * Node deployments conventionally use the lowercase value `production`
   * (Vercel, for example), so normalise before comparing. Unknown names are
   * rejected instead of silently behaving like development.
   */
  const NODE_ENV = normalizeNodeEnv(source.NODE_ENV);

  if (
    !["development", "test", "production"].includes(NODE_ENV)
  ) {
    throw new Error(
      "NODE_ENV must be one of: development, test, production"
    );
  }

  const isProduction = isProductionNodeEnv(NODE_ENV);

  /*
   * FRONTEND_URL is an origin, not a page URL: CORS compares exact origins,
   * so a path or query would silently never match. Normalise through `URL`
   * and keep only the origin.
   */
  let FRONTEND_URL: string | undefined;

  if (source.FRONTEND_URL?.trim()) {
    try {
      const parsed = new URL(source.FRONTEND_URL.trim());

      if (
        (parsed.protocol !== "http:" &&
          parsed.protocol !== "https:") ||
        parsed.pathname !== "/" ||
        parsed.search ||
        parsed.hash ||
        parsed.username ||
        parsed.password
      ) {
        throw new Error("not an origin");
      }

      FRONTEND_URL = parsed.origin;
    } catch {
      throw new Error(
        "FRONTEND_URL must be a valid http(s) origin without a path, query, or credentials"
      );
    }
  }

  if (isProduction && !FRONTEND_URL) {
    throw new Error(
      "FRONTEND_URL is not configured. It is required in production so the API can allow the site origin."
    );
  }

  /* CORS: production allows only the configured frontend; development also
   * accepts an explicitly configured FRONTEND_URL (staging/custom ports). */
  const ALLOWED_ORIGINS = isProduction
    ? [FRONTEND_URL as string]
    : Array.from(
        new Set(
          ["http://localhost:5173", FRONTEND_URL].filter(
            (origin): origin is string => Boolean(origin)
          )
        )
      );

  /* Short code generation. */
  const MIN_CODE_LENGTH =
    source.MIN_CODE_LENGTH === undefined
      ? 4
      : Number(source.MIN_CODE_LENGTH);

  const MAX_CODE_LENGTH =
    source.MAX_CODE_LENGTH === undefined
      ? 6
      : Number(source.MAX_CODE_LENGTH);

  const MAX_CODE_ATTEMPTS =
    source.MAX_CODE_ATTEMPTS === undefined
      ? 10
      : Number(source.MAX_CODE_ATTEMPTS);

  if (
    !Number.isInteger(MIN_CODE_LENGTH) ||
    !Number.isInteger(MAX_CODE_LENGTH) ||
    MIN_CODE_LENGTH < 1 ||
    MAX_CODE_LENGTH < MIN_CODE_LENGTH
  ) {
    throw new Error(
      "MIN_CODE_LENGTH / MAX_CODE_LENGTH are not configured correctly"
    );
  }

  if (
    MAX_CODE_LENGTH > 8
  ) {
    throw new Error(
      "MAX_CODE_LENGTH must be <= 8; the generator uses 48 bits of entropy"
    );
  }

  if (
    !Number.isInteger(MAX_CODE_ATTEMPTS) ||
    MAX_CODE_ATTEMPTS < 1
  ) {
    throw new Error(
      "MAX_CODE_ATTEMPTS is not configured correctly"
    );
  }

  /* Link lifetime (days). */
  const EXPIRATION_DAYS = Number(source.EXPIRATION_DAYS);

  if (!Number.isFinite(EXPIRATION_DAYS) || EXPIRATION_DAYS <= 0) {
    throw new Error("EXPIRATION_DAYS is not configured correctly");
  }

  /* API key quota. */
  const API_KEY_MONTHLY_LIMIT =
    source.API_KEY_MONTHLY_LIMIT === undefined
      ? 10_000
      : (() => {
          const v = Number(source.API_KEY_MONTHLY_LIMIT);
          if (!Number.isInteger(v) || v < 1 || v > 100_000_000) {
            throw new Error(
              "API_KEY_MONTHLY_LIMIT must be an integer between 1 and 100000000"
            );
          }
          return v;
        })();

  /* API key secret length (characters). */
  const API_KEY_LENGTH =
    source.API_KEY_LENGTH === undefined
      ? 45
      : Number(source.API_KEY_LENGTH);

  if (
    !Number.isInteger(API_KEY_LENGTH) ||
    API_KEY_LENGTH < 16 ||
    API_KEY_LENGTH > 512
  ) {
    throw new Error(
      "API_KEY_LENGTH must be an integer between 16 and 512"
    );
  }

  /* Maximum accepted input URL length (characters). */
  const MAX_URL_LENGTH =
    source.MAX_URL_LENGTH === undefined
      ? 640
      : Number(source.MAX_URL_LENGTH);

  if (
    !Number.isInteger(MAX_URL_LENGTH) ||
    MAX_URL_LENGTH <= 0 ||
    MAX_URL_LENGTH > 4096
  ) {
    throw new Error(
      "MAX_URL_LENGTH must be an integer between 1 and 4096"
    );
  }

  // Short links are served at /{code} by both the frontend and the proxy.
  let PUBLIC_URL: string;

  try {
    const parsed = new URL(source.PUBLIC_URL?.trim() ?? "");

    if (
      !["http:", "https:"].includes(parsed.protocol) ||
      parsed.href !== parsed.origin + "/"
    ) {
      throw new Error("invalid public origin");
    }

    PUBLIC_URL = parsed.origin;
  } catch {
    throw new Error(
      "PUBLIC_URL must be a valid http(s) origin without a subpath, query, fragment, or credentials"
    );
  }

  /* Encryption key for URL storage (AES-256-GCM + HMAC-SHA-256). */
  const ENCRYPTION_KEY = source.ENCRYPTION_KEY;

  if (!ENCRYPTION_KEY) {
    throw new Error("ENCRYPTION_KEY is not configured");
  }

  if (ENCRYPTION_KEY.length < 32) {
    throw new Error(
      "ENCRYPTION_KEY must be at least 32 characters; generate one with `openssl rand -base64 32`"
    );
  }

  if (isProduction && ENCRYPTION_KEY.trim() === "a9Pz/oGv9YZMsHZ7xkpchPwfrMWW7dr9eRdupIu8CBI=") {
    throw new Error("ENCRYPTION_KEY must not use the published example value in production");
  }

  /*
   * Whether hosts resolving under private public-suffix entries (*.eu.org,
   * *.pp.ua, *.github.io-style free-suffix spaces) count as valid registrable
   * domains. Off by default: those spaces are abuse-ridden and hosts on them
   * are indistinguishable from a suffix-only URL.
   */
  const ALLOW_PRIVATE_SUFFIXES = ["1", "true"].includes(
    (source.ALLOW_PRIVATE_SUFFIXES ?? "").trim().toLowerCase()
  );

  const BLOCKLIST_FAILURE_MODE = (
    source.BLOCKLIST_FAILURE_MODE ?? "closed"
  )
    .trim()
    .toLowerCase();

  if (
    BLOCKLIST_FAILURE_MODE !== "open" &&
    BLOCKLIST_FAILURE_MODE !== "closed"
  ) {
    throw new Error(
      "BLOCKLIST_FAILURE_MODE must be one of: open, closed"
    );
  }

  /*
   * Full artifact validation is a development-only gate. Production keeps the
   * fast compiled-artifact path regardless of the environment value.
   */
  const CONFIG_FULL_RUNTIME_VALIDATION =
    !isProduction &&
    ["1", "true"].includes(
      (source.CONFIG_FULL_RUNTIME_VALIDATION ?? "").trim().toLowerCase()
    );

  /* ------------------------------------------------------------------------ */
  /*  Redis cache / click accounting / global limit                           */
  /* ------------------------------------------------------------------------ */

  let UPSTASH_REDIS_REST_URL: string | undefined;
  let UPSTASH_REDIS_REST_TOKEN: string | undefined;

  if (source.UPSTASH_REDIS_REST_URL?.trim()) {
    try {
      const parsed = new URL(source.UPSTASH_REDIS_REST_URL.trim());

      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("not an http(s) URL");
      }

      if (isProduction && parsed.protocol !== "https:") {
        throw new Error("production requires https");
      }

      if (
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash
      ) {
        throw new Error("not an origin");
      }

      UPSTASH_REDIS_REST_URL = parsed.origin;
    } catch {
      throw new Error(
        "UPSTASH_REDIS_REST_URL must be a valid http(s) URL without credentials, query, or fragment"
      );
    }
  }

  if (source.UPSTASH_REDIS_REST_TOKEN?.trim()) {
    UPSTASH_REDIS_REST_TOKEN = source.UPSTASH_REDIS_REST_TOKEN.trim();
  }

  if (
    Boolean(UPSTASH_REDIS_REST_URL) !==
    Boolean(UPSTASH_REDIS_REST_TOKEN)
  ) {
    throw new Error(
      "UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set together"
    );
  }

  if (isProduction && !UPSTASH_REDIS_REST_URL) {
    throw new Error(
      "UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are required in production"
    );
  }

  const integerSetting = (
    name: string,
    fallback: number,
    options: { min?: number; max?: number } = {}
  ): number => {
    const raw = source[name];
    const value = raw === undefined ? fallback : Number(raw);
    const min = options.min ?? 0;
    const max = options.max ?? Number.MAX_SAFE_INTEGER;

    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(
        `${name} must be an integer between ${min} and ${max}`
      );
    }

    return value;
  };

  const scopedRate = (name: string): number => {
    if (source[name] !== undefined) return integerSetting(name, 0, { min: 1 });
    if (isProduction) throw new Error(`${name} is required in production`);
    return 0;
  };
  const trafficSettings = (prefix: "API" | "SYSADMIN"): TrafficLimitConfig => ({
    perHour: scopedRate(`${prefix}_RATE_LIMIT_PER_HOUR`),
    per15Minutes: scopedRate(`${prefix}_RATE_LIMIT_PER_15_MIN`),
    monthlyRedisCommands: integerSetting(`${prefix}_REDIS_COMMAND_LIMIT_PER_MONTH`, 0),
  });
  const TRAFFIC_LIMITS = {
    api: trafficSettings("API"),
    sysadmin: trafficSettings("SYSADMIN"),
  };
  const REDIRECT_EMERGENCY_RATE_LIMIT_PER_MIN = integerSetting(
    "REDIRECT_EMERGENCY_RATE_LIMIT_PER_MIN", 30, { min: 1 }
  );
  const SYSADMIN_EMERGENCY_RATE_LIMIT_PER_MIN = integerSetting(
    "SYSADMIN_EMERGENCY_RATE_LIMIT_PER_MIN", 15, { min: 1 }
  );
  const SERVER_STAGE_TIMINGS = ["1", "true"].includes(
    (source.SERVER_STAGE_TIMINGS ?? "").trim().toLowerCase()
  );

  if (SERVER_STAGE_TIMINGS && isProduction) {
    throw new Error(
      "SERVER_STAGE_TIMINGS is development-only and cannot be enabled in production"
    );
  }
  const HOT_VISIT_THRESHOLD = integerSetting(
    "HOT_VISIT_THRESHOLD",
    4,
    { min: 1, max: 1000 }
  );
  const HOT_WINDOW_SECONDS = integerSetting(
    "HOT_WINDOW_SECONDS",
    300,
    { min: 1, max: 86_400 }
  );
  const HOT_CACHE_TTL_SECONDS = integerSetting(
    "HOT_CACHE_TTL_SECONDS",
    900,
    { min: 1, max: 86_400 }
  );
  const CLICK_EXACT_BELOW_PER_HOUR = integerSetting(
    "CLICK_EXACT_BELOW_PER_HOUR",
    2000,
    { min: 0, max: 1_000_000 }
  );
  const CLICK_FLUSH_EVERY_N = integerSetting(
    "CLICK_FLUSH_EVERY_N",
    10,
    { min: 1, max: 1_000_000 }
  );
  const CLICK_FLUSH_INTERVAL_MS = integerSetting(
    "CLICK_FLUSH_INTERVAL_MS",
    60_000,
    { min: 1, max: 86_400_000 }
  );
  const CLICK_PENDING_TTL_SECONDS = integerSetting(
    "CLICK_PENDING_TTL_SECONDS",
    86_400,
    { min: 1, max: 31_536_000 }
  );

  const CLICK_STORAGE_MODE = (
    source.CLICK_STORAGE_MODE ?? "hybrid"
  )
    .trim()
    .toLowerCase();

  if (
    CLICK_STORAGE_MODE !== "hybrid" &&
    CLICK_STORAGE_MODE !== "exact" &&
    CLICK_STORAGE_MODE !== "dynamic"
  ) {
    throw new Error(
      "CLICK_STORAGE_MODE must be one of: hybrid, exact, dynamic"
    );
  }

  /* ------------------------------------------------------------------------ */
  /*  Sysadmin                                                                */
  /* ------------------------------------------------------------------------ */

  const SYSADMIN_RECOVERY_PEPPER = source.SYSADMIN_RECOVERY_PEPPER?.trim() || undefined;
  if (SYSADMIN_RECOVERY_PEPPER && !/^[a-f0-9]{64}$/i.test(SYSADMIN_RECOVERY_PEPPER)) {
    throw new Error("SYSADMIN_RECOVERY_PEPPER must be 64 hex characters from a random generator");
  }

  /* ------------------------------------------------------------------------ */
  /*  Cloudflare Turnstile */
  /* ------------------------------------------------------------------------ */

  const TURNSTILE_SECRET_KEY =
    source.TURNSTILE_SECRET_KEY?.trim() || undefined;
  const turnstileEnabled = (name: string): boolean => {
    const value = source[name]?.trim();
    if (value !== "true" && value !== "false") {
      throw new Error(`${name} must be set to true or false`);
    }
    return value === "true";
  };
  const TURNSTILE_HOME_ENABLED = turnstileEnabled("TURNSTILE_HOME_ENABLED");
  const TURNSTILE_REDIRECT_ENABLED = turnstileEnabled("TURNSTILE_REDIRECT_ENABLED");
  const TURNSTILE_SYSADMIN_ENABLED = turnstileEnabled("TURNSTILE_SYSADMIN_ENABLED");
  const TURNSTILE_REDIRECT_SECRET_KEY =
    source.TURNSTILE_REDIRECT_SECRET_KEY?.trim() || undefined;

  const rawTurnstileHostnames = source.TURNSTILE_HOSTNAMES?.trim();
  const TURNSTILE_HOSTNAMES = rawTurnstileHostnames
    ? rawTurnstileHostnames
        .split(",")
        .map((hostname) => hostname.trim().toLowerCase())
        .filter(Boolean)
    : isProduction && FRONTEND_URL
      ? [new URL(FRONTEND_URL).hostname.toLowerCase()]
      : [];

  const TURNSTILE_FAILURE_MODE = (
    source.TURNSTILE_FAILURE_MODE ?? "open"
  )
    .trim()
    .toLowerCase();

  if (
    TURNSTILE_FAILURE_MODE !== "open" &&
    TURNSTILE_FAILURE_MODE !== "closed"
  ) {
    throw new Error(
      "TURNSTILE_FAILURE_MODE must be one of: open, closed"
    );
  }

  const INTERNAL_PROXY_SECRET =
    source.INTERNAL_PROXY_SECRET?.trim() || undefined;

  if (isProduction) {
    if (!INTERNAL_PROXY_SECRET) throw new Error("INTERNAL_PROXY_SECRET is required in production");
    if (!FRONTEND_URL?.startsWith("https:") || !PUBLIC_URL.startsWith("https:")) {
      throw new Error("FRONTEND_URL and PUBLIC_URL require HTTPS in production");
    }
    const options = new URLSearchParams(MONGODB_URI.split("?")[1] ?? "");
    for (const [name, value] of options) {
      const key = name.toLowerCase();
      if ((["tls", "ssl"].includes(key) && value.toLowerCase() !== "true") ||
          (["tlsinsecure", "tlsallowinvalidcertificates", "tlsallowinvalidhostnames"].includes(key)
            && value.toLowerCase() !== "false")) {
        throw new Error("MONGODB_URI requires verified TLS in production");
      }
    }
    if ((TURNSTILE_HOME_ENABLED || TURNSTILE_SYSADMIN_ENABLED) && !TURNSTILE_SECRET_KEY) {
      throw new Error("TURNSTILE_SECRET_KEY is required for the enabled verification flow");
    }
    if (TURNSTILE_REDIRECT_ENABLED && !TURNSTILE_REDIRECT_SECRET_KEY) {
      throw new Error("TURNSTILE_REDIRECT_SECRET_KEY is required for redirect verification");
    }
  }

  const currentKey = source.QSTASH_CURRENT_SIGNING_KEY?.trim();
  const nextKey = source.QSTASH_NEXT_SIGNING_KEY?.trim();
  const metricsUrl = source.QSTASH_METRICS_URL?.trim();
  const token = source.QSTASH_TOKEN?.trim();
  const QSTASH_METRICS = currentKey && nextKey && metricsUrl
    ? { url: new URL(metricsUrl).href, currentKey, nextKey, ...(token ? { token } : {}) }
    : null;

  if (QSTASH_METRICS && (new URL(QSTASH_METRICS.url).pathname !== "/internal/metrics/drain" ||
    (isProduction && new URL(QSTASH_METRICS.url).protocol !== "https:"))) {
    throw new Error("QSTASH_METRICS_URL must point to /internal/metrics/drain on the backend origin");
  }

  const REDIRECT_CACHE_MODE = source.REDIRECT_CACHE_MODE?.trim() ||
    (isProduction && source.VERCEL === "1" ? "runtime" : "legacy");
  if (!["runtime", "redis", "mongo", "legacy"].includes(REDIRECT_CACHE_MODE)) {
    throw new Error("REDIRECT_CACHE_MODE must be runtime, redis, mongo, or legacy");
  }

  const RUNTIME_CACHE_WRITES = source.RUNTIME_CACHE_WRITES?.trim() || "all";
  if (!["all", "positive", "off"].includes(RUNTIME_CACHE_WRITES)) {
    throw new Error("RUNTIME_CACHE_WRITES must be all, positive, or off");
  }

  const METRICS_MODE = source.METRICS_MODE?.trim() || (QSTASH_METRICS ? "stream" : "legacy");
  if (!["stream", "legacy", "paused"].includes(METRICS_MODE)) {
    throw new Error("METRICS_MODE must be stream, legacy, or paused");
  }
  if (METRICS_MODE === "stream" && isProduction && !QSTASH_METRICS) {
    throw new Error("Stream metrics require QSTASH_METRICS_URL and both QStash signing keys");
  }
  const scopedRedisBudgets = TRAFFIC_LIMITS.api.monthlyRedisCommands + TRAFFIC_LIMITS.sysadmin.monthlyRedisCommands;
  if (scopedRedisBudgets && METRICS_MODE === "legacy") {
    throw new Error("Monthly Redis command limits require METRICS_MODE=stream or paused");
  }

  const TEMP_METRICS_ENABLED = !isProduction &&
    !["0", "false"].includes((source.TEMP_METRICS_ENABLED ?? "").trim().toLowerCase());
  const redisCommandLimit = Number(source.UPSTASH_REDIS_CONFIRMED_COMMAND_LIMIT);
  const redisCommandReserve = source.UPSTASH_REDIS_COMMAND_RESERVE === undefined
    ? null : integerSetting("UPSTASH_REDIS_COMMAND_RESERVE", 0);
  const PROVIDER_USAGE: ProviderUsageEnv = {
    upstashEmail: source.UPSTASH_EMAIL?.trim() ?? "",
    upstashApiKey: source.UPSTASH_API_KEY?.trim() ?? "",
    redisDatabaseId: source.UPSTASH_REDIS_DATABASE_ID?.trim() ?? "",
    redisCommandLimit: Number.isSafeInteger(redisCommandLimit) && redisCommandLimit > 0
      ? redisCommandLimit : null,
    redisCommandReserve,
    qstashUserId: source.UPSTASH_QSTASH_USER_ID?.trim() ?? "",
    vercelToken: source.VERCEL_USAGE_TOKEN?.trim() ?? "",
    vercelTeamId: source.VERCEL_USAGE_TEAM_ID?.trim() ?? "",
    vercelFrontendProjectId: source.VERCEL_USAGE_FRONTEND_PROJECT_ID?.trim() ?? "",
    vercelBackendProjectId: source.VERCEL_USAGE_BACKEND_PROJECT_ID?.trim() ?? "",
  };
  if (PROVIDER_USAGE.redisCommandLimit) {
    const reserve = redisCommandReserve ?? Math.ceil(PROVIDER_USAGE.redisCommandLimit / 10);
    if (reserve >= PROVIDER_USAGE.redisCommandLimit ||
        scopedRedisBudgets > PROVIDER_USAGE.redisCommandLimit - reserve) {
      throw new Error("Scoped Redis budgets and reserve must fit within UPSTASH_REDIS_CONFIRMED_COMMAND_LIMIT");
    }
  }

  return {
    ALLOW_PRIVATE_SUFFIXES,
    BLOCKLIST_FAILURE_MODE: isProduction ? "closed" : BLOCKLIST_FAILURE_MODE as "open" | "closed",
    CONFIG_FULL_RUNTIME_VALIDATION,
    UPSTASH_REDIS_REST_URL,
    UPSTASH_REDIS_REST_TOKEN,
    WEB_CREATE_PER_IP: integerSetting("WEB_CREATE_PER_IP", 30, { min: 1 }),
    WEB_CREATE_PER_MINUTE: integerSetting("WEB_CREATE_PER_MINUTE", 300, { min: 1 }),
    TRAFFIC_LIMITS,
    REDIRECT_EMERGENCY_RATE_LIMIT_PER_MIN,
    SYSADMIN_EMERGENCY_RATE_LIMIT_PER_MIN,
    SERVER_STAGE_TIMINGS,
    REDIRECT_CACHE_MODE: REDIRECT_CACHE_MODE as RedirectCacheMode,
    RUNTIME_CACHE_WRITES: RUNTIME_CACHE_WRITES as RedirectCacheWrites,
    METRICS_MODE: METRICS_MODE as MetricsMode,
    QSTASH_METRICS,
    HOT_VISIT_THRESHOLD,
    HOT_WINDOW_SECONDS,
    HOT_CACHE_TTL_SECONDS,
    CLICK_STORAGE_MODE: CLICK_STORAGE_MODE as ClickStorageMode,
    CLICK_EXACT_BELOW_PER_HOUR,
    CLICK_FLUSH_EVERY_N,
    CLICK_FLUSH_INTERVAL_MS,
    CLICK_PENDING_TTL_SECONDS,
    SYSADMIN_RECOVERY_PEPPER,
    TURNSTILE_HOME_ENABLED,
    TURNSTILE_SYSADMIN_ENABLED,
    TURNSTILE_SECRET_KEY,
    TURNSTILE_REDIRECT_ENABLED,
    TURNSTILE_REDIRECT_SECRET_KEY,
    TURNSTILE_HOSTNAMES,
    TURNSTILE_FAILURE_MODE: TURNSTILE_FAILURE_MODE as "open" | "closed",
    INTERNAL_PROXY_SECRET,
    TEMP_METRICS_ENABLED,
    PROVIDER_USAGE,
    PORT,
    NODE_ENV,
    isProduction,
    MONGODB_URI,
    FRONTEND_URL,
    ALLOWED_ORIGINS,
    PUBLIC_URL,
    MIN_CODE_LENGTH,
    MAX_CODE_LENGTH,
    MAX_CODE_ATTEMPTS,
    EXPIRATION_DAYS,
    API_KEY_MONTHLY_LIMIT,
    API_KEY_LENGTH,
    MAX_URL_LENGTH,
    ENCRYPTION_KEY,
  };
};
