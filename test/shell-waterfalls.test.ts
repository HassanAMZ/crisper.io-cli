import { getEventListeners } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

import { saveSession } from "../src/auth/session.js";
import { ConfigStore, MemoryStore } from "../src/auth/store.js";
import { createProgram, type ProgramDeps } from "../src/cli.js";
import { defaultContext } from "../src/commands/context.js";
import { matchSiteIds } from "../src/commands/key-events.js";
import * as mcp from "../src/mcp/client.js";
import { createShellRunner } from "../src/shell.js";

const orgId = "org_0000000001";
const other = "org_0000000002";
const status = ["sites", "status", "--json"];
const site = (i: number) => ({
  websiteId: `id${i}`,
  domain: `shop${i}.example.com`,
  siteType: "shopify",
  dashboardUrl: null,
});

afterEach(() => vi.restoreAllMocks());

async function fixture(defaultOrgId: string | null = orgId) {
  const dir = await mkdtemp(join(tmpdir(), "crisper-shell-"));
  const configs = new ConfigStore(join(dir, "config.json"));
  const secrets = new MemoryStore();
  const config = {
    origin: "https://example.org",
    clientId: "cid",
    scope: "profile",
  };
  let clock = Date.now();
  const profile = await saveSession(
    { configs, secrets, config },
    {
      ...config,
      issuer: config.origin,
      resource: config.origin + "/api/mcp",
      tokenEndpoint: config.origin + "/token",
      revocationEndpoint: config.origin + "/revoke",
      tokens: {
        accessToken: "access",
        refreshToken: "refresh",
        expiresAt: clock + 3600000,
        scope: null,
      },
    },
  );
  Object.assign(profile, { defaultOrgId, defaultSiteId: "id0" });
  await configs.write({ version: 1, profiles: { [config.origin]: profile } });
  const get = vi.spyOn(secrets, "get");
  const close = vi.spyOn(mcp, "closeConnections");
  const calls: string[] = [];
  const targets: string[] = [];
  const secret = vi.fn(async () => "{}");
  const stdin = vi.fn(async () => "{");
  const timed: string[] = [];
  const output: string[] = [];
  const writer = { out: (s: string) => output.push(s), err: () => {} };
  const state = {
    sites: [site(0)],
    fail: 0,
    interrupt: null as AbortController | null,
    aborted: false,
    applied: [] as string[],
  };
  const context: NonNullable<ProgramDeps["context"]> = (mode, signal) => ({
    ...defaultContext(mode, signal),
    config,
    configs,
    secrets,
    writer,
    interactive: true,
    now: () => clock,
    prompter: {
      choose: async () => "id0",
      stdin,
      secret,
      ask: async () => "",
    },
    fetcher: async (url, init) => {
      if (String(url) === profile.revocationEndpoint) return new Response(null);
      if (String(url) === profile.tokenEndpoint) {
        calls.push("refresh");
        return Response.json({
          access_token: "next",
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      const rpc = JSON.parse(String(init?.body));
      const name = rpc.params?.name ?? rpc.method;
      calls.push(name);
      if (mode.timing) timed.push(name);
      if (rpc.id === undefined) return new Response(null, { status: 202 });
      const reply = (result: unknown) =>
        Response.json({ jsonrpc: "2.0", id: rpc.id, result });
      if (name === "initialize")
        return reply({
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fake", version: "1" },
        });
      const args = rpc.params.arguments;
      if (args.websiteId) targets.push(args.websiteId);
      if (name === "get_site_setup") {
        if (state.interrupt) {
          state.interrupt.abort();
          state.interrupt = null;
          state.aborted = Boolean(init?.signal?.aborted);
          init?.signal?.throwIfAborted();
        }
        const failure = state.fail;
        state.fail = 0;
        if (failure === 401) return new Response(null, { status: 401 });
        if (failure === 403)
          return reply({
            isError: true,
            content: [],
            _meta: { "io.crisper/errorCode": "site_unavailable" },
          });
      }
      if (name === "update_key_events_for_sites")
        state.applied = args.websiteIds;
      const data: Record<string, unknown> = {
        get_connection: { organizations: [{ orgId }] },
        list_sites: { sites: args.orgId === other ? [site(1)] : state.sites },
        create_site: site(0),
        update_site_settings: { status: "updated" },
        update_alert_settings: { status: "updated" },
        resend_event: { status: "accepted_or_already_observed" },
        update_key_events: { status: "updated" },
        connect_integration: { status: "connected" },
        update_integration: { status: "updated" },
        cancel_billing: args.confirmation
          ? { status: "cancel_requested" }
          : { status: "confirmation_required", confirmation: "preview" },
        update_key_events_for_sites: { status: "updated" },
      };
      return reply({ content: [], structuredContent: data[name] ?? {} });
    },
  });
  const runner = createShellRunner({ context, writer });
  onTestFinished(async () => {
    await runner.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    ...runner,
    context,
    get,
    calls,
    targets,
    secret,
    stdin,
    closeSpy: close,
    state,
    timed,
    output,
    configs,
    advance: (ms: number) => {
      clock += ms;
    },
    once: (argv: string[]) => createProgram({ context, writer }).run(argv),
    count: (name: string) => calls.filter((v) => v === name).length,
  };
}

it("uses one handshake, one site list and one credential read in ten commands", async () => {
  const h = await fixture();
  for (let i = 0; i < 10; i++) expect(await h.run(status)).toBe(0);
  expect(h.calls).toEqual([
    "initialize",
    "notifications/initialized",
    "list_sites",
    ...Array(10).fill("get_site_setup"),
  ]);
  expect(h.get).toHaveBeenCalledTimes(1);
  expect(h.closeSpy).not.toHaveBeenCalled();
  await h.close();
  expect(h.closeSpy).toHaveBeenCalledTimes(1);
});

it("keeps a bulk health reconnect alive when another worker refreshes", async () => {
  const h = await fixture();
  h.state.sites = Array.from({ length: 6 }, (_, i) => site(i));
  let begin!: () => void;
  let resume!: () => void;
  const reconnecting = new Promise<void>((resolve) => (begin = resolve));
  const refreshed = new Promise<void>((resolve) => (resume = resolve));
  let handshakes = 0;
  let requests = 0;
  const shell = createShellRunner({
    context(mode, signal) {
      const ctx = h.context(mode, signal);
      const send = ctx.fetcher;
      ctx.fetcher = async (url, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        if (auth === "Bearer next") resume();
        if (auth === "Bearer access") {
          const rpc = JSON.parse(String(init?.body));
          if (rpc.method === "initialize" && ++handshakes === 2) {
            begin();
            await refreshed;
          }
          if (rpc.params?.name === "get_site_health") {
            // Drop the connection after another worker has started its call.
            const n = ++requests;
            if (n === 1) {
              await reconnecting;
              return new Response(null, { status: 401 });
            }
            if (n === 2) return new Response(null, { status: 500 });
          }
        }
        return send(url, init);
      };
      return ctx;
    },
  });
  onTestFinished(() => shell.close());
  expect(await shell.run(["sites", "health", "--all", "--json"])).toBe(0);
  expect(JSON.parse(h.output.at(-1)!).data.summary).toEqual({
    total: 6,
    checked: 5,
    failed: 1,
  });
  expect(h.count("refresh")).toBe(1);
  expect(await shell.run(status)).toBe(0);
});

it.each([
  ["settings", "update"],
  ["alerts", "update"],
  ["logs", "resend", "--log", "a", "--integration", "b"],
  ["key-events", "update", "--events", "Purchase"],
  ["integrations", "connect", "--integration", "b"],
  ["integrations", "update", "--integration", "b"],
  ["billing", "cancel"],
])(
  "refreshes a reassigned domain for %s %s and caches it for reads",
  async (...argv) => {
    const h = await fixture();
    const target = ["--site", site(0).domain];
    const read = [...status, ...target];
    expect(await h.run(read)).toBe(0);
    expect(await h.run(read)).toBe(0);
    expect(h.count("list_sites")).toBe(1);
    expect(h.targets).toEqual(["id0", "id0"]);
    h.targets.length = 0;
    h.state.sites = [{ ...site(1), domain: site(0).domain }];
    expect(await h.run([...argv, ...target, "--yes"])).toBe(0);
    expect(h.count("list_sites")).toBe(2);
    // Cancellation previews and confirms against the same refreshed ID.
    expect(h.targets).toEqual(argv[0] === "billing" ? ["id1", "id1"] : ["id1"]);
    expect(await h.run(read)).toBe(0);
    expect(h.count("list_sites")).toBe(2);
    expect(h.targets.at(-1)).toBe("id1");
  },
);

it("uses the current fetcher and signal and detaches abort listeners after each command", async () => {
  const h = await fixture();
  const first = new AbortController();
  expect(await h.run(status, first.signal)).toBe(0);
  expect(getEventListeners(first.signal, "abort")).toHaveLength(0);
  first.abort();
  const second = new AbortController();
  h.state.interrupt = second;
  expect(await h.run([...status, "--timing"], second.signal)).toBe(130);
  expect(h.count("initialize")).toBe(1);
  expect(h.timed).toContain("get_site_setup");
  expect(h.state.aborted).toBe(true);
  expect(await h.run(status)).toBe(0);
});

it.each([
  ["sites", "add", site(0).domain, "--type", "shopify", "--yes"],
  ["orgs", "use", orgId],
  ["sites", "use", "id0"],
])("invalidates selections after %s %s", async (...argv) => {
  const h = await fixture();
  expect(await h.run(status)).toBe(0);
  expect(await h.run([...argv, "--json"])).toBe(0);
  const before = h.count("list_sites");
  // Explicit lookups still have to refresh after a selection change.
  expect(await h.run([...status, "--site", "id0"])).toBe(0);
  expect(h.count("list_sites")).toBe(before + 1);
});

it("refreshes on a miss, explicit list or revoked access and isolates organizations", async () => {
  const h = await fixture();
  expect(await h.run(status)).toBe(0);
  h.state.sites.push(site(1));
  expect(await h.run([...status, "--site", "id1"])).toBe(0);
  expect(await h.run(["sites", "list"])).toBe(0);
  expect(h.count("list_sites")).toBe(3);
  h.state.fail = 403;
  expect(await h.run(status)).toBe(4);
  expect(await h.run(status)).toBe(0);
  expect(h.count("list_sites")).toBe(3);
  expect(await h.run([...status, "--site", "id0"])).toBe(0);
  expect(h.count("list_sites")).toBe(4);
  expect(await h.run([...status, "--org", other, "--site", "id1"])).toBe(0);
  expect(await h.run([...status, "--org", other])).toBe(2);
  expect(JSON.parse(h.output.at(-1)!).error.message).toBe(
    "Your saved website belongs to a different organization.",
  );
});

it("drops the session and transport at logout", async () => {
  const h = await fixture();
  expect(await h.run(status)).toBe(0);
  expect(await h.run(["logout"])).toBe(0);
  expect(h.closeSpy).toHaveBeenCalledTimes(1);
  expect(await h.run(status)).toBe(3);
  expect(h.count("get_site_setup")).toBe(1);
});

it("observes a logout from another process before using a cached token", async () => {
  const h = await fixture();
  expect(await h.run(status)).toBe(0);
  await h.configs.remove();
  expect(await h.run(status)).toBe(3);
  expect(h.count("get_site_setup")).toBe(1);
});

it.each(["expiry", "401"])(
  "refreshes a cached access token on %s",
  async (reason) => {
    const h = await fixture();
    expect(await h.run(status)).toBe(0);
    if (reason === "expiry") h.advance(3550000);
    else h.state.fail = 401;
    expect(await h.run(status)).toBe(0);
    expect(await h.run(status)).toBe(0);
    expect(h.count("refresh")).toBe(1);
    expect(h.count("initialize")).toBe(2);
  },
);

it.each([null, orgId])(
  "uses the picker list once with default org %s",
  async (org) => {
    const h = await fixture(org);
    expect(await h.once(["sites", "use"])).toBe(0);
    expect(h.count("get_connection")).toBe(org ? 0 : 1);
    expect(h.count("list_sites")).toBe(1);
    expect(h.calls).toHaveLength(org ? 3 : 4);
  },
);

it("rejects local input before looking up organizations or sites", async () => {
  const h = await fixture(null);
  for (const argv of [
    ["logs", "list", "--since", "bad date"],
    ["logs", "stats", "--until", "bad date"],
    ["key-events", "update"],
    ["key-events", "update", "--events", ""],
    ["logs", "resend-options", "--log", "a", "--at", "bad"],
    ["logs", "resend", "--log", "a", "--integration", ""],
    ["integrations", "connect", "--platform", "ga4", "--pixel", "123"],
  ])
    expect(await h.once(argv)).toBe(2);
  expect(h.calls).toEqual([]);
});

it.each(["settings", "alerts"])(
  "rejects malformed %s JSON from stdin without any POSTs",
  async (group) => {
    const h = await fixture(null);
    expect(await h.once([group, "update", "--input-stdin"])).toBe(2);
    expect(h.stdin).toHaveBeenCalledOnce();
    expect(h.calls).toEqual([]);
    expect(h.secret).not.toHaveBeenCalled();
  },
);

it("rejects an unknown site before prompting for settings JSON", async () => {
  const h = await fixture();
  expect(await h.run(status)).toBe(0);
  h.state.sites = [];
  expect(await h.run(["settings", "update", "--site", site(0).domain])).toBe(4);
  expect(h.count("list_sites")).toBe(2);
  expect(h.secret).not.toHaveBeenCalled();
  expect(h.count("update_site_settings")).toBe(0);
});

it.each([
  ["--integration", ""],
  ["--integration", "  "],
  ["--pixel", ""],
  ["--pixel", "  "],
])("explains a blank %s value %j before any POSTs", async (flag, value) => {
  const h = await fixture(null);
  expect(await h.once(["integrations", "connect", flag, value, "--json"])).toBe(
    2,
  );
  expect(JSON.parse(h.output.at(-1)!).error).toMatchObject({
    code: "INVALID_ARGUMENT",
    message: `${flag} cannot be blank.`,
  });
  expect(h.calls).toEqual([]);
});

it("resolves 500 mixed sites in order and sends their IDs", async () => {
  const h = await fixture();
  const sites = Array.from({ length: 500 }, (_, i) => site(i));
  h.state.sites = sites;
  const wanted = sites.map((s, i) =>
    i % 2 ? s.websiteId : `HTTPS://WWW.${s.domain}/`,
  );
  const expected = sites.map((s) => s.websiteId);
  expect(
    await h.once([
      "key-events",
      "apply",
      "--sites",
      wanted.join(","),
      "--events",
      "Purchase",
      "--yes",
    ]),
  ).toBe(0);
  expect(h.state.applied).toEqual(expected);
  // Bound work independently of runner speed: no per-selector scans.
  let reads = 0;
  const counted = sites.map((s) => ({
    ...s,
    get domain() {
      reads++;
      return s.domain;
    },
    get websiteId() {
      reads++;
      return s.websiteId;
    },
  }));
  expect(matchSiteIds(counted, wanted)).toEqual(expected);
  expect(reads).toBeLessThanOrEqual(4 * sites.length + wanted.length);
});

it("blocks cached shell token reuse after an external logout mid-command", async () => {
  const h = await fixture();
  expect(await h.run(status)).toBe(0);
  h.secret.mockImplementationOnce(async () => {
    await h.configs.remove();
    return "{}";
  });
  expect(await h.run(["settings", "update", "--yes"])).toBe(3);
  expect(h.secret).toHaveBeenCalledOnce();
  expect(h.count("update_site_settings")).toBe(0);
});

it("refuses to guess a site from a cached single-site list when a second site is added elsewhere", async () => {
  const h = await fixture(orgId);
  const file = await h.configs.read();
  file.profiles["https://example.org"]!.defaultSiteId = null;
  await h.configs.write(file);
  h.state.sites = [site(0)];
  expect(await h.run(status)).toBe(0);
  // Another terminal adds a second site; with no defaultSiteId, shell must refetch and ask to choose.
  h.state.sites = [site(0), site(1)];
  expect(await h.run(status)).toBe(2);
});

it("prefers an exact ID, then the first matching domain", () => {
  const sites = [
    site(0),
    { ...site(1), domain: site(0).domain },
    { ...site(2), websiteId: site(0).domain },
  ];
  expect(
    matchSiteIds(sites, [site(0).domain, "www." + site(0).domain]),
  ).toEqual([site(0).domain, "id0"]);
  expect(() => matchSiteIds(sites, ["missing"])).toThrow(
    "No website missing in this organization.",
  );
});
