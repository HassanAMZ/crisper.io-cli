import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";

import { saveSession } from "../src/auth/session.js";
import { ConfigStore, MemoryStore, type Profile } from "../src/auth/store.js";
import { createProgram } from "../src/cli.js";
import { type CommandContext } from "../src/commands/context.js";
import { MAX_SITE_PAGES } from "../src/commands/target.js";
import { type OutputMode, type Writer } from "../src/output.js";

const ORIGIN = "https://crisper.io";
const ORG = "org_0000000001";
const OTHER_ORG = "org_0000000002";
const PAGE = 100;

type Args = Record<string, unknown>;
type Reply = { result: Args } | { error: string };

const site = (n: number, prefix = "") => ({
  websiteId: `${prefix}w${n}`,
  domain: `${prefix}site${n}.com`,
  siteType: "wordpress",
  dashboardUrl: `https://crisper.io/dashboard/${prefix}site${n}`,
});
const sites = (count: number, prefix = "") =>
  Array.from({ length: count }, (_, i) => site(i + 1, prefix));

/** list_sites as the server answers it: 100 a page and an opaque cursor. */
const paged =
  (byOrg: Record<string, ReturnType<typeof sites>>) =>
  (args: Args): Reply => {
    const all = byOrg[String(args.orgId)] ?? [];
    const start = args.cursor ? Number(String(args.cursor).slice(1)) : 0;
    const end = start + PAGE;
    return {
      result: {
        orgId: args.orgId,
        sites: all.slice(start, end),
        truncated: end < all.length,
        ...(end < all.length ? { nextCursor: `c${end}` } : {}),
      },
    };
  };

/** A signed-in CLI against a fake Crisper MCP; any tool not set answers {}. */
function harness() {
  const tools: Record<string, (args: Args) => Reply> = {};
  const calls: { name: string; args: Args }[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const opened: string[] = [];
  const writer: Writer = { out: (s) => out.push(s), err: (s) => err.push(s) };
  const secrets = new MemoryStore();
  let configs: ConfigStore;
  const clock = 1_700_000_000_000;

  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const fetcher = (async (_input: unknown, init?: RequestInit) => {
    if (init?.method !== "POST") return new Response("", { status: 405 });
    const rpc = JSON.parse(String(init.body)) as {
      id?: number;
      method: string;
      params?: { name: string; arguments?: Args };
    };
    if (rpc.id === undefined) return new Response("", { status: 202 });
    if (rpc.method === "initialize")
      return json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fake", version: "0" },
        },
      });
    const name = rpc.params!.name;
    const args = rpc.params!.arguments ?? {};
    calls.push({ name, args });
    const reply = tools[name]?.(args) ?? { result: {} };
    return json({
      jsonrpc: "2.0",
      id: rpc.id,
      result:
        "error" in reply
          ? { isError: true, content: [{ type: "text", text: reply.error }] }
          : { content: [], structuredContent: reply.result },
    });
  }) as unknown as typeof fetch;

  const context = (mode: OutputMode, signal: AbortSignal): CommandContext => ({
    config: { origin: ORIGIN, clientId: "cid", scope: "profile" },
    mode,
    writer,
    secrets,
    configs,
    fetcher,
    interactive: false,
    openBrowser: async (url) => {
      opened.push(url);
    },
    signal,
    now: () => clock,
    prompter: {
      ask: async () => "",
      secret: async () => "",
      stdin: async () => "{}",
      choose: async () => null,
    },
    sleep: async () => {},
    resolved: {},
  });

  return {
    tools,
    calls,
    out,
    opened,
    json: () => JSON.parse(out[0]!),
    listCalls: () => calls.filter((c) => c.name === "list_sites"),
    async init() {
      const dir = await mkdtemp(join(tmpdir(), "crisperio-pages-"));
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      configs = new ConfigStore(join(dir, "config.json"));
      await saveSession(
        {
          config: context(
            { json: true, color: false },
            new AbortController().signal,
          ).config,
          secrets,
          configs,
        },
        {
          issuer: "https://clerk.example",
          clientId: "cid",
          resource: `${ORIGIN}/api/mcp`,
          tokenEndpoint: "https://clerk.example/oauth/token",
          revocationEndpoint: "https://clerk.example/oauth/token/revoke",
          tokens: {
            accessToken: "at",
            refreshToken: "rt",
            expiresAt: clock + 3_600_000,
            scope: "profile",
          },
        },
      );
    },
    async save(profile: Partial<Profile>) {
      const file = await configs.read();
      for (const p of Object.values(file.profiles)) Object.assign(p, profile);
      await configs.write(file);
    },
    async run(...argv: string[]) {
      out.length = 0;
      err.length = 0;
      calls.length = 0;
      return createProgram({ context, writer, argv }).run(argv);
    },
  };
}

