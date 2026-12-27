import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

import { abortableSleep, requestDeviceCode } from "../src/auth/device.js";
import { withLock } from "../src/auth/lock.js";
import { discoverAuth } from "../src/auth/metadata.js";
import { loadSession, saveSession } from "../src/auth/session.js";
import { ConfigStore, MemoryStore } from "../src/auth/store.js";
import { isConnectFailure } from "../src/net.js";
import { stored } from "./stored.js";

const origin = "https://crisper.io";
const issuer = "https://clerk.example";
const config = { origin, clientId: "cid", scope: "profile" };
const dirs: string[] = [];

async function folder() {
  const dir = await mkdtemp(join(tmpdir(), "crisperio-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function fixture(fetcher: typeof fetch, expiresAt = 1) {
  const configs = new ConfigStore(join(await folder(), "config.json"));
  const secrets = new MemoryStore();
  const deps = { config, configs, secrets, fetcher };
  await saveSession(deps, {
    issuer,
    clientId: config.clientId,
    resource: origin + "/api/mcp",
    tokenEndpoint: issuer + "/token",
    revocationEndpoint: issuer + "/revoke",
    tokens: { accessToken: "at1", refreshToken: "rt1", expiresAt, scope: null },
  });
  return deps;
}

const rotated = () =>
  Response.json({
    access_token: "at2",
    refresh_token: "rt2",
    expires_in: 3600,
  });

describe("session access", () => {
  it("shares one cold read, caches fresh tokens and honors a forced refresh", async () => {
    const fetcher = vi.fn(async () => rotated());
    const deps = await fixture(fetcher, Date.now() + 3600_000);
    const get = vi.spyOn(deps.secrets, "get");
    const session = await loadSession(deps);
    await Promise.all([session.accessToken(), session.accessToken()]);
    for (let i = 0; i < 100; i++)
      expect(await session.accessToken()).toBe("at1");
    expect(get).toHaveBeenCalledTimes(1);
    expect(await session.accessToken({ forceRefresh: true })).toBe("at2");
    expect(fetcher).toHaveBeenCalledTimes(1);
    get.mockClear();
    expect(await session.accessToken()).toBe("at2");
    expect(get).not.toHaveBeenCalled();
  });

  it("a forced refresh adopts another writer's token instead of rejecting it", async () => {
    const fetcher = vi.fn(async () => rotated());
    const deps = await fixture(fetcher, Date.now() + 3600_000);
    const first = await loadSession(deps);
    const second = await loadSession(deps);
    expect(await first.accessToken()).toBe("at1");
    expect(await second.accessToken({ forceRefresh: true })).toBe("at2");
    expect(await first.accessToken({ forceRefresh: true })).toBe("at2");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("skips the stale access entry and caches the rotated token", async () => {
    const deps = await fixture(async () => rotated());
    const get = vi.spyOn(deps.secrets, "get");
    const session = await loadSession(deps);
    expect(await session.accessToken()).toBe("at2");
    expect(await session.accessToken()).toBe("at2");
    expect(get.mock.calls).toEqual([[expect.stringMatching(/\|refresh$/)]]);
  });

  it("ten sessions share one 120 ms refresh without serial polling waves", async () => {
    const fetcher = vi.fn(async () => {
      await sleep(120);
      return rotated();
    });
    const deps = await fixture(fetcher);
    const sessions = await Promise.all(
      Array.from({ length: 10 }, () => loadSession(deps)),
    );
    const get = vi.spyOn(deps.secrets, "get");
    const start = performance.now();
    const values = await Promise.all(sessions.map((s) => s.accessToken()));
    expect(performance.now() - start).toBeLessThan(250);
    expect(values).toEqual(Array(10).fill("at2"));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(10);
  });

  it("can read a committed token while the writer still owns the lock", async () => {
    const deps = await fixture(async () => rotated());
    const follower = await loadSession(deps);
    await (await loadSession(deps)).accessToken();
    await withLock(deps.configs.lockFile, async () => {
      expect(
        await follower.accessToken({ signal: AbortSignal.timeout(500) }),
      ).toBe("at2");
    });
  });
});

it("isolates concurrent config writes and recreates a removed directory", async () => {
  const dir = join(await folder(), "nested");
  const configs = new ConfigStore(join(dir, "config.json"));
  const file = await configs.read();
  await Promise.all(Array.from({ length: 10 }, () => configs.write(file)));
  expect(await readdir(dir)).toEqual(["config.json"]);
  await rm(dir, { recursive: true });
  await configs.write(file);
  expect(JSON.parse(await readFile(configs.file, "utf8"))).toEqual(file);
});

describe("credential writer lock", () => {
  it("competing stale-lock waiters never overlap or remove a successor", async () => {
    const dir = await folder();
    const lock = join(dir, "config.lock");
    await writeFile(lock, "crashed");
    await utimes(lock, 1, 1);
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 10 }, () =>
        withLock(lock, async () => {
          peak = Math.max(++active, peak);
          const holder = await readFile(lock, "utf8");
          await sleep(5);
          expect(await readFile(lock, "utf8")).toBe(holder);
          active--;
        }),
      ),
    );
    expect(peak).toBe(1);
    expect(await readdir(dir)).toEqual([]);
  });

  it("recovers even if a previous waiter crashed during takeover", async () => {
    const dir = await folder();
    const lock = join(dir, "config.lock");
    for (const path of [lock, lock + ".reap"]) {
      await writeFile(path, "crashed");
      await utimes(path, 1, 1);
    }
    expect(await withLock(lock, async () => "ok")).toBe("ok");
    expect(await readdir(dir)).toEqual([]);
  });

  it("does not steal a slow writer's lock even after the wait budget", async () => {
    const lock = join(await folder(), "config.lock");
    await withLock(lock, async () => {
      const holder = await readFile(lock, "utf8");
      let now = Date.now();
      await expect(
        withLock(
          lock,
          async () => "stolen",
          async () => {
            now += 70_000;
          },
          () => now,
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await readFile(lock, "utf8")).toBe(holder);
    });
  });

  it("interrupts a pending sleep without entering or releasing the lock", async () => {
    const lock = join(await folder(), "config.lock");
    await writeFile(lock, "busy");
    const controller = new AbortController();
    const work = vi.fn(async () => {});
    let start = 0;
    const waiting = withLock(
      lock,
      work,
      async (_, signal) => {
        setImmediate(() => {
          start = performance.now();
          controller.abort();
        });
        await abortableSleep(1000, signal);
      },
      Date.now,
      { signal: controller.signal },
    );
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(performance.now() - start).toBeLessThan(50);
    expect(work).not.toHaveBeenCalled();
    expect(await readFile(lock, "utf8")).toBe("busy");
  });
});

function dropped(status: number, error: Error) {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.error(error);
      },
    }),
    { status },
  );
}

