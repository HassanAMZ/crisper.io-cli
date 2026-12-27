import { mkdtemp, rm } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { abortableSleep } from "../src/auth/device.js";
import { saveSession } from "../src/auth/session.js";
import { ConfigStore, MemoryStore } from "../src/auth/store.js";
import { createProgram } from "../src/cli.js";
import { type CommandContext } from "../src/commands/context.js";

/**
 * `events verify --wait` timing, against a real HTTP server on this computer.
 * `poll` answers the nth check_event; `polls` holds when each one arrived,
 * in ms since the command started, on the clock the command sees.
 */
type Reply =
  | { found: boolean }
  | { status: number; retryAfter?: number }
  | { code: string; retryAfter?: number };

const MINUTE = 60_000;
const LIMITED = (retryAfter?: number): Reply => ({
  status: 429,
  ...(retryAfter === undefined ? {} : { retryAfter }),
});

let server: Server;
let origin: string;
let dir: string;
let now: () => number;
let started: number;
let poll: (n: number) => Reply;
let polls: number[];
let sleeps: number[];
let out: string[];
let err: string[];

beforeEach(async () => {
  polls = [];
  sleeps = [];
  out = [];
  err = [];
  dir = await mkdtemp(join(tmpdir(), "crisperio-verify-"));
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const send = (
        status: number,
        value?: unknown,
        headers: Record<string, string> = {},
      ) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(value === undefined ? undefined : JSON.stringify(value));
      };
      if (req.method !== "POST") return send(405);
      const rpc = JSON.parse(body) as {
        id?: number;
        method: string;
        params?: { name?: string };
      };
      const result = (value: unknown) =>
        send(200, { jsonrpc: "2.0", id: rpc.id, result: value });
      const tool = (data: unknown) =>
        result({
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
        });
      if (rpc.method === "initialize")
        return result({
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "loopback", version: "0" },
        });
      if (rpc.id === undefined) return send(202);
      const orgId = "org_0000000001";
      if (rpc.params?.name === "get_connection")
        return tool({
          connected: true,
          organizations: [
            { orgId, name: "Clinic", role: "org:admin", siteCount: 1 },
          ],
          instructions: "",
        });
      if (rpc.params?.name === "list_sites")
        return tool({
          orgId,
          sites: [
            {
              websiteId: "w1",
              domain: "clinic.com",
              siteType: "wordpress",
              dashboardUrl: "https://crisper.io/dashboard/clinic-com",
            },
          ],
          truncated: false,
        });
      polls.push(now() - started);
      const reply = poll(polls.length);
      if ("status" in reply)
        return send(
          reply.status,
          undefined,
          reply.retryAfter === undefined
            ? {}
            : { "retry-after": String(reply.retryAfter) },
        );
      if ("code" in reply)
        return result({
          isError: true,
          content: [{ type: "text", text: "Rate limit reached." }],
          _meta: {
            "io.crisper/errorCode": reply.code,
            ...(reply.retryAfter === undefined
              ? {}
              : { "io.crisper/retryAfterSeconds": reply.retryAfter }),
          },
        });
      const at = new Date(now()).toISOString();
      return tool({
        websiteId: "w1",
        orgId,
        event: "GenerateLead",
        since: at,
        checkedAt: at,
        found: reply.found,
        count: reply.found ? 1 : 0,
        partial: false,
        latest: reply.found
          ? { time: at, client: "c", receivedStatus: "200", path: "/" }
          : null,
        note: "",
      });
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await rm(dir, { recursive: true, force: true });
});

type Clock = {
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
};