const saved = (n: number): Partial<Profile> => ({
  defaultOrgId: ORG,
  defaultSiteId: `w${n}`,
  defaultSiteDomain: `site${n}.com`,
});

let h: ReturnType<typeof harness>;
beforeEach(async () => {
  h = harness();
  await h.init();
  await h.save({ defaultOrgId: ORG });
  h.tools.list_sites = paged({
    [ORG]: sites(250),
    [OTHER_ORG]: sites(3, "other-"),
  });
});

describe("organizations with more than 100 sites", () => {
  it("sites list returns every page", async () => {
    expect(await h.run("--json", "sites", "list")).toBe(0);
    const { data } = h.json();
    expect(data.truncated).toBe(false);
    expect(data.sites.map((s: { websiteId: string }) => s.websiteId)).toEqual(
      sites(250).map((s) => s.websiteId),
    );
    expect(h.listCalls().map((c) => c.args)).toEqual([
      { orgId: ORG },
      { orgId: ORG, cursor: "c100" },
      { orgId: ORG, cursor: "c200" },
    ]);
  });

  it.each([
    ["site15.com", "w15", 1],
    ["https://WWW.site150.com/", "w150", 2],
    ["w240", "w240", 3],
  ])("--site %s stops at the page that has it", async (value, id, pages) => {
    expect(await h.run("--json", "sites", "health", "--site", value)).toBe(0);
    expect(h.listCalls()).toHaveLength(pages);
    expect(h.calls.at(-1)).toEqual({
      name: "get_site_health",
      args: { websiteId: id },
    });
  });

  it("an unknown --site is refused only after every page", async () => {
    expect(await h.run("--json", "sites", "health", "--site", "nope.com")).toBe(
      4,
    );
    expect(h.json().error.message).toBe(
      "That website isn't in this organization.",
    );
    expect(h.listCalls()).toHaveLength(3);
  });

  it("without a site, the first page is enough to ask for one", async () => {
    expect(await h.run("--json", "sites", "health")).toBe(2);
    expect(h.json().error.message).toBe("Choose a website first.");
    expect(h.listCalls()).toHaveLength(1);
  });

  it("a saved default on page 3 works without a saved domain", async () => {
    await h.save({ ...saved(240), defaultSiteDomain: null });
    expect(await h.run("--json", "sites", "health")).toBe(0);
    expect(h.listCalls()).toHaveLength(3);
    expect(h.calls.at(-1)?.args).toEqual({ websiteId: "w240" });
  });

  it("sites use and key-events apply --sites reach past the first page", async () => {
    expect(await h.run("--json", "sites", "use", "site240.com")).toBe(0);
    expect(h.json().data.defaultSiteId).toBe("w240");
    await h.run(
      "--json",
      "key-events",
      "apply",
      "--events",
      "Purchase",
      "--sites",
      "site1.com,w240",
    );
    expect(
      h.calls.find((c) => c.name === "update_key_events_for_sites")?.args
        .websiteIds,
    ).toEqual(["w1", "w240"]);
  });
});

