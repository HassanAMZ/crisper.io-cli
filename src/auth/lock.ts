import { randomUUID } from "node:crypto";
import { watch } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { dirname } from "node:path";

import { CliError, EXIT } from "../errors.js";
import { abortableSleep } from "./device.js";

/**
 * One credential writer at a time across processes. Two commands run in
 * parallel after the access token expires would otherwise both redeem the
 * same refresh token, and the loser would wipe the winner's new session.
 * The lock is a file created exclusively; one older than STALE_MS whose owner
 * is dead (or older than HARD_STALE_MS even if the OS recycled its PID) is
 * reclaimed atomically via rename. Each holder writes its PID and unique ID
 * and removes the lock only if that value still matches.
 */
const STALE_MS = 60_000;
const HARD_STALE_MS = 10 * 60_000;
const WAIT_MS = STALE_MS + 5_000;
/** Permanent permission errors (e.g. read-only config dir) fail promptly instead of waiting 65 s. */
const TRANSIENT_WAIT_MS = 1_500;

const TRANSIENT_FS = new Set(["EPERM", "EACCES", "EBUSY"]);
const activeHolders = new Set<string>();

type LockOptions<T> = {
  signal?: AbortSignal | undefined;
  retry?: () => Promise<{ done: true; value: T } | { done: false }>;
};

function ownerAlive(holder: string) {
  if (!holder.includes(":")) return false;
  const pid = Number(holder.split(":")[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  // A lock with our own PID is only alive if this process currently holds it
  // (protects against PID reuse across restarts or containers).
  if (pid === process.pid) return activeHolders.has(holder);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// A second waiter can pass the age check before the first one renames the
// stale file. Serialize just the takeover and recheck the observed generation.
// The guard is itself recoverable if the process dies mid-takeover.
async function reclaim(
  path: string,
  generation: string,
  id: string,
  forceStale: boolean,
  sleep: typeof abortableSleep,
  now: () => number,
  signal?: AbortSignal,
): Promise<boolean> {
  return withLock(
    `${path}.reap`,
    async () => {
      try {
        const owner = await readFile(path, "utf8");
        const current = await stat(path);
        if (identity(current) !== generation) return true;
        if (!forceStale && ownerAlive(owner)) return false;
        const tombstone = `${path}.${id}.stale`;
        await rename(path, tombstone);
        await rm(tombstone, { force: true });
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return true;
        if (code && TRANSIENT_FS.has(code)) return false;
        throw error;
      }
    },
    sleep,
    now,
    { signal },
  );
}

const identity = (s: { ino: number; mtimeMs: number }) =>
  `${s.ino}.${s.mtimeMs}`;

// A refresh may finish just after a long sleep starts. Wake readers on
// release, retaining the timer for missed events and unsupported filesystems.
async function waitForRelease(path: string, ms: number, signal?: AbortSignal) {
  const wake = new AbortController();
  let watcher: ReturnType<typeof watch>;
  try {
    watcher = watch(path, { persistent: false }, () => wake.abort());
    watcher.on("error", () => watcher.close());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    return abortableSleep(ms, signal);
  }
  try {
    await abortableSleep(
      ms,
      signal ? AbortSignal.any([signal, wake.signal]) : wake.signal,
    );
  } finally {
    watcher.close();
  }
}

/** Only writers need the lock. Readers may finish from an atomic config update. */
export async function withLock<T>(
  lockPath: string,
  work: () => Promise<T>,
  sleepOrOptions: typeof abortableSleep | LockOptions<T> = abortableSleep,
  now: () => number = Date.now,
  options: LockOptions<T> = {},
): Promise<T> {
  const sleep =
    typeof sleepOrOptions === "function" ? sleepOrOptions : abortableSleep;
  const { signal, retry } =
    typeof sleepOrOptions === "function" ? options : sleepOrOptions;
  const start = now();
  const id = randomUUID();
  const holder = `${process.pid}:${id}`;
  let delay = 5;
  let observed: string | undefined;
  let since = start;
  let transientSince: number | null = null;
  let transientError: unknown;
  while (true) {
    signal?.throwIfAborted();
    if (observed && retry) {
      const result = await retry();
      signal?.throwIfAborted();
      if (result.done) return result.value;
    }
    let transient = false;
    let handle;
    try {
      handle = await open(lockPath, "wx", 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
        continue;
      }
      if (code && TRANSIENT_FS.has(code)) {
        transient = true;
        transientError = error;
      } else if (code !== "EEXIST") throw error;
    }
    if (handle) {
      try {
        await handle.writeFile(holder);
      } catch (error) {
        let mine = false;
        try {
          const own = await handle.stat();
          const onDisk = await stat(lockPath);
          mine = own.ino === onDisk.ino && own.dev === onDisk.dev;
        } catch {
          mine = false;
        }
        await handle.close().catch(() => {});
        if (mine) await rm(lockPath, { force: true }).catch(() => {});
        throw error;
      }
      await handle.close();
      break;
    }
    if (!transient) {
      const info = await stat(lockPath).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          if (error.code && TRANSIENT_FS.has(error.code)) {
            transient = true;
            transientError = error;
            return undefined;
          }
          throw error;
        },
      );
      if (info === null) {
        transientSince = null;
        transientError = undefined;
        // A dangling symlink causes open("wx") -> EEXIST and stat -> ENOENT.
        const link = await lstat(lockPath).catch(() => null);
        if (link?.isSymbolicLink()) {
          await rm(lockPath, { force: true }).catch(() => {});
        }
        continue;
      }
      if (info) {
        transientSince = null;
        transientError = undefined;
        const generation = identity(info);
        if (observed !== generation) {
          observed = generation;
          // Bound the age by observation time too, in case the clocks differ.
          since = Math.min(now(), info.mtimeMs);
        }
        const age = now() - since;
        if (
          age > STALE_MS &&
          (await reclaim(
            lockPath,
            generation,
            id,
            age > HARD_STALE_MS,
            sleep,
            now,
            signal,
          ))
        )
          continue;
      }
    }
    if (transient) {
      transientSince ??= now();
      if (now() - transientSince > TRANSIENT_WAIT_MS) throw transientError;
    }
    if (now() - start > WAIT_MS)
      throw new CliError(
        "CONFLICT",
        "Another sign-in operation is still running.",
        {
          exit: EXIT.failure,
          retryable: true,
        },
      );
    const ms = Math.min(100, delay * (0.75 + Math.random() * 0.5));
    if (retry && sleep === abortableSleep && delay >= 40)
      await waitForRelease(lockPath, ms, signal);
    else await sleep(ms, signal);
    delay = Math.min(100, delay * 2);
  }
  activeHolders.add(holder);
  try {
    signal?.throwIfAborted();
    return await work();
  } finally {
    activeHolders.delete(holder);
    const current = await readFile(lockPath, "utf8").catch(() => null);
    if (current === holder) await rm(lockPath, { force: true });
  }
}
