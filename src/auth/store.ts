import { randomBytes, randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { SERVICE_NAME } from "../config.js";
import { CliError, EXIT } from "../errors.js";

/**
 * Secrets live in the OS credential store (macOS Keychain, Windows Credential
 * Manager, Linux Secret Service). Access and refresh tokens are separate
 * entries because Windows caps one entry at 2560 bytes. Everything else
 * (which issuer, which account, the chosen org) is plain JSON in the user's
 * config directory with owner-only permissions. There is no plaintext
 * fallback for secrets: on Linux the entry is pinned to Secret Service, so a
 * box without one fails loudly instead of using the reboot-volatile kernel
 * keyring.
 */
export interface SecretStore {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  /** Removes the entry. Throws when the store is locked or unreachable. */
  delete(name: string): Promise<void>;
}

export const storageUnavailable = (cause: unknown) =>
  new CliError(
    "STORAGE_UNAVAILABLE",
    `Secure credential storage isn't available on this computer${
      cause instanceof Error && cause.message ? `: ${cause.message}` : "."
    }`,
    {
      exit: EXIT.failure,
      next: "On Linux install and unlock a Secret Service provider (gnome-keyring or KWallet). The CLI never writes tokens to a plain file.",
    },
  );

export class KeyringStore implements SecretStore {
  private lib: Promise<typeof import("@napi-rs/keyring")> | null = null;
  private entries = new Map<string, import("@napi-rs/keyring").AsyncEntry>();
  constructor(private readonly service = SERVICE_NAME) {}

  private async entry(name: string) {
    this.lib ??= import("@napi-rs/keyring").catch((e) => {
      this.lib = null;
      throw storageUnavailable(e);
    });
    const { AsyncEntry } = await this.lib;
    const cached = this.entries.get(name);
    if (cached) return cached;
    try {
      const entry = new AsyncEntry(this.service, name, {
        linux: { store: "secret-service" },
      });
      this.entries.set(name, entry);
      return entry;
    } catch (e) {
      throw storageUnavailable(e);
    }
  }

  async get(name: string) {
    const entry = await this.entry(name);
    try {
      return await entry.getPassword();
    } catch (e) {
      throw storageUnavailable(e);
    }
  }
  async set(name: string, value: string) {
    const entry = await this.entry(name);
    try {
      await entry.setPassword(value);
    } catch (e) {
      throw storageUnavailable(e);
    }
  }
  async delete(name: string) {
    const entry = await this.entry(name);
    try {
      // false means it was already absent; a locked store throws.
      await entry.deletePassword();
    } catch (e) {
      throw storageUnavailable(e);
    }
  }
}

export class MemoryStore implements SecretStore {
  private map = new Map<string, string>();
  /** Entry names, for tests. */
  names() {
    return [...this.map.keys()];
  }
  async get(name: string) {
    return this.map.get(name) ?? null;
  }
  async set(name: string, value: string) {
    this.map.set(name, value);
  }
  async delete(name: string) {
    this.map.delete(name);
  }
}

/** Non-secret state. One profile per Crisper origin so dev and prod don't mix. */
export type Profile = {
  origin: string;
  issuer: string;
  clientId: string;
  resource: string;
  /** Discovered at login; refresh and revoke use these, never a guessed path. */
  tokenEndpoint?: string;
  revocationEndpoint?: string | null;
  /** Unix ms when the access token expires; 0 when the issuer gave no lifetime. */
  expiresAt: number;
  scope: string | null;
  /**
   * This config folder's own sign-in: its keychain entries are named with
   * it, so two folders on one computer never read each other's tokens.
   * Absent on profiles saved before 0.0.14 (one shared entry per origin).
   */
  slot?: string;
  /** Clerk user ID, as reported by the server after sign-in. */
  subject: string | null;
  email: string | null;
  defaultOrgId: string | null;
  /** Site chosen with `crisper sites use`; cleared when the organization changes. */
  defaultSiteId?: string | null;
  /** Names to show people; never used to pick a target (the IDs above do). */
  defaultOrgName?: string | null;
  defaultSiteDomain?: string | null;
  signedInAt: string;
};

export type ConfigFile = { version: 1; profiles: Record<string, Profile> };

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CRISPER_CONFIG_DIR) return env.CRISPER_CONFIG_DIR;
  if (process.platform === "win32" && env.APPDATA)
    return join(env.APPDATA, SERVICE_NAME);
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), SERVICE_NAME);
}