describe("key-events apply --sites", () => {
  const apply = (value: string) =>
    h.run(
      "--json",
      "key-events",
      "apply",
      "--events",
      "Purchase",
      "--sites",
      value,
    );
  const applied = () =>
    h.calls.find((c) => c.name === "update_key_events_for_sites")?.args
      .websiteIds;
  /** Exactly these pages of 100, in order, and no others. */
  const expectPages = (pages: number) =>
    expect(h.listCalls().map((c) => c.args)).toEqual(
      Array.from({ length: pages }, (_, i) => ({
        orgId: ORG,
        ...(i === 0 ? {} : { cursor: `c${i * PAGE}` }),
      })),
    );

  beforeEach(() => {
    h.tools.list_sites = paged({ [ORG]: sites(500) });
  });

  it.each([
    ["w1,w2", ["w1", "w2"], 1],
    ["w1,w240", ["w1", "w240"], 3],
    ["w240,w1", ["w240", "w1"], 3],
    ["w2,w1,w2", ["w2", "w1", "w2"], 1],
    ["w1,w1", ["w1", "w1"], 1],
    ["w500", ["w500"], 5],
  ])(
    "exact websiteIds %s stop at the page that completes them",
    async (value, ids, pages) => {
      await apply(value);
      expect(applied()).toEqual(ids);
      expectPages(pages);
    },
  );

  it.each([
    ["w1,site240.com", ["w1", "w240"]],
    ["https://WWW.site2.com/,w1,site2.com", ["w2", "w1", "w2"]],
    ["site1.com", ["w1"]],
  ])("%s has a domain, so every page is read", async (value, ids) => {
    await apply(value);
    expect(applied()).toEqual(ids);
    expectPages(5);
  });

  it.each(["w1,missing", "missing,w1", "w1,missing,nope.com"])(
    "%s is refused only after every page, and nothing is changed",
    async (value) => {
      expect(await apply(value)).toBe(2);
      expect(h.json().error).toMatchObject({
        code: "INVALID_ARGUMENT",
        message: "No website missing in this organization.",
      });
      expect(applied()).toBeUndefined();
      expectPages(5);
    },
  );

  it("an exact websiteId on a later page wins over an earlier domain", async () => {
    const all = sites(250);
    all[0]!.domain = "w240";
    h.tools.list_sites = paged({ [ORG]: all });
    await apply("w240");
    expect(applied()).toEqual(["w240"]);
    expectPages(3);
  });

  it("the first site with a domain wins, on one page or across pages", async () => {
    const all = sites(250);
    all[4]!.domain = "www.site3.com";
    all[239]!.domain = "site3.com";
    h.tools.list_sites = paged({ [ORG]: all });
    await apply("site3.com");
    expect(applied()).toEqual(["w3"]);
    expectPages(3);
  });

  it("a site repeated on a later page keeps its first domain", async () => {
    const all = sites(250);
    all[150] = { ...site(1), domain: "renamed.com" };
    h.tools.list_sites = paged({ [ORG]: all });
    expect(await apply("renamed.com")).toBe(2);
    expect(h.json().error.message).toBe(
      "No website renamed.com in this organization.",
    );
  });
});

describe("pagination guards", () => {
  const truncatedPage = (nextCursor?: unknown) => () => ({
    result: {
      orgId: ORG,
      sites: sites(2),
      truncated: true,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    },
  });

  it.each([undefined, null, "", 7])(
    "truncated with the unusable cursor %s stops after one page",
    async (nextCursor) => {
      h.tools.list_sites = truncatedPage(nextCursor);
      expect(await h.run("--json", "sites", "list")).toBe(0);
      expect(h.listCalls()).toHaveLength(1);
      expect(h.json().data.truncated).toBe(true);
      expect(
        await h.run("--json", "sites", "health", "--site", "nope.com"),
      ).toBe(4);
      expect(h.json().error.message).toContain("isn't in the first 2 sites");
    },
  );

  it("a repeated cursor ends the list, still marked truncated, without duplicate sites", async () => {
    h.tools.list_sites = truncatedPage("same");
    expect(await h.run("--json", "sites", "list")).toBe(0);
    expect(h.listCalls().map((c) => c.args.cursor)).toEqual([
      undefined,
      "same",
    ]);
    expect(h.json().data.truncated).toBe(true);
    expect(
      h.json().data.sites.map((s: { websiteId: string }) => s.websiteId),
    ).toEqual(["w1", "w2"]);
  });

  it("a cursor is ignored when the page says it is the last", async () => {
    h.tools.list_sites = () => ({
      result: {
        orgId: ORG,
        sites: sites(2),
        truncated: false,
        nextCursor: "x",
      },
    });
    expect(await h.run("--json", "sites", "list")).toBe(0);
    expect(h.listCalls()).toHaveLength(1);
  });

  it("stops at the page cap, still marked truncated", async () => {
    let page = 0;
    h.tools.list_sites = () => ({
      result: {
        orgId: ORG,
        sites: [site(++page)],
        truncated: true,
        nextCursor: `c${page}`,
      },
    });
    expect(await h.run("--json", "sites", "list")).toBe(0);
    expect(h.listCalls()).toHaveLength(MAX_SITE_PAGES);
    expect(h.json().data.sites).toHaveLength(MAX_SITE_PAGES);
    expect(h.json().data.truncated).toBe(true);
  });
});

