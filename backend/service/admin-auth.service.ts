import crypto from "node:crypto";
import type { Request } from "express";
import mongoose, { type ClientSession } from "mongoose";
import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
  type WebAuthnCredential,
} from "@simplewebauthn/server";
import { SysadminAccount, SysadminChallenge } from "../models/sysadmin-auth.models.js";
import { env } from "../src/config/env.js";
import { decryptSysadmin, encryptSysadmin } from "./encryption.service.js";

export const ADMIN_SESSION_SLIDING_MS = 15 * 60_000;
export const ADMIN_SESSION_ABSOLUTE_MS = 2 * 60 * 60_000;
const SETUP_MS = 15 * 60_000;
const ENROLLMENT_MS = 10 * 60_000;
const CHALLENGE_MS = 2 * 60_000;
const accountId = "sysadmin";
const recoveryAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

export const ADMIN_SESSION_COOKIE = env.isProduction ? "__Host-lynky-admin" : "lynky_admin_dev";
export const ADMIN_BROWSER_COOKIE = env.isProduction ? "__Host-lynky-admin-browser" : "lynky_admin_browser_dev";

export class AdminAuthError extends Error {
  constructor(message: string, readonly statusCode = 401, readonly code = "invalid_credentials") {
    super(message);
    this.name = "AdminAuthError";
  }
}

export const getAdminOrigin = (): string => {
  const origin = env.FRONTEND_URL ?? "http://localhost:5173";
  const parsed = new URL(origin);
  if (parsed.protocol !== "https:" && (env.isProduction || !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))) {
    throw new AdminAuthError("Sysadmin requires a secure frontend origin.", 503);
  }
  return parsed.origin;
};

const rpID = (): string => new URL(getAdminOrigin()).hostname;
export const newAdminToken = (): string => crypto.randomBytes(32).toString("base64url");
const digest = (value: string): string => crypto.createHash("sha256").update(value).digest("hex");
const secretMatches = (expected: string, provided: string): boolean =>
  crypto.timingSafeEqual(Buffer.from(digest(expected), "hex"), Buffer.from(digest(provided), "hex"));

const recoveryVerifier = (code: string): string => {
  if (!env.SYSADMIN_RECOVERY_PEPPER) throw new AdminAuthError("Sysadmin recovery is unavailable.", 503);
  return crypto.createHmac("sha256", env.SYSADMIN_RECOVERY_PEPPER).update(`lynky:sysadmin:recovery:${code}`).digest("hex");
};

export const csrfTokenMatches = (provided: string | undefined, expected: string | undefined): boolean =>
  Boolean(provided && expected && secretMatches(expected, provided));

interface StoredCredential extends Omit<WebAuthnCredential, "publicKey"> { publicKey: string }
interface Enrollment {
  id: string;
  binding: string;
  expiresAt: number;
  kind: "setup" | "recovery";
  pending?: StoredCredential;
}
interface StoredSession {
  digest: string;
  csrfToken: string;
  createdAt: number;
  lastSeenAt: number;
}
interface Account {
  origin: string;
  username: string;
  userId: string;
  setup?: { digest: string; expiresAt: number };
  enrollment?: Enrollment;
  credential?: StoredCredential;
  recovery?: string;
  session?: StoredSession;
}
interface Snapshot { revision: number; state: Account }

const readAccount = async (dbSession?: ClientSession): Promise<Snapshot | null> => {
  const query = SysadminAccount.findById(accountId).lean();
  if (dbSession) query.session(dbSession);
  const row = await query;
  if (!row) return null;
  const state = JSON.parse(decryptSysadmin(row.encrypted, accountId)) as Account;
  if (state.origin !== getAdminOrigin()) throw new AdminAuthError("Sysadmin origin changed. Contact the operator.", 503);
  return { revision: row.revision, state };
};

const saveAccount = async (snapshot: Snapshot, dbSession?: ClientSession): Promise<boolean> => {
  const result = await SysadminAccount.updateOne({ _id: accountId, revision: snapshot.revision }, {
    $inc: { revision: 1 },
    $set: { encrypted: encryptSysadmin(JSON.stringify(snapshot.state), accountId) },
  }, dbSession ? { session: dbSession } : {});
  return result.matchedCount === 1;
};

const requireAccount = async (): Promise<Snapshot> => {
  const account = await readAccount();
  if (!account) throw new AdminAuthError("Sysadmin setup is required.", 503, "admin_not_configured");
  return account;
};