// Windows can briefly deny reads or replacement while another handle is open.
// Keep the original error if sharing never clears. An empty config means logout.
async function retrySharingError<T>(operation: () => Promise<T>): Promise<T> {
  for (let retry = 0; ; retry++) {
    try {
      return await operation();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        retry >= 5 ||
        (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")
      )
        throw error;
      await sleep(10 * (retry + 1));
    }
  }
}

export class ConfigStore {
  readonly file: string;
  constructor(file = join(configDir(), "config.json")) {
    this.file = file;
  }

  /** Lock file next to the config, used by the session's credential writes. */
  get lockFile() {
    return `${this.file}.lock`;
  }

  async read(): Promise<ConfigFile> {
    try {
      const data = await retrySharingError(() => readFile(this.file, "utf8"));
      const parsed: Partial<ConfigFile> | null = JSON.parse(data);
      if (
        parsed?.version === 1 &&
        parsed.profiles &&
        typeof parsed.profiles === "object" &&
        !Array.isArray(parsed.profiles)
      )
        return parsed as ConfigFile;
    } catch (error) {
      if (
        !(error instanceof SyntaxError) &&
        (error as NodeJS.ErrnoException).code !== "ENOENT"
      )
        throw error;
    }
    return { version: 1, profiles: {} };
  }

  private directoryReady = false;

  private async ensureDirectory() {
    const dir = dirname(this.file);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700).catch(() => {});
    this.directoryReady = true;
  }

  /** Atomic, owner-only, with a distinct temporary file even within one process. */
  async write(config: ConfigFile) {
    if (!this.directoryReady) await this.ensureDirectory();
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    const data = JSON.stringify(config, null, 2) + "\n";
    const write = () => writeFile(tmp, data, { flag: "wx", mode: 0o600 });
    try {
      try {
        await write();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await this.ensureDirectory();
        await write();
      }
      await retrySharingError(() => rename(tmp, this.file));
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async remove() {
    await rm(this.file, { force: true });
  }
}

/** A new sign-in slot: 128 random bits as 32 lowercase hex characters. */
export const newSlot = () => randomBytes(16).toString("hex");

/**
 * The slot comes back from a plain file: only the shape newSlot makes is
 * trusted, so a copied or edited value never names another entry to read
 * or delete.
 */
export const validSlot = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{32}$/.test(value);

/**
 * The client ID also comes back from the plain file. A Clerk client ID is
 * letters, digits, `_` and `-`; nothing else (a `|` above all) may become
 * part of an entry name.
 */
export const validClientId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

/**
 * Secrets are keyed by the full origin (scheme included), the client they
 * were issued to and the config folder's slot, so an http://localhost
 * profile and an https one, two Crisper apps, or two config folders on one
 * computer never read each other's tokens. With no slot this is the name
 * versions before 0.0.14 used, kept only to clear those entries. A name is
 * built only from a valid client ID and slot (one rule, fail closed): any
 * other value throws instead of naming an entry.
 */
export const secretName = (
  origin: string,
  clientId: string,
  kind: "access" | "refresh",
  slot?: string,
) => {
  if (!validClientId(clientId) || (slot !== undefined && !validSlot(slot)))
    throw new CliError(
      "AUTH_REQUIRED",
      "The saved sign-in's app ID or folder slot is not valid.",
      { exit: EXIT.auth, next: "Run `crisper login`." },
    );
  return slot === undefined
    ? `${new URL(origin).origin}|${clientId}|${kind}`
    : `${new URL(origin).origin}|${clientId}|${slot}|${kind}`;
};