/** Reads that use the saved default as is, and the one tool each may call. */
const FAST: [string, string[]][] = [
  ["get_site_setup", ["sites", "status"]],
  ["get_site_health", ["sites", "health"]],
  ["get_billing_status", ["billing", "status"]],
  ["get_billing_link", ["billing", "link"]],
  ["get_dns_records", ["dns", "records"]],
  ["check_install", ["install", "check"]],
  ["get_installation_guide", ["install", "guide"]],
  ["list_recent_events", ["events", "list"]],
  ["check_event", ["events", "verify", "--type", "lead"]],
  ["list_integrations", ["integrations", "list"]],
  ["get_integration_setup_link", ["integrations", "link"]],
  ["list_events", ["logs", "list", "--since", "24h"]],
  ["get_event_stats", ["logs", "stats", "--since", "7d"]],
  ["get_lead_drop", ["logs", "drop"]],
  ["get_site_settings", ["settings", "get"]],
  ["get_alert_settings", ["alerts", "get"]],
  ["get_key_events", ["key-events", "get"]],
];

/** Everything that changes something, on the server or in the saved default. */
const CHECKED: [string, string[]][] = [
  ["update_site_settings", ["settings", "update", "--input-stdin"]],
  ["update_alert_settings", ["alerts", "update", "--input-stdin"]],
  ["update_key_events", ["key-events", "update", "--events", "Purchase"]],
  ["resend_event", ["logs", "resend", "--log", "l1", "--integration", "i1"]],
  ["cancel_billing", ["billing", "cancel", "--yes"]],
  [
    "connect_integration",
    ["integrations", "connect", "--integration", "i1", "--yes"],
  ],
  [
    "update_integration",
    [
      "integrations",
      "update",
      "--integration",
      "i1",
      "--configuration-stdin",
      "--yes",
    ],
  ],
  // Reads by name that still change something on the server, or omit orgId.
  ["check_dns", ["dns", "check"]],
  ["get_install_snippet", ["install", "snippet"]],
  ["get_resend_options", ["logs", "resend-options", "--log", "l1"]],
];

