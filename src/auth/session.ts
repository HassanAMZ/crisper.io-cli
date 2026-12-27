import { stat } from "node:fs/promises";

import { type CliConfig } from "../config.js";
import { CliError, EXIT, authRequired } from "../errors.js";
import { type TokenSet } from "./device.js";
import { withLock } from "./lock.js";
import {
  type ConfigFile,
  type ConfigStore,
  type Profile,
  type SecretStore,
  newSlot,
  secretName,
  validClientId,
  validSlot,
} from "./store.js";
import { refreshTokens, revokeTokens } from "./tokens.js";

/** Refresh this long before expiry so a call never starts with a dying token. */
const REFRESH_SKEW_MS = 60_000;

export type Session = {
  profile: Profile;
  /** Current access token: refreshed if needed. Never log or print it. */
  accessToken(options?: {
    forceRefresh?: boolean;
    rejectedToken?: string;
    signal?: AbortSignal | undefined;
  }): Promise<string>;
  /**
   * Revoke remotely (best effort) and clear locally. `hadToken` is false when
   * no token was left to revoke; `revoked` is true only when every token
   * found was confirmed revoked.
   */
  signOut(options?: {
    signal?: AbortSignal | undefined;
  }): Promise<{ revoked: boolean; hadToken: boolean }>;
  updateProfile(patch: Partial<Profile>): Promise<void>;
};

export type SessionDeps = {
  config: CliConfig;
  secrets: SecretStore;
  configs: ConfigStore;
  fetcher?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal | undefined;
};

const withSessionLock = <T>(deps: SessionDeps, work: () => Promise<T>) =>
  withLock(deps.configs.lockFile, work, { signal: deps.signal });

const expired = () =>
  new CliError("AUTH_EXPIRED", "Your sign-in has expired or was revoked.", {
    exit: EXIT.auth,
    next: "Run `crisper login`.",
  });