const conflict = (): AdminAuthError => new AdminAuthError("The sign-in state changed. Start again.", 409, "admin_state_changed");
const invalid = (): AdminAuthError => new AdminAuthError("Verification failed. Try again.");

/** Issue setup credentials for this singleton until the first passkey is activated. */
export const provisionSysadmin = async (username: string, origin: string): Promise<string> => {
  if (!/^[a-z.]{1,15}$/.test(username) || origin !== getAdminOrigin()) {
    throw new AdminAuthError("Use a lowercase username and the configured frontend origin.", 400);
  }
  recoveryVerifier("");
  const token = newAdminToken();
  const snapshot = await readAccount();
  const setup = { digest: digest(token), expiresAt: Date.now() + SETUP_MS };
  if (snapshot) {
    if (snapshot.state.credential || snapshot.state.username !== username) {
      throw new AdminAuthError("A Sysadmin account already exists.", 409);
    }
    snapshot.state.setup = setup;
    delete snapshot.state.enrollment;
    if (!await saveAccount(snapshot)) throw conflict();
  } else {
    const state: Account = { username, origin, userId: newAdminToken(), setup };
    await SysadminAccount.create({ _id: accountId, revision: 1, encrypted: encryptSysadmin(JSON.stringify(state), accountId) });
  }
  return token;
};

export const getSetupState = async (browser: unknown) => {
  const snapshot = await readAccount();
  const flow = snapshot?.state.enrollment;
  const ownsFlow = flow && isAdminToken(browser) && flow.expiresAt > Date.now() && secretMatches(flow.binding, digest(browser));
  return { configured: Boolean(snapshot), active: Boolean(snapshot?.state.credential),
    kind: ownsFlow ? flow.kind : null, stage: ownsFlow ? (flow.pending ? "activate" : "register") : null };
};

export const startEnrollment = async (kind: Enrollment["kind"], secret: unknown, browser: string): Promise<void> => {
  const snapshot = await requireAccount();
  const { state } = snapshot;
  const now = Date.now();
  const binding = digest(browser);
  if (kind === "setup") {
    if (state.credential || !state.setup || state.setup.expiresAt <= now ||
        typeof secret !== "string" || !tokenPattern.test(secret) || !secretMatches(state.setup.digest, digest(secret))) throw invalid();
    delete state.setup;
  } else {
    const code = typeof secret === "string" ? secret.trim().toUpperCase() : "";
    if (!state.credential || !state.recovery || !/^[A-HJ-NP-Z2-9]{8}$/.test(code) ||
        !secretMatches(state.recovery, recoveryVerifier(code))) throw invalid();
    if (state.enrollment && state.enrollment.expiresAt > now) throw conflict();
    delete state.session;
  }
  // Reserve the recovery code until activation. An interrupted enrollment
  // can retry after its lease expires. Only one browser can redeem it.
  state.enrollment = { id: newAdminToken(), binding, kind, expiresAt: now + ENROLLMENT_MS };
  if (!await saveAccount(snapshot)) throw conflict();
};

const requireEnrollment = (state: Account, browser: string): Enrollment => {
  const flow = state.enrollment;
  if (!flow || flow.expiresAt <= Date.now() || !secretMatches(flow.binding, digest(browser))) {
    throw new AdminAuthError("Setup or recovery expired. Start again.", 401, "admin_enrollment_expired");
  }
  return flow;
};

type Purpose = "login" | "enroll" | "activate";
interface Ceremony { purpose: Purpose; challenge: string; credentialId?: string; enrollmentId?: string }

const storeChallenge = async (browser: string, ceremony: Ceremony): Promise<string> => {
  const id = newAdminToken();
  await SysadminChallenge.create({ _id: id, binding: digest(browser),
    encrypted: encryptSysadmin(JSON.stringify(ceremony), id), expiresAt: new Date(Date.now() + CHALLENGE_MS) });
  return id;
};

const consumeChallenge = async (browser: string, id: unknown, purpose: Purpose): Promise<Ceremony> => {
  if (typeof id !== "string" || !tokenPattern.test(id)) throw invalid();
  const document = await SysadminChallenge.findOneAndDelete({ _id: id, binding: digest(browser), expiresAt: { $gt: new Date() } }).lean();
  if (!document) throw invalid();
  const ceremony = JSON.parse(decryptSysadmin(document.encrypted, id)) as Ceremony;
  if (ceremony.purpose !== purpose) throw invalid();
  return ceremony;
};

