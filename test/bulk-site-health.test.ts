import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, onTestFinished } from "vitest";

import { saveSession } from "../src/auth/session.js";
import { ConfigStore, MemoryStore } from "../src/auth/store.js";
import { createProgram } from "../src/cli.js";
import { defaultContext } from "../src/commands/context.js";
import { HEALTH_ALL_CONCURRENCY } from "../src/commands/sites.js";

const orgId = "org_0123456789";
const websites = (count: number, from = 0) =>
  Array.from({ length: count }, (_, i) => ({
    websiteId: `w${from + i}`,
    domain: `site${from + i}.example`,
    siteType: "wordpress",
  }));
const healthy = (id: string) => ({
  status: "healthy",
  conversions: {
    today: { purchases: 3, leads: 0 },
    rolling7Days: { purchases: 12, leads: 6 },
  },
  note: id,
});

type Reply =
  | { http: number; retry?: number }
  | { error: string }
  | ReturnType<typeof healthy>;

// Real MCP client, HTTP and session refresh. Only the issuer and keychain are fakes.
async function fixture(
  list: (cursor?: string) => {
    sites: ReturnType<typeof websites>;
    truncated?: boolean;
    nextCursor?: string;
  },
  health: (id: string, auth: string) => Reply | Promise<Reply> = healthy,
  {
    sleep,
  }: { sleep?: (ms: number, signal?: AbortSignal) => Promise<void> } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "crisper-health-"));
  const controller = new AbortController();
  const lists: unknown[] = [];
  const ids: string[] = [];
  const stats = { posts: 0, sessions: 0, active: 0, peak: 0, refreshes: 0 };
  const server = createServer(async (req, res) => {
    stats.posts++;
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    function send(result: unknown) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    }
    if (method === "initialize") {
      stats.sessions++;
      return send({
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fixture", version: "1" },
      });
    }
    if (id === undefined) return res.writeHead(202).end();
    if (params.name === "list_sites") {
      lists.push(params.arguments);
      return send({
        content: [],
        structuredContent: list(params.arguments.cursor),
      });
    }
    if (params.name !== "get_site_health") return res.writeHead(400).end();
    const site = params.arguments.websiteId;
    ids.push(site);
    stats.peak = Math.max(stats.peak, ++stats.active);
    const reply = await health(site, req.headers.authorization ?? "");
    stats.active--;
    if ("http" in reply) {
      if (reply.retry) res.setHeader("retry-after", reply.retry);
      return res.writeHead(reply.http).end();
    }
    if ("error" in reply)
      return send({
        isError: true,
        content: [{ type: "text", text: reply.error }],
      });
    send({ content: [], structuredContent: reply });
  });
  onTestFinished(async () => {
    server.close();
    server.closeAllConnections();
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No HTTP port");
  const origin = `http://127.0.0.1:${address.port}`;
  const config = { origin, clientId: "cid", scope: "profile" };
  const configs = new ConfigStore(join(dir, "config.json"));
  const secrets = new MemoryStore();
  const tokenEndpoint = "https://issuer.example/token";
  await saveSession(
    { config, configs, secrets },
    {
      issuer: "https://issuer.example",
      clientId: "cid",
      resource: `${origin}/api/mcp`,
      tokenEndpoint,
      revocationEndpoint: null,
      tokens: {
        accessToken: "first",
        refreshToken: "refresh",
        expiresAt: Date.now() + 3600000,
        scope: "profile",
      },
    },
  );

  async function run(...args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const writer = {
      out: (s: string) => out.push(s),
      err: (s: string) => err.push(s),
    };
    const program = createProgram({
      writer,
      signal: controller.signal,
      context: (mode, signal) => {
        const base = defaultContext(mode, signal);
        return {
          ...base,
          writer,
          config,
          configs,
          secrets,
          ...(sleep ? { sleep } : {}),
          fetcher: async (url, init) => {
            if (String(url) === tokenEndpoint) {
              stats.refreshes++;
              return Response.json({
                access_token: "second",
                expires_in: 3600,
              });
            }
            return fetch(url, init);
          },
        };
      },
    });
    const exit = await program.run([
      "sites",
      "health",
      "--org",
      orgId,
      ...args,
    ]);
    expect(out).toHaveLength(1);
    return {
      exit,
      err,
      text: out[0]!,
      json: args.includes("--json") ? JSON.parse(out[0]!) : null,
    };
  }
  return {
    stats,
    lists,
    ids,
    run,
    controller,
    all: () => run("--all", "--json"),
  };
}

it("rejects --site with --all before any request", async () => {
  const h = await fixture(() => ({ sites: [] }));
  const { exit, json } = await h.run(
    "--json",
    "--site",
    "site0.example",
    "--all",
  );
  expect(exit).toBe(2);
  expect(json.error).toMatchObject({
    code: "INVALID_ARGUMENT",
    message: "Use either --all or --site, not both.",
  });
  expect(h.stats.posts).toBe(0);
});

it("shares one session, limits concurrency to five and keeps list order", async () => {
  const sites = websites(25);
  const h = await fixture(
    () => ({ sites }),
    async (id) => {
      await delay(id === "w0" ? 40 : 5);
      return healthy(id);
    },
  );
  const { exit, json } = await h.all();
  expect(exit).toBe(0);
  expect(HEALTH_ALL_CONCURRENCY).toBe(5);
  expect(h.stats).toMatchObject({ peak: 5, posts: 28, sessions: 1 });
  expect(h.lists).toEqual([{ orgId }]);
  expect(json.context).toEqual({ origin: expect.any(String), orgId });
  expect(json.data).toEqual({
    orgId,
    truncated: false,
    sites: sites.map((site) => {
      const data = healthy(site.websiteId);
      return {
        ...site,
        status: data.status,
        conversions: data.conversions,
        data,
      };
    }),
    summary: { total: 25, checked: 25, failed: 0 },
  });
});

it("follows nextCursor for 105 sites and stops on a complete page", async () => {
  const h = await fixture((cursor) =>
    cursor
      ? { sites: websites(45, 60), truncated: false, nextCursor: "unused" }
      : { sites: websites(60), truncated: true, nextCursor: "page2" },
  );
  const { exit, json } = await h.all();
  expect(exit).toBe(0);
  expect(h.lists).toEqual([{ orgId }, { orgId, cursor: "page2" }]);
  expect(json.data.truncated).toBe(false);
  expect(json.data.summary.checked).toBe(105);
  expect(json.data.sites[104]).toMatchObject(websites(1, 104)[0]!);
});

it.each([
  ["missing", 1],
  ["empty", 1],
  ["repeated", 2],
  ["unbounded", 50],
] as const)("preserves truncation for a %s cursor", async (kind, pages) => {
  let n = 0;
  const h = await fixture(() => ({
    sites: websites(1, n++),
    truncated: true,
    ...(kind === "missing"
      ? {}
      : {
          nextCursor:
            kind === "empty" ? "" : kind === "repeated" ? "same" : String(n),
        }),
  }));
  const { exit, json } = await h.all();
  expect(exit).toBe(0);
  expect(h.lists).toHaveLength(pages);
  expect(json.data.truncated).toBe(true);
  expect(json.data.summary.checked).toBe(pages);
});

it("handles an empty organization without health requests", async () => {
  const h = await fixture(() => ({ sites: [] }));
  const { exit, json } = await h.all();
  expect(exit).toBe(0);
  expect(json.data).toEqual({
    orgId,
    truncated: false,
    sites: [],
    summary: { total: 0, checked: 0, failed: 0 },
  });
  expect((await h.run("--all")).text).toBe(
    "No websites yet. Add one: crisper sites add <domain> --type <platform>",
  );
  expect(h.ids).toEqual([]);
});

it("keeps healthy rows, reports a failed site and escapes the human table", async () => {
  const sites = websites(5);
  sites[0]!.domain = "unsafe\nrow";
  const h = await fixture(
    () => ({ sites, truncated: true }),
    (id) => (id === "w2" ? { error: "Site unavailable." } : healthy(id)),
  );
  const { exit, json } = await h.all();
  expect(exit).toBe(0);
  expect(json.data.summary).toEqual({ total: 5, checked: 4, failed: 1 });
  expect(json.data.sites[2]).toEqual({
    ...sites[2],
    error: { code: "ACCESS_DENIED", message: expect.any(String) },
  });
  for (const i of [0, 1, 3, 4])
    expect(json.data.sites[i].data).toEqual(healthy(`w${i}`));
  const { text } = await h.run("--all");
  expect(text).toMatch(/DOMAIN +STATUS +TODAY \(P\/L\) +7D \(P\/L\)/);
  expect(text).toContain("unsafe\\x0arow");
  expect(text).toMatch(/healthy +3\/0 +12\/6/);
  expect(text).toContain("error: Not found");
  expect(text).toContain("Cached counts");
  expect(text).toContain("Incomplete list");
  expect(text).toContain("1 of 5 website checks failed.");
});

it("an HTTP failure does not abort other requests on the same transport", async () => {
  const h = await fixture(
    () => ({ sites: websites(8) }),
    async (id) => {
      if (id === "w0") return { http: 500 };
      await delay(20);
      return healthy(id);
    },
  );
  const { exit, json } = await h.all();
  expect(exit).toBe(0);
  expect(json.data.summary).toEqual({ total: 8, checked: 7, failed: 1 });
  expect(json.data.sites[0].error.code).toBe("SERVER_ERROR");
});

it("refreshes once even when another 401 arrives after the retry", async () => {
  let release!: () => void;
  const retried = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = await fixture(
    () => ({ sites: websites(5) }),
    async (id, auth) => {
      if (auth === "Bearer first" && (id === "w0" || id === "w1")) {
        if (id === "w1") await retried;
        return { http: 401 };
      }
      if (auth === "Bearer second") release();
      await delay(10);
      return healthy(id);
    },
  );
  const { exit, json } = await h.all();
  expect(exit).toBe(0);
  expect(json.data.summary.checked).toBe(5);
  expect(h.stats).toMatchObject({ refreshes: 1, sessions: 2 });
  expect(h.ids).toHaveLength(7);
});

it.each([
  [503, 7, "CAPABILITY_UNAVAILABLE"],
  [401, 3, "AUTH_EXPIRED"],
] as const)("stops the batch on HTTP %i", async (http, code, error) => {
  const h = await fixture(
    () => ({ sites: websites(25) }),
    async (id) => {
      if (id === "w0") return { http, retry: 37 };
      await delay(100);
      return healthy(id);
    },
  );
  const { exit, json } = await h.all();
  expect(exit).toBe(code);
  expect(json.error.code).toBe(error);
  if (http !== 401) expect(json.error.retryAfterSeconds).toBe(37);
  expect(new Set(h.ids).size).toBeLessThanOrEqual(5);
});

it("pauses and resumes through a 60-call-per-minute rate limit for 75 sites", async () => {
  let windowCalls = 0;
  const waits: number[] = [];
  const h = await fixture(
    () => {
      windowCalls++;
      return { sites: websites(75) };
    },
    (id) => {
      if (windowCalls >= 60) return { http: 429, retry: 60 };
      windowCalls++;
      return healthy(id);
    },
    {
      sleep: async (ms) => {
        waits.push(ms);
        // Window resets once the server's Retry-After passes.
        windowCalls = 0;
      },
    },
  );
  const { exit, json, err } = await h.all();
  expect(exit).toBe(0);
  expect(waits).toEqual([60_000]);
  expect(err.some((line) => line.includes("Waiting 60s"))).toBe(true);
  expect(json.data.summary).toEqual({ total: 75, checked: 75, failed: 0 });
  expect(json.data.sites).toHaveLength(75);
  expect(json.data.sites[74]).toMatchObject(websites(1, 74)[0]!);
});

it("stops with exit 5 and keeps completed rows when rate limits persist", async () => {
  let done = 0;
  const waits: number[] = [];
  const h = await fixture(
    () => ({ sites: websites(10) }),
    (id) => {
      if (done < 3) {
        done++;
        return healthy(id);
      }
      return { http: 429, retry: 37 };
    },
    {
      sleep: async (ms) => {
        waits.push(ms);
      },
    },
  );
  const { exit, json } = await h.all();
  expect(exit).toBe(5);
  expect(json.error.code).toBe("RATE_LIMITED");
  expect(json.error.retryAfterSeconds).toBe(37);
  expect(waits).toEqual([37_000, 37_000, 37_000]);
  expect(json.data.summary).toEqual({ total: 10, checked: 3, failed: 0 });
  expect(json.data.sites).toHaveLength(3);
});

it("interrupts cleanly during a rate-limit wait on Ctrl-C", async () => {
  const h = await fixture(
    () => ({ sites: websites(10) }),
    () => ({ http: 429, retry: 60 }),
  );
  setTimeout(() => h.controller.abort(), 30);
  const started = performance.now();
  const { exit, json } = await h.all();
  expect(exit).toBe(130);
  expect(json.error.code).toBe("INTERRUPTED");
  expect(performance.now() - started).toBeLessThan(1_000);
});

it("exits non-zero when every check in a non-empty organization fails", async () => {
  const h = await fixture(
    () => ({ sites: websites(5) }),
    () => ({ http: 500 }),
  );
  const { exit, json } = await h.all();
  expect(exit).toBe(1);
  expect(json.error.code).toBe("SERVER_ERROR");
  expect(json.data.summary).toEqual({ total: 5, checked: 0, failed: 5 });
  expect(json.data.sites).toHaveLength(5);
});

it("deduplicates websites repeated across pages and leaks no abort listeners", async () => {
  const h = await fixture((cursor) =>
    cursor
      ? {
          sites: [...websites(2, 0), ...websites(58, 2)],
          truncated: false,
        }
      : { sites: websites(2, 0), truncated: true, nextCursor: "p2" },
  );
  const add = h.controller.signal.addEventListener.bind(h.controller.signal);
  const remove = h.controller.signal.removeEventListener.bind(
    h.controller.signal,
  );
  let activeListeners = 0;
  h.controller.signal.addEventListener = ((
    ...args: Parameters<typeof add>
  ) => {
    activeListeners++;
    return add(...args);
  }) as typeof add;
  h.controller.signal.removeEventListener = ((
    ...args: Parameters<typeof remove>
  ) => {
    activeListeners--;
    return remove(...args);
  }) as typeof remove;
  const { exit, json } = await h.all();
  expect(exit).toBe(0);
  expect(json.data.summary).toEqual({ total: 60, checked: 60, failed: 0 });
  expect(h.ids).toHaveLength(60);
  expect(activeListeners).toBeLessThanOrEqual(2);
});

it("stops starting checks on Ctrl-C", async () => {
  const h = await fixture(
    () => ({ sites: websites(25) }),
    async (id) => {
      if (h.ids.length === 5) h.controller.abort();
      await delay(30);
      return healthy(id);
    },
  );
  const { exit, json } = await h.all();
  expect(exit).toBe(130);
  expect(json.error.code).toBe("INTERRUPTED");
  expect(h.ids).toHaveLength(5);
});

it("keeps single-site health on one page with the original payload and context", async () => {
  const h = await fixture(() => ({
    sites: websites(2),
    truncated: true,
    nextCursor: "more",
  }));
  const { exit, json } = await h.run("--site", "site1.example", "--json");
  expect(exit).toBe(0);
  expect(json.data).toEqual(healthy("w1"));
  expect(json.context).toMatchObject({ orgId, siteId: "w1" });
  expect(h.lists).toEqual([{ orgId }]);
  expect(h.ids).toEqual(["w1"]);
});