describe("OAuth response streams", () => {
  it.each([
    new TypeError("terminated"),
    new DOMException("timeout", "TimeoutError"),
    new DOMException("aborted", "AbortError"),
  ])("keeps credentials when a 401 body fails with %s", async (error) => {
    const deps = await fixture(async () => dropped(401, error));
    const session = await loadSession(deps);
    await expect(session.accessToken()).rejects.toMatchObject({
      code: "NETWORK_ERROR",
    });
    expect(await stored(deps.secrets, "access")).toBe("at1");
    expect(await stored(deps.secrets, "refresh")).toBe("rt1");
    await expect(loadSession(deps)).resolves.toBeDefined();
  });

  it("propagates cancellation through refresh and keeps the session", async () => {
    const controller = new AbortController();
    const deps = await fixture(async (_, init) => {
      controller.abort();
      return dropped(400, init?.signal?.reason);
    });
    const session = await loadSession({ ...deps, signal: controller.signal });
    await expect(session.accessToken()).rejects.toMatchObject({
      code: "INTERRUPTED",
    });
    expect(await stored(deps.secrets, "refresh")).toBe("rt1");
  });

  it("reports dropped discovery and device responses as network errors", async () => {
    const fetcher = async () => dropped(200, new TypeError("terminated"));
    await expect(discoverAuth(origin, fetcher)).rejects.toMatchObject({
      code: "NETWORK_ERROR",
    });
    await expect(
      requestDeviceCode(
        { ...config, resource: origin, endpoint: issuer },
        { fetcher },
      ),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });

  it("cancels an unused discovery error body", async () => {
    const cancel = vi.fn();
    await expect(
      discoverAuth(
        origin,
        async () =>
          new Response(new ReadableStream({ cancel }), { status: 503 }),
      ),
    ).rejects.toMatchObject({ code: "METADATA_INVALID" });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("interrupts both revocations and still clears local credentials", async () => {
    const controller = new AbortController();
    const signals: AbortSignal[] = [];
    const deps = await fixture(async (_, init) => {
      const signal = init!.signal!;
      signals.push(signal);
      if (signals.length === 2) controller.abort();
      await abortableSleep(1_000, signal);
      signal.throwIfAborted();
      return new Response();
    });
    const session = await loadSession(deps);
    expect(await session.signOut({ signal: controller.signal })).toEqual({
      hadToken: true,
      revoked: false,
    });
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(deps.secrets.names()).toEqual([]);
  });

  it("overlaps slow revocations, cancels both bodies and forgets the cached token", async () => {
    const cancel = vi.fn();
    let active = 0;
    let peak = 0;
    const deps = await fixture(async () => {
      peak = Math.max(++active, peak);
      await sleep(150);
      active--;
      return new Response(new ReadableStream({ cancel }));
    }, 0);
    const session = await loadSession(deps);
    expect(await session.accessToken()).toBe("at1");
    const start = performance.now();
    expect(await session.signOut()).toEqual({ hadToken: true, revoked: true });
    expect(performance.now() - start).toBeLessThan(275);
    expect(peak).toBe(2);
    expect(cancel).toHaveBeenCalledTimes(2);
    await expect(session.accessToken()).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
  });
});

it("retries only when every address failed before connecting", () => {
  const aggregate = (...errors: unknown[]) =>
    new TypeError("fetch failed", { cause: new AggregateError(errors) });
  expect(
    isConnectFailure(
      aggregate(
        { code: "ETIMEDOUT", syscall: "connect" },
        { code: "ENETDOWN" },
        { code: "EHOSTDOWN" },
      ),
    ),
  ).toBe(true);
  expect(
    isConnectFailure(
      aggregate({ code: "ECONNREFUSED" }, { code: "ECONNRESET" }),
    ),
  ).toBe(false);
  expect(
    isConnectFailure(aggregate({ code: "ETIMEDOUT", syscall: "read" })),
  ).toBe(false);
  expect(isConnectFailure(aggregate())).toBe(false);
});