const verifyRegistration = async (response: RegistrationResponseJSON, challenge: string): Promise<StoredCredential> => {
  try {
    const result = await verifyRegistrationResponse({ response, expectedChallenge: challenge,
      expectedOrigin: getAdminOrigin(), expectedRPID: rpID(), requireUserVerification: true });
    const credential = result.registrationInfo?.credential;
    if (result.verified && credential) return { ...credential, publicKey: Buffer.from(credential.publicKey).toString("base64url") };
  } catch { /* Invalid WebAuthn replies share the same response. */ }
  throw invalid();
};

const verifyAssertion = async (response: AuthenticationResponseJSON, ceremony: Ceremony, credential: StoredCredential, userId: string): Promise<number> => {
  if (response?.id !== credential.id || ceremony.credentialId !== credential.id ||
      (response.response?.userHandle && response.response.userHandle !== userId)) throw invalid();
  try {
    const result = await verifyAuthenticationResponse({ response, expectedChallenge: ceremony.challenge,
      expectedOrigin: getAdminOrigin(), expectedRPID: rpID(), requireUserVerification: true,
      credential: { ...credential, publicKey: Uint8Array.from(Buffer.from(credential.publicKey, "base64url")) } });
    if (result.verified) return result.authenticationInfo.newCounter;
  } catch { /* Invalid WebAuthn replies share the same response. */ }
  throw invalid();
};

export const enrollmentOptions = async (browser: string) => {
  const { state } = await requireAccount();
  const flow = requireEnrollment(state, browser);
  const options = await generateRegistrationOptions({ rpName: "Lynky Sysadmin", rpID: rpID(),
    userName: state.username, userID: Uint8Array.from(Buffer.from(state.userId, "base64url")), timeout: CHALLENGE_MS,
    ...(state.credential ? { excludeCredentials: [{ id: state.credential.id }] } : {}),
    attestationType: "none", supportedAlgorithmIDs: [-7, -257],
    authenticatorSelection: { residentKey: "required", userVerification: "required" } });
  return { options, challengeId: await storeChallenge(browser, { purpose: "enroll", challenge: options.challenge, enrollmentId: flow.id }) };
};

export const finishRegistration = async (browser: string, id: unknown, response: RegistrationResponseJSON): Promise<void> => {
  const ceremony = await consumeChallenge(browser, id, "enroll");
  const snapshot = await requireAccount();
  const flow = requireEnrollment(snapshot.state, browser);
  if (flow.id !== ceremony.enrollmentId) throw invalid();
  flow.pending = await verifyRegistration(response, ceremony.challenge);
  requireEnrollment(snapshot.state, browser);
  if (!await saveAccount(snapshot)) throw conflict();
};

const assertionOptions = async (browser: string, purpose: "login" | "activate", credential: StoredCredential, enrollmentId?: string) => {
  const options = await generateAuthenticationOptions({ rpID: rpID(), userVerification: "required", timeout: CHALLENGE_MS,
    // Sign-in is usernameless. Avoid exposing the sole admin's credential ID publicly.
    ...(purpose === "activate" ? { allowCredentials: [{ id: credential.id }] } : {}) });
  return { options, challengeId: await storeChallenge(browser, { purpose, challenge: options.challenge, credentialId: credential.id,
    ...(enrollmentId ? { enrollmentId } : {}) }) };
};

export const activationOptions = async (browser: string) => {
  const { state } = await requireAccount();
  const { id, pending } = requireEnrollment(state, browser);
  if (!pending) throw invalid();
  return assertionOptions(browser, "activate", pending, id);
};

export const activatePasskey = async (browser: string, id: unknown, response: AuthenticationResponseJSON): Promise<string> => {
  const ceremony = await consumeChallenge(browser, id, "activate");
  const snapshot = await requireAccount();
  const { state } = snapshot;
  const flow = requireEnrollment(state, browser);
  const { pending } = flow;
  if (!pending || flow.id !== ceremony.enrollmentId) throw invalid();
  pending.counter = await verifyAssertion(response, ceremony, pending, state.userId);
  requireEnrollment(state, browser);
  let code: string;
  let verifier: string;
  do {
    code = Array.from({ length: 8 }, () => recoveryAlphabet[crypto.randomInt(recoveryAlphabet.length)]).join("");
    verifier = recoveryVerifier(code);
  } while (state.recovery === verifier);
  state.credential = pending;
  state.recovery = verifier;
  delete state.enrollment;
  delete state.session;
  if (!await saveAccount(snapshot)) throw conflict();
  return code;
};

