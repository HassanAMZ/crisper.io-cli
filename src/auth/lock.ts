import { randomUUID } from "node:crypto";
import { watch } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";

import { CliError, EXIT } from "../errors.js";
import { abortableSleep } from "./device.js";

const STALE_MS = 60_000;
const WAIT_MS = STALE_MS + 5_000;

type LockOptions<T> = {
  signal?: AbortSignal | undefined;
  retry?: () => Promise<{ done: true; value: T } | { done: false }>;
};

function ownerAlive(holder: string) {
  if (!holder.includes(":")) return false;
  const pid = Number(holder.split(":")[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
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
  signal?: AbortSignal,
): Promise<boolean> {
  return withLock(
    `${path}.reap`,
    async () => {
      try {
        const owner = await readFile(path, "utf8");
        const current = await stat(path);
        if (identity(current) !== generation) return true;
        if (ownerAlive(owner)) return false;
        const tombstone = `${path}.${id}.stale`;
        await rename(path, tombstone);
        await rm(tombstone, { force: true });
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
        throw error;
      }
    },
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
  while (true) {
    signal?.throwIfAborted();
    if (observed && retry) {
      const result = await retry();
      signal?.throwIfAborted();
      if (result.done) return result.value;
    }
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(holder);
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
        continue;
      }
      if (code !== "EEXIST") throw error;
    }
    const info = await stat(lockPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) continue;
    const generation = identity(info);
    if (observed !== generation) {
      observed = generation;
      // Bound the age by observation time too, in case the clocks differ.
      since = Math.min(now(), info.mtimeMs);
    }
    if (
      now() - since > STALE_MS &&
      (await reclaim(lockPath, generation, id, signal))
    )
      continue;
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
  try {
    signal?.throwIfAborted();
    return await work();
  } finally {
    const current = await readFile(lockPath, "utf8").catch(() => null);
    if (current === holder) await rm(lockPath, { force: true });
  }
}
