// Origin-scoped, short-lived hints. Store only case-sensitive codes and timings.
const storageKey = 'lynky.missing-links.v1';
const maxEntries = 32;
const idleLimitMs = 60_000;
const cooldownMs = 100_000;

async function editEntry(code, change, create = false) {
  const edit = () => {
    const now = Date.now();
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    const entries = saved.filter((item) => item && typeof item.code === 'string'
      && Number.isSafeInteger(item.failures) && item.failures > 0
      && Number.isFinite(item.firstAt) && item.firstAt <= item.lastAt
      && item.lastAt <= now
      && (item.cooldownUntil
        ? Number.isFinite(item.cooldownUntil) && item.cooldownUntil > now && item.cooldownUntil <= item.lastAt + cooldownMs
        : now - item.lastAt < idleLimitMs)
      && Number.isFinite(item.until) && item.until <= now + 10_000);
    const previous = entries.find((item) => item.code === code);
    const next = change(previous, now);
    if (next !== previous || entries.length !== saved.length) {
      const kept = entries.filter((item) => item.code !== code);
      if (next) kept.push(next);
      if (kept.length) localStorage.setItem(storageKey, JSON.stringify(kept.slice(-maxEntries)));
      else localStorage.removeItem(storageKey);
    }
    return next;
  };
  try {
    if (!create && localStorage.getItem(storageKey) === null) return undefined;
    // Serialize read/modify/write across tabs on browsers with Web Locks.
    return navigator.locks ? await navigator.locks.request(storageKey, edit) : edit();
  } catch {
    // Disabled storage or an unreadable record must leave normal resolution available.
    return undefined;
  }
}

export async function beginMissingLinkVisit(code, verificationEnabled = true) {
  if (!verificationEnabled) {
    const entry = await editEntry(code, (previous) => previous);
    return { cached: Boolean(entry && entry.until > Date.now()) };
  }

  const entry = await editEntry(code, (previous, now) =>
    !previous?.cooldownUntil && previous?.until > now ? { ...previous, failures: previous.failures + 1, lastAt: now } : previous);
  const now = Date.now();
  const cached = Boolean(entry && entry.until > now);
  const challenge = Boolean(entry && (entry.failures + (cached ? 0 : 1) >= 3 || now - entry.firstAt >= 30_000));
  return { cached, challenge, cooldownUntil: entry?.cooldownUntil };
}

// Recheck under the cross-tab lock before posting. Another tab may have
// confirmed a miss or started the cooldown while the widget was open.
export async function checkAfterVerification(code, passedChallenge) {
  const entry = await editEntry(code, (previous, now) => {
    if (previous?.cooldownUntil || !passedChallenge || !(previous?.until > now)) return previous;
    return { ...previous, lastAt: now, cooldownUntil: now + cooldownMs };
  });
  return { cached: Boolean(entry && entry.until > Date.now()), cooldownUntil: entry?.cooldownUntil };
}

export async function rememberConfirmedMiss(code, until, passedChallenge, verificationEnabled = true) {
  const entry = await editEntry(code, (previous, now) => {
    if (verificationEnabled && previous?.cooldownUntil) return previous;
    return {
      code,
      firstAt: previous?.firstAt ?? now,
      lastAt: now,
      failures: (previous?.failures ?? 0) + 1,
      until,
      cooldownUntil: passedChallenge ? now + cooldownMs : 0,
    };
  }, true);
  // If storage is unavailable, still enforce the cooldown on the open page.
  return entry?.cooldownUntil || (passedChallenge ? Date.now() + cooldownMs : 0);
}

export const forgetMissingLink = (code) => editEntry(code, () => undefined);