async function verify(
  wait: number,
  clock: Clock,
  controller = new AbortController(),
) {
  now = clock.now;
  const secrets = new MemoryStore();
  const configs = new ConfigStore(join(dir, "config.json"));
  const config = { origin, clientId: "cid", scope: "profile" };
  await saveSession(
    { config, secrets, configs },
    {
      issuer: "https://clerk.example",
      clientId: "cid",
      resource: `${origin}/api/mcp`,
      tokenEndpoint: "https://clerk.example/oauth/token",
      revocationEndpoint: "https://clerk.example/oauth/token/revoke",
      tokens: {
        accessToken: "at",
        refreshToken: "rt",
        expiresAt: Date.now() + 24 * 60 * MINUTE,
        scope: "profile",
      },
    },
  );
  const writer = {
    out: (s: string) => void out.push(s),
    err: (s: string) => void err.push(s),
  };
  const context: (
    mode: CommandContext["mode"],
    signal: AbortSignal,
  ) => CommandContext = (mode, signal) => ({
    config,
    mode,
    writer,
    secrets,
    configs,
    fetcher: fetch,
    interactive: false,
    openBrowser: async () => {},
    signal,
    now: clock.now,
    prompter: {
      ask: async () => "",
      secret: async () => "",
      stdin: async () => "",
      choose: async () => null,
    },
    sleep: (ms) => {
      sleeps.push(ms);
      return clock.sleep(ms, signal);
    },
    resolved: {},
  });
  const argv = [
    "--json",
    "events",
    "verify",
    "--site",
    "clinic.com",
    "--type",
    "lead",
    "--wait",
    String(wait),
  ];
  started = clock.now();
  const { run } = createProgram({
    context,
    writer,
    argv,
    signal: controller.signal,
  });
  return run(argv);
}

/** A clock that only moves when slept on (or advanced); each wake is `late` ms late. */
function fakeClock(late = 0) {
  let time = Date.now();
  return {
    now: () => time,
    advance: (ms: number) => void (time += ms),
    sleep: async (ms: number) => void (time += ms + late),
  };
}

const realClock: Clock = {
  now: Date.now,
  sleep: (ms, signal) => abortableSleep(ms, signal),
};

/** Real timers and their real lateness, skipping all but the last 25 ms of a sleep. */
function shortRealClock(): Clock {
  let skipped = 0;
  return {
    now: () => Date.now() + skipped,
    sleep: (ms, signal) => {
      const rest = Math.min(ms, 25);
      skipped += ms - rest;
      return abortableSleep(rest, signal);
    },
  };
}

const errorCode = () => JSON.parse(out[0]!).error.code as string;

describe("events verify --wait: the poll due at the deadline", () => {
  it("runs on real timers, which wake a little late", async () => {
    // Before the fix nearly every one of these exited 6 after one poll.
    for (let trial = 0; trial < 10; trial++) {
      polls = [];
      poll = (n) => ({ found: n === 2 });
      expect(await verify(1, shortRealClock())).toBe(0);
      expect(polls).toHaveLength(2);
    }
  });

  it("runs when the timer wakes 5 ms late", async () => {
    poll = (n) => ({ found: n === 2 });
    expect(await verify(1, fakeClock(5))).toBe(0);
    expect(polls).toEqual([0, MINUTE + 5]);
  });

  it("stops when the wake is 2 s late, as after a closed laptop", async () => {
    poll = (n) => ({ found: n === 2 });
    expect(await verify(1, fakeClock(2_000))).toBe(6);
    expect(polls).toEqual([0]);
    expect(errorCode()).toBe("NOT_OBSERVED");
  });

  it("is the last one: late wakes never add a poll", async () => {
    poll = () => ({ found: false });
    expect(await verify(3, fakeClock(5))).toBe(6);
    expect(polls).toEqual([0, 1, 2, 3].map((m) => m * MINUTE + (m ? 5 : 0)));
  });

  it("isn't added by a request that overruns the deadline", async () => {
    const clock = fakeClock();
    poll = () => {
      clock.advance(MINUTE + 500); // inside the timer allowance, still too late
      return { found: false };
    };
    expect(await verify(1, clock)).toBe(6);
    expect(polls).toEqual([0]);
    expect(sleeps).toEqual([]);
  });
});

