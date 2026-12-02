const NEGATIVE_TTL_MS = 30_000;
const MAX_ENTRIES = 10_000;

export interface CachedMiss {
  expiresAt: number;
  confirmed: boolean;
}

const negative = new Map<string, CachedMiss>();

export const getCachedMiss = (code: string): CachedMiss | null => {
  const now = Date.now();
  const miss = negative.get(code);

  if (!miss) {
    return null;
  }

  if (miss.expiresAt <= now) {
    negative.delete(code);
    return null;
  }

  return miss;
};

export const isNegativelyCached = (code: string): boolean => getCachedMiss(code) !== null;

export const markNegative = (code: string, ttlMs = NEGATIVE_TTL_MS, confirmed = true): CachedMiss => {
  const now = Date.now();

  if (negative.size >= MAX_ENTRIES && !negative.has(code)) {
    const oldest = negative.keys().next();
    if (!oldest.done) negative.delete(oldest.value);
  }

  const miss = { expiresAt: now + ttlMs, confirmed };
  negative.set(code, miss);
  return miss;
};

export const clearNegative = (code: string): void => {
  negative.delete(code);
};

export const clearNegativeCacheForTests = (): void => {
  negative.clear();
};