describe("the saved default site on reads", () => {
  beforeEach(() => h.save(saved(240)));

  it.each(FAST)("%s is the only call", async (tool, argv) => {
    await h.run("--json", ...argv);
    expect(h.calls.map((c) => c.name)).toEqual([tool]);
    expect(h.calls[0]!.args.websiteId).toBe("w240");
    expect(h.json().context).toMatchObject({ orgId: ORG, siteId: "w240" });
  });

  it("logs export skips the list too", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crisperio-export-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const output = join(dir, "logs.ndjson");
    expect(
      await h.run(
        "--json",
        "logs",
        "export",
        "--since",
        "24h",
        "--output",
        output,
      ),
    ).toBe(0);
    expect(h.calls.map((c) => c.name)).toEqual(["list_events"]);
  });

  it("suggested commands still name the site", async () => {
    expect(await h.run("--json", "sites", "status")).toBe(0);
    const { data } = h.json();
    expect(data.domain).toBe("site240.com");
    expect(data.next.command).toBe(
      `crisper billing link --org ${ORG} --site site240.com`,
    );
  });

  it.each(CHECKED)("%s always lists the sites first", async (tool, argv) => {
    await h.run("--json", ...argv);
    expect(h.listCalls()).toHaveLength(3);
    const own = h.calls.filter((c) => c.name !== "list_sites");
    expect(own[0]).toMatchObject({ name: tool, args: { websiteId: "w240" } });
  });

  it("--site is still looked up, even when it names the default or is empty", async () => {
    expect(
      await h.run("--json", "sites", "health", "--site", "site240.com"),
    ).toBe(0);
    expect(h.listCalls()).toHaveLength(3);
    // An unset shell variable is a mistake, never the default site.
    expect(await h.run("--json", "sites", "health", "--site", "")).toBe(2);
    expect(h.calls).toEqual([]);
  });

  it("another --org never gets this organization's default site", async () => {
    expect(await h.run("--json", "sites", "health", "--org", OTHER_ORG)).toBe(
      2,
    );
    expect(h.json().error.message).toBe(
      "Your saved website belongs to a different organization.",
    );
    expect(h.calls).toEqual([
      { name: "list_sites", args: { orgId: OTHER_ORG } },
    ]);
  });

  it("naming the saved organization with --org keeps the fast path", async () => {
    expect(await h.run("--json", "sites", "health", "--org", ORG)).toBe(0);
    expect(h.listCalls()).toHaveLength(0);
  });

  it("a default the server no longer shows ends in ACCESS_DENIED", async () => {
    h.tools.get_site_health = () => ({ error: "Site unavailable." });
    expect(await h.run("--json", "sites", "health")).toBe(4);
    expect(h.json().error.code).toBe("ACCESS_DENIED");
    expect(h.calls.map((c) => c.name)).toEqual(["get_site_health"]);
  });

  it.each([
    ...FAST,
    [
      "list_integrations",
      ["integrations", "list", "--scope", "organization"],
    ] as [string, string[]],
    ["get_billing_link", ["billing", "link", "--open"]] as [string, string[]],
  ])(
    "%s rejects a saved default that moved to another organization",
    async (tool, argv) => {
      h.tools[tool] = () => ({
        result: {
          orgId: OTHER_ORG,
          websiteId: "w240",
          domain: "site240.com",
          url: "https://crisper.io/other",
          integrations: [{ integrationId: "secret_other" }],
          events: [{ logId: "other_row" }],
        },
      });
      h.opened.length = 0;
      expect(await h.run("--json", ...argv)).toBe(2);
      expect(h.json().error.code).toBe("INVALID_ARGUMENT");
      expect(h.json().error.message).toBe(
        "Your saved website belongs to a different organization.",
      );
      expect(h.json().data).toBeNull();
      expect(h.opened).toEqual([]);
    },
  );

  it("logs export rejects a moved default before writing any file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crisperio-moved-export-"));
    const output = join(dir, "logs.ndjson");
    try {
      h.tools.list_events = () => ({
        result: {
          orgId: OTHER_ORG,
          websiteId: "w240",
          events: [{ logId: "other_row" }],
          nextCursor: null,
        },
      });
      expect(
        await h.run(
          "--json",
          "logs",
          "export",
          "--since",
          "24h",
          "--output",
          output,
        ),
      ).toBe(2);
      expect(h.json().error.message).toBe(
        "Your saved website belongs to a different organization.",
      );
      await expect(access(output)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("logs export aborts without overwriting --force output if the site moves on page 2", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crisperio-moved-page2-"));
    const output = join(dir, "logs.ndjson");
    try {
      await writeFile(output, "original\n");
      let page = 0;
      h.tools.list_events = () => {
        page += 1;
        return page === 1
          ? {
              result: {
                orgId: ORG,
                websiteId: "w240",
                events: [{ logId: "org1_row" }],
                nextCursor: "p2",
              },
            }
          : {
              result: {
                orgId: OTHER_ORG,
                websiteId: "w240",
                events: [{ logId: "org2_row" }],
                nextCursor: null,
              },
            };
      };
      expect(
        await h.run(
          "--json",
          "logs",
          "export",
          "--since",
          "24h",
          "--output",
          output,
          "--force",
        ),
      ).toBe(2);
      expect(h.json().error.message).toBe(
        "Your saved website belongs to a different organization.",
      );
      expect(await readFile(output, "utf8")).toBe("original\n");
      expect(await readdir(dir)).toEqual(["logs.ndjson"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