const loginCredential = (state: Account): StoredCredential => {
  if (!state.credential) throw new AdminAuthError("Sysadmin setup is required.", 503, "admin_not_configured");
  if (state.enrollment && state.enrollment.expiresAt > Date.now()) {
    throw new AdminAuthError("Account recovery is in progress.", 409, "admin_recovery_in_progress");
  }
  return state.credential;
};

export const loginOptions = async (browser: string) => {
  const { state } = await requireAccount();
  return assertionOptions(browser, "login", loginCredential(state));
};

const expiry = (session: StoredSession): number =>
  Math.min(session.createdAt + ADMIN_SESSION_ABSOLUTE_MS, session.lastSeenAt + ADMIN_SESSION_SLIDING_MS);

const sessionDetails = (state: Account, session: StoredSession) => ({
  authenticated: true, username: state.username, csrfToken: session.csrfToken,
  loggedInAt: new Date(session.createdAt).toISOString(), lastSeenAt: new Date(session.lastSeenAt).toISOString(),
  expiresAt: new Date(expiry(session)).toISOString(), serverTime: new Date().toISOString(),
});

export const finishLogin = async (browser: string, id: unknown, response: AuthenticationResponseJSON) => {
  const ceremony = await consumeChallenge(browser, id, "login");
  // Recheck the credential counter and recovery state on concurrent sign-ins.
  for (let attempt = 0; attempt < 4; attempt++) {
    const snapshot = await requireAccount();
    const { state } = snapshot;
    const credential = loginCredential(state);
    credential.counter = await verifyAssertion(response, ceremony, credential, state.userId);
    const now = Date.now();
    const token = newAdminToken();
    state.session = { digest: digest(token), csrfToken: newAdminToken(), createdAt: now, lastSeenAt: now };
    if (await saveAccount(snapshot)) return { token, data: sessionDetails(state, state.session) };
  }
  throw conflict();
};

export const isAdminToken = (value: unknown): value is string => typeof value === "string" && tokenPattern.test(value);
export const readAdminSessionCookie = (req: Request): string | null => {
  const value: unknown = req.cookies?.[ADMIN_SESSION_COOKIE];
  return isAdminToken(value) ? value : null;
};

const validSession = (account: Snapshot | null, token: string | null): StoredSession | null => {
  const value = account?.state.session;
  return value && token && expiry(value) > Date.now() && secretMatches(value.digest, digest(token)) ? value : null;
};

export const getAdminSessionFromRequest = async (req: Request) => {
  const token = readAdminSessionCookie(req);
  if (!token) return null;
  const account = await readAccount();
  const session = validSession(account, token);
  return account && session ? sessionDetails(account.state, session) : null;
};

const requireActiveSession = (account: Snapshot | null, req: Request) => {
  const session = validSession(account, readAdminSessionCookie(req));
  if (!account || !session) throw new AdminAuthError("Authentication required.");
  if (!csrfTokenMatches(req.get("x-csrf-token"), session.csrfToken)) {
    throw new AdminAuthError("Invalid request.", 403, "csrf_failed");
  }
  return { account, session };
};

export const endAdminSession = async (req: Request): Promise<void> => {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { account } = requireActiveSession(await readAccount(), req);
    delete account.state.session;
    if (await saveAccount(account)) return;
  }
  throw conflict();
};

export const touchAdminSession = async (req: Request) => {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { account, session } = requireActiveSession(await readAccount(), req);
    session.lastSeenAt = Date.now();
    if (await saveAccount(account)) return sessionDetails(account.state, session);
  }
  throw conflict();
};

export const withAdminMutation = async <T>(req: Request, run: (dbSession: ClientSession) => Promise<T>): Promise<T> =>
  mongoose.connection.transaction(async (dbSession) => {
    const { account, session } = requireActiveSession(await readAccount(dbSession), req);
    session.lastSeenAt = Date.now();
    // Write to the account in the same transaction to serialize changes with
    // login, logout and recovery. A stale session cannot commit a mutation.
    if (!await saveAccount(account, dbSession)) throw conflict();
    return run(dbSession);
  });

export const clearSessionCookieOptions = () => ({ httpOnly: true, secure: env.isProduction, sameSite: "strict" as const, path: "/" });
export const sessionCookieOptions = () => ({ ...clearSessionCookieOptions(), maxAge: ADMIN_SESSION_ABSOLUTE_MS });