/** The issuer and endpoints come back from a plain file: trust them only if they are still https. */
function httpsOnly(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

/** Which sign-in to clear: its client and this folder's slot. */
type SessionKey = Pick<Profile, "clientId" | "slot">;

const names = (config: CliConfig, clientId: string, slot: string) => ({
  access: secretName(config.origin, clientId, "access", slot),
  refresh: secretName(config.origin, clientId, "refresh", slot),
});

/**
 * The entries a profile owns. A valid slot names its own entries; no slot is
 * a profile saved before 0.0.14, whose shared entries are cleared; any other
 * value came from an edited file and names nothing, so nothing is deleted.
 */
function entriesOf(config: CliConfig, key: SessionKey): string[] {
  if (!validClientId(key.clientId)) return [];
  if (key.slot === undefined)
    return (["access", "refresh"] as const).map((kind) =>
      secretName(config.origin, key.clientId, kind),
    );
  if (!validSlot(key.slot)) return [];
  const n = names(config, key.clientId, key.slot);
  return [n.access, n.refresh];
}

/** Whether two profiles are the same sign-in; values from the file may be any JSON. */
const sameSignIn = (a: SessionKey, b: SessionKey) =>
  JSON.stringify([a.clientId, a.slot ?? null]) ===
  JSON.stringify([b.clientId, b.slot ?? null]);

const signInAgain = () =>
  new CliError(
    "AUTH_REQUIRED",
    "Your earlier sign-in was removed: each config folder now keeps its own sign-in.",
    { exit: EXIT.auth, next: "Run `crisper login`." },
  );

export async function saveSession(
  deps: SessionDeps,
  args: {
    issuer: string;
    clientId: string;
    resource: string;
    tokenEndpoint: string;
    revocationEndpoint: string | null;
    tokens: TokenSet;
  },
): Promise<Profile> {
  const { config, secrets, configs } = deps;
  const slot = newSlot();
  const n = names(config, args.clientId, slot);
  return withSessionLock(deps, async () => {
    const file = await configs.read();
    const prior = file.profiles[config.origin];
    const profile: Profile = {
      origin: config.origin,
      issuer: args.issuer,
      clientId: args.clientId,
      resource: args.resource,
      tokenEndpoint: args.tokenEndpoint,
      revocationEndpoint: args.revocationEndpoint,
      expiresAt: args.tokens.expiresAt,
      scope: args.tokens.scope,
      slot,
      subject: null,
      email: null,
      // The server gives no account identity yet, so a new sign-in never
      // inherits the previous one's choice (it might be someone else).
      defaultOrgId: null,
      signedInAt: new Date(deps.now?.() ?? Date.now()).toISOString(),
    };
    try {
      await secrets.set(n.access, args.tokens.accessToken);
      if (args.tokens.refreshToken)
        await secrets.set(n.refresh, args.tokens.refreshToken);
      else await secrets.delete(n.refresh);
      file.profiles[config.origin] = profile;
      await configs.write(file);
    } catch (error) {
      // No profile names this slot, so nothing could ever clear it later.
      for (const name of [n.access, n.refresh])
        await secrets.delete(name).catch(() => {});
      throw error;
    }
    // A previous sign-in still here (its sign-out failed, or another
    // process signed in meanwhile) is revoked and leaves no tokens.
    if (prior) {
      await revokeHeld(deps, prior).catch(() => {});
      for (const name of entriesOf(config, prior))
        await secrets.delete(name).catch(() => {});
    }
    return profile;
  });
}

/**
 * Remove one sign-in's secrets and, if this folder still holds that sign-in,
 * its profile. With no key, the folder's current sign-in. A process holding
 * an older sign-in never clears a newer one made in the same folder. Every
 * secret deletion is attempted; if the credential store refused one, that is
 * reported, never hidden behind "signed out", and the profile stays so the
 * next logout retries it.
 * Takes the lock; code already holding it calls clearHeld.
 */
export const clearSession = (deps: SessionDeps, key?: SessionKey) =>
  withSessionLock(deps, () => clearHeld(deps, key));

async function clearHeld(
  deps: SessionDeps,
  key?: SessionKey,
  existing?: ConfigFile,
) {
  const { config, secrets, configs } = deps;
  const file = existing ?? (await configs.read());
  const current = file.profiles[config.origin];
  const target = key ?? current;
  if (!target) return;
  let failure: unknown = null;
  for (const name of entriesOf(config, target)) {
    try {
      await secrets.delete(name);
    } catch (error) {
      failure ??= error;
    }
  }
  // A token the store would not delete keeps its profile, so the next logout
  // finds it and tries again instead of leaving it with nothing pointing at it.
  if (failure) throw failure;
  if (current && sameSignIn(current, target)) {
    delete file.profiles[config.origin];
    await configs.write(file);
  }
}

/**
 * Revoke (best effort) whatever tokens a profile's own entries still hold.
 * The caller holds the lock. Only entriesOf's validated names are read.
 */
async function revokeHeld(deps: SessionDeps, profile: Profile) {
  const endpoint = httpsOnly(profile.revocationEndpoint);
  const [access, refresh] = entriesOf(deps.config, profile);
  if (!endpoint || !access || !refresh) return;
  const [rt, at] = await Promise.all([
    deps.secrets.get(refresh).catch(() => null),
    deps.secrets.get(access).catch(() => null),
  ]);
  await revokeTokens(
    {
      revocationEndpoint: endpoint,
      clientId: profile.clientId,
      signal: deps.signal,
    },
    rt,
    at,
    deps.fetcher,
  );
}

/**
 * A profile saved before 0.0.14 points at one entry every config folder on
 * this computer shared, so it can't say whose sign-in it holds. It is revoked
 * (best effort), removed, and the person is asked to sign in again.
 */
async function retireShared(deps: SessionDeps, profile: Profile) {
  await withSessionLock(deps, async () => {
    await revokeHeld(deps, profile);
    await clearHeld(deps, profile);
  });
}

/** True when a profile exists for this origin, without loading tokens. */
export async function hasSession(deps: SessionDeps) {
  const file = await deps.configs.read();
  return Boolean(file.profiles[deps.config.origin]);
}

/** Load the signed-in session for this origin, or throw AUTH_REQUIRED. */
export async function loadSession(deps: SessionDeps): Promise<Session> {
  const { config, secrets, configs, fetcher = fetch, now = Date.now } = deps;
  const file = await configs.read();
  const profile = file.profiles[config.origin];
  if (!profile) throw authRequired();
  if (!validClientId(profile.clientId)) {
    await clearSession(deps, profile);
    throw authRequired();
  }
  if (config.clientId && profile.clientId !== config.clientId)
    throw new CliError(
      "AUTH_REQUIRED",
      "Your sign-in is for a different Crisper app.",
      { exit: EXIT.auth, next: "Run `crisper login` again." },
    );
  const issuer = httpsOnly(profile.issuer);
  const tokenEndpoint = httpsOnly(profile.tokenEndpoint);
  const revocationEndpoint = httpsOnly(profile.revocationEndpoint);
  if (profile.slot === undefined) {
    await retireShared(deps, profile);
    throw signInAgain();
  }
  if (!validSlot(profile.slot) || !issuer || !tokenEndpoint) {
    await clearSession(deps, profile);
    throw authRequired();
  }
  const key = { clientId: profile.clientId, slot: profile.slot };
  const n = names(config, key.clientId, key.slot);

  let cachedToken: string | null = null;
  let cachedConfigTag: string | null = null;
  let reading: Promise<string | null> | null = null;
  let refreshing: Promise<string> | null = null;
  let signedOut = false;

  const configTag = async (): Promise<string | null> => {
    try {
      const s = await stat(configs.file);
      return `${s.ino}:${s.mtimeMs}:${s.size}`;
    } catch {
      return null;
    }
  };

  // Race a shared promise against a caller's own signal without cancelling
  // the underlying in-flight work (e.g. a rotating token refresh).
  const raceSignal = <T>(
    promise: Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    if (!signal) return promise;
    if (signal.aborted) {
      return Promise.reject(
        new CliError("INTERRUPTED", "Interrupted.", { exit: EXIT.interrupted }),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () =>
        reject(
          new CliError("INTERRUPTED", "Interrupted.", {
            exit: EXIT.interrupted,
          }),
        );
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (v) => {
          signal.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        },
      );
    });
  };

  // Verify the config folder still holds this sign-in before reusing a cached
  // token: a fast stat() avoids both JSON parsing and OS Keychain IPC on the
  // hot path, and re-reads config.json whenever an atomic rename replaces it.
  const verifyCached = async (): Promise<boolean> => {
    const tag = await configTag();
    if (signedOut) throw authRequired();
    if (tag !== null && tag === cachedConfigTag) return true;
    const latest = await configs.read();
    const current = latest.profiles[config.origin];
    if (!current || !sameSignIn(current, key)) {
      cachedToken = null;
      cachedConfigTag = null;
      signedOut = true;
      throw authRequired();
    }
    cachedConfigTag = tag;
    if (current.expiresAt !== profile.expiresAt) {
      Object.assign(profile, current);
      cachedToken = null;
      return false;
    }
    return true;
  };

  // Saved only while this folder still holds this sign-in: a newer one made
  // here meanwhile is never overwritten by an older process. The caller
  // holds the lock, so the check and the write are one step.
  const persistHeld = async (latest: ConfigFile, patch: Partial<Profile>) => {
    const current = latest.profiles[config.origin];
    if (!current || !sameSignIn(current, key)) {
      cachedToken = null;
      cachedConfigTag = null;
      signedOut = true;
      return;
    }
    Object.assign(current, patch);
    await configs.write(latest);
    Object.assign(profile, patch);
    cachedConfigTag = await configTag();
  };

  const readAccess = () =>
    (reading ??= secrets.get(n.access).finally(() => {
      reading = null;
    }));

  // A follower may use an already committed generation without taking the
  // writer lock. A 401 must never be retried with the same rejected token.
  const refresh = (rejected: string | null, signal?: AbortSignal) => {
    const freshToken = async (latest: ConfigFile) => {
      const current = latest.profiles[config.origin];
      if (!current || !sameSignIn(current, key)) throw authRequired();
      // A token with no advertised lifetime is usable until rejected.
      if (
        current.expiresAt - REFRESH_SKEW_MS > now() ||
        (current.expiresAt === 0 && rejected !== null)
      ) {
        const fresh = await secrets.get(n.access);
        if (fresh && fresh !== rejected) {
          Object.assign(profile, current);
          // A follower can read outside the lock while another process logs out.
          if (!(await verifyCached())) return null;
          return fresh;
        }
      }
      return null;
    };

    return withLock<string>(
      configs.lockFile,
      async () => {
        const latest = await configs.read();
        const fresh = await freshToken(latest);
        if (fresh) return fresh;
        const refreshToken = await secrets.get(n.refresh);
        if (!refreshToken) {
          await clearHeld(deps, key, latest);
          throw expired();
        }
        // Stop before sending if already cancelled. Once sent, let a rotating
        // refresh finish and commit under its 15 s timeout so the new refresh
        // token is never lost and the user isn't signed out on the next run.
        if (signal?.aborted)
          throw new CliError("INTERRUPTED", "Interrupted.", {
            exit: EXIT.interrupted,
          });
        let tokens: TokenSet;
        try {
          tokens = await refreshTokens(
            {
              tokenEndpoint,
              clientId: profile.clientId,
              refreshToken,
              resource: profile.resource,
            },
            fetcher,
            now,
          );
        } catch (error) {
          if (error instanceof CliError && error.code === "AUTH_EXPIRED")
            await clearHeld(deps, key, latest);
          throw error;
        }
        // Write the refresh token first so a crash leaves a usable pair.
        if (tokens.refreshToken)
          await secrets.set(n.refresh, tokens.refreshToken);
        await secrets.set(n.access, tokens.accessToken);
        await persistHeld(latest, {
          expiresAt: tokens.expiresAt,
          scope: tokens.scope ?? profile.scope,
        });
        return tokens.accessToken;
      },
      {
        signal,
        async retry() {
          const fresh = await freshToken(await configs.read());
          return fresh ? { done: true, value: fresh } : { done: false };
        },
      },
    );
  };

  const session: Session = {
    profile,
    async accessToken({
      forceRefresh = false,
      rejectedToken,
      signal = deps.signal,
    } = {}) {
      signal?.throwIfAborted();
      if (signedOut) throw authRequired();
      if (refreshing) return raceSignal(refreshing, signal);
      const stale =
        profile.expiresAt !== 0 && profile.expiresAt - REFRESH_SKEW_MS <= now();
      if (!forceRefresh && !stale) {
        if (cachedToken && (await verifyCached())) {
          signal?.throwIfAborted();
          if (cachedToken) return cachedToken;
        }
        const readExpiresAt = profile.expiresAt;
        const stored = await readAccess();
        // Never pair a delayed Keychain result with a later logout or refresh.
        const current = stored && (await verifyCached());
        signal?.throwIfAborted();
        if (signedOut) throw authRequired();
        if (refreshing) return raceSignal(refreshing, signal);
        if (cachedToken) return cachedToken;
        if (stored && current && profile.expiresAt === readExpiresAt) {
          cachedToken = stored;
          return stored;
        }
      }
      // Another worker may already have replaced the token behind this 401.
      const rejected = forceRefresh
        ? (rejectedToken ?? cachedToken ?? readAccess())
        : null;
      cachedToken = null;
      cachedConfigTag = null;
      const inFlight = Promise.resolve(rejected)
        .then((token) => refresh(token, signal))
        .then((token) => {
          if (signedOut) throw authRequired();
          cachedToken = token;
          return token;
        })
        .finally(() => {
          if (refreshing === inFlight) refreshing = null;
        });
      refreshing = inFlight;
      // Avoid unhandled rejection if the caller aborts while the refresh finishes saving.
      inFlight.catch(() => {});
      return raceSignal(inFlight, signal);
    },
    async signOut({ signal = deps.signal } = {}) {
      cachedToken = null;
      return withLock(
        configs.lockFile,
        async () => {
          const [refreshToken, access] = await Promise.all([
            secrets.get(n.refresh),
            secrets.get(n.access),
          ]);
          const hadToken = Boolean(access || refreshToken);
          const confirmed =
            hadToken &&
            revocationEndpoint !== null &&
            (await revokeTokens(
              { revocationEndpoint, clientId: profile.clientId, signal },
              refreshToken,
              access,
              fetcher,
            ));
          const latest = await configs.read();
          const current = latest.profiles[config.origin];
          signedOut = true;
          cachedToken = null;
          await clearHeld(deps, key, latest);
          // This folder was signed in again meanwhile: that newer sign-in
          // stays, so "signed out" would be untrue.
          if (current && !sameSignIn(current, key))
            throw new CliError(
              "CONFLICT",
              "This folder was signed in again while signing out, and that newer sign-in is still active.",
              { exit: EXIT.failure, next: "Run `crisper logout` again." },
            );
          return { revoked: confirmed, hadToken };
        },
        { signal },
      );
    },
    async updateProfile(patch) {
      await withSessionLock(deps, async () =>
        persistHeld(await configs.read(), patch),
      );
    },
  };
  return session;
}