describe("events verify --wait: a short Retry-After", () => {
  it.each([
    ["HTTP 429", { status: 429, retryAfter: 2 }, 2_000],
    ["HTTP 503", { status: 503, retryAfter: 5 }, 5_000],
    ["HTTP 503 (paused)", { status: 503, retryAfter: 20 }, 20_000],
    ["a rate_limited tool error", { code: "rate_limited", retryAfter: 7 }, 7_000],
  ] satisfies [string, Reply, number][])(
    "%s is waited out, not rounded up to a minute",
    async (_name, reply, at) => {
      poll = (n) => (n === 1 ? reply : { found: true });
      expect(await verify(2, fakeClock())).toBe(0);
      expect(polls).toEqual([0, at]);
      expect(err.filter((l) => l.includes("Trying again shortly"))).toHaveLength(
        1,
      );
    },
  );

  it.each([429, 503])(
    "HTTP %i recovers in about a second on real timers",
    async (status) => {
      poll = (n) => (n === 1 ? { status, retryAfter: 1 } : { found: true });
      expect(await verify(1, realClock)).toBe(0);
      expect(polls).toHaveLength(2);
      const gap = polls[1]! - polls[0]!;
      expect(gap).toBeGreaterThanOrEqual(990);
      expect(gap).toBeLessThan(4_000);
    },
  );

  it("keeps the once-a-minute schedule after the early retry", async () => {
    poll = (n) => (n === 1 ? LIMITED(2) : { found: false });
    expect(await verify(2, fakeClock())).toBe(6);
    expect(polls).toEqual([0, 2_000, MINUTE, 2 * MINUTE]);
  });

  it("repeated: at most one early retry a minute, never a tight loop", async () => {
    poll = () => LIMITED(2);
    expect(await verify(3, fakeClock())).toBe(5);
    expect(polls).toEqual([
      0,
      2_000,
      MINUTE,
      MINUTE + 2_000,
      2 * MINUTE,
      2 * MINUTE + 2_000,
      3 * MINUTE,
    ]);
    expect(errorCode()).toBe("RATE_LIMITED");
  });

  it("that reaches past the next poll replaces it instead of adding one", async () => {
    const clock = fakeClock();
    poll = (n) => {
      if (n === 1) clock.advance(58_000);
      return n === 1 ? LIMITED(5) : { found: false };
    };
    expect(await verify(2, clock)).toBe(6);
    expect(polls).toEqual([0, 63_000, 2 * MINUTE]);
  });

  it.each([undefined, 60])(
    "Retry-After %s still waits for the next minute",
    async (retryAfter) => {
      poll = (n) => (n === 1 ? LIMITED(retryAfter) : { found: true });
      expect(await verify(2, fakeClock())).toBe(0);
      expect(polls).toEqual([0, MINUTE]);
    },
  );

  it.each([2, 90])(
    "of %i s past the deadline ends at once with the server's error",
    async (retryAfter) => {
      const clock = fakeClock();
      poll = () => {
        clock.advance(59_000);
        return LIMITED(retryAfter);
      };
      expect(await verify(1, clock)).toBe(5);
      expect(polls).toEqual([0]);
      expect(sleeps).toEqual([]);
      expect(errorCode()).toBe("RATE_LIMITED");
    },
  );

  it("Ctrl-C during the short wait exits 130 at once", async () => {
    const controller = new AbortController();
    let pressedAt = 0;
    poll = () => LIMITED(30);
    const code = await verify(
      1,
      {
        now: Date.now,
        sleep: (ms, signal) => {
          setTimeout(() => {
            pressedAt = Date.now();
            controller.abort();
          }, 20);
          return abortableSleep(ms, signal);
        },
      },
      controller,
    );
    expect(code).toBe(130);
    expect(Date.now() - pressedAt).toBeLessThan(2_000);
    expect(polls).toHaveLength(1);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeLessThanOrEqual(30_000);
  });
});
