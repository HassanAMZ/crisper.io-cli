import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import { saveSession } from "../src/auth/session.js";
import { ConfigStore, MemoryStore } from "../src/auth/store.js";
import { createProgram } from "../src/cli.js";
import { defaultContext } from "../src/commands/context.js";
import { commandOf } from "../src/shell.js";

const base = [
  "logs",
  "resend",
  "--org",
  "org_0000000001",
  "--integration",
  "i1",
];
const batch = [...base, "--logs", "l1,l2,l3"];
const approve = ["--confirmation", "nonce", "--yes"];
const completed = {
  status: "completed",
  total: 3,
  sent: 1,
  alreadySent: 1,
  failed: 1,
  results: [
    { logId: "l1", status: "sent" },
    { logId: "l2", status: "already_sent" },
    { logId: "l3", status: "failed", message: "Rejected\ncheck logs" },
  ],
  note: "Inspect Logs before retrying.",
};
const preview = {
  status: "confirmation_required",
  integrationId: "i1",
  integrationName: "Store",
  platform: "meta",
  confirmation: "nonce",
  instructions: "Check the target.",
  note: "No individual payload previews.",
};

type Call = { name: string; arguments: Record<string, unknown> };
const calls: Call[] = [];
let posts = 0;
let result: Record<string, unknown>;

// Exercise actual MCP requests on loopback, including the per-command handshake.
const server = createServer(async (req, res) => {
  if (req.method !== "POST") return res.writeHead(405).end();
  posts++;
  let body = "";
  for await (const chunk of req) body += chunk;
  const { method, id, params } = JSON.parse(body);
  if (id === undefined) return res.writeHead(202).end();
  const reply = (result: unknown) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  };
  if (method === "initialize")
    return reply({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "fixture", version: "0" },
    });
  if (params.name === "list_sites")
    return reply({
      content: [],
      structuredContent: {
        sites: [{ websiteId: "w1", domain: "example.com" }],
      },
    });
  calls.push(params);
  reply({
    content: [],
    structuredContent: params.arguments.confirmation ? result : preview,
  });
});

let dir: string;
let configs: ConfigStore;
const config = { origin: "", clientId: "cid", scope: "profile" };
const secrets = new MemoryStore();
beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No TCP port");
  config.origin = `http://127.0.0.1:${address.port}`;
  dir = await mkdtemp(join(tmpdir(), "crisperio-resend-"));
  configs = new ConfigStore(join(dir, "config.json"));
  await saveSession(
    { config, configs, secrets },
    {
      issuer: "https://auth.example",
      clientId: config.clientId,
      resource: `${config.origin}/api/mcp`,
      tokenEndpoint: "https://auth.example/token",
      revocationEndpoint: null,
      tokens: {
        accessToken: "fixture",
        refreshToken: null,
        expiresAt: Date.now() + 3600000,
        scope: "profile",
      },
    },
  );
});
afterAll(async () => {
  server.close();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => {
  result = completed;
  calls.length = posts = 0;
});

async function run(argv: string[], answer?: string) {
  const out: string[] = [],
    err: string[] = [];
  const writer = {
    out: (s: string) => out.push(s),
    err: (s: string) => err.push(s),
  };
  const cli = createProgram({
    argv,
    writer,
    context(mode, signal) {
      const ctx = defaultContext(mode, signal);
      return {
        ...ctx,
        writer,
        config,
        configs,
        secrets,
        interactive: answer !== undefined,
        prompter: { ...ctx.prompter, ask: async () => answer ?? "" },
      };
    },
  });
  const exit = await cli.run(argv);
  return {
    exit,
    out: out.join("\n"),
    err: err.join("\n"),
    json: () => JSON.parse(out.join("\n")),
  };
}

it.each(
  [
    [],
    ["--logs", "a", "--log", "b"],
    ["--logs", "a", "--at", "2026-01-01"],
    ["--logs", "a", "--outgoing", "o1"],
    ["--logs", ""],
    ["--logs", "a,,b"],
    ["--logs", "a,  ,b"],
    ["--logs", "a".repeat(257)],
    ["--logs", "1,2,3,4,5,6,7,8,9,10,11"],
    ["--logs", "a,".repeat(10) + "a"],
    ["--logs", "a", "--confirmation", "nonce"],
    ["--logs", "a", "--confirmation", "", "--yes"],
    ["--logs", "a", ...approve, "--preview"],
  ].map((args) => ({ args })),
)("rejects $args without network access", async ({ args }) => {
  const r = await run([...base, ...args, "--json"]);
  expect(r.exit).toBe(2);
  expect(r.json().error.code).toBe("INVALID_ARGUMENT");
  expect(posts).toBe(0);
});

it("keeps --integration required and resend-options single-log only", async () => {
  for (const argv of [
    ["logs", "resend", "--logs", "l1"],
    ["logs", "resend-options"],
    ["logs", "resend-options", "--logs", "l1"],
  ]) {
    const r = await run([...argv, "--json"]);
    expect(r.exit).toBe(2);
    expect(r.json().error.code).toBe("INVALID_ARGUMENT");
  }
  expect(posts).toBe(0);
});

it.each([true, false])(
  "replays the reviewed batch with --preview=%s",
  async (explicit) => {
    const args = [
      ...base,
      "--logs",
      " l1, l2,l1,l3 ",
      "--collection",
      "Cart items",
      "--json",
    ];
    const r = await run([...args, ...(explicit ? ["--preview"] : ["--yes"])]);
    expect(r.exit).toBe(explicit ? 0 : 2);
    const { data, error } = r.json();
    if (!explicit) expect(error.code).toBe("CONFIRMATION_REQUIRED");
    expect(data.changes).toEqual([
      "Re-send 3 logged events to meta (Store)",
      preview.instructions,
      preview.note,
    ]);
    expect(r.err).toBe(data.changes.join("\n"));
    const input = {
      websiteId: "w1",
      integrationId: "i1",
      logIds: ["l1", "l2", "l3"],
      eventCollection: "Cart items",
    };
    expect(calls).toEqual([{ name: "resend_events_batch", arguments: input }]);
    const replay = commandOf(data.confirmCommand);
    expect(replay).toEqual([...args, ...approve]);
    const execution = await run(replay);
    expect(execution.exit).toBe(0);
    expect(execution.json().data).toEqual(completed);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({
      name: "resend_events_batch",
      arguments: { ...input, confirmation: "nonce" },
    });
    expect(posts).toBe(8);
  },
);

it("prints a replay command for a non-interactive human", async () => {
  const r = await run(batch);
  expect(r.exit).toBe(2);
  expect(r.err).toContain("Re-send 3 logged events to meta (Store)");
  expect(commandOf(r.err.split("After approval: ")[1]!)).toEqual([
    ...batch,
    ...approve,
  ]);
  expect(calls).toHaveLength(1);
});

it("sends after typed yes and prints counts, safe rows and the note", async () => {
  const r = await run(batch, "yes");
  expect(r.exit).toBe(0);
  expect(calls).toHaveLength(2);
  expect(calls[1]?.arguments).toEqual({
    ...calls[0]?.arguments,
    confirmation: "nonce",
  });
  expect(r.out).toContain("Sent: 1, already sent: 1, failed: 1");
  expect(r.out).toMatch(
    /LOG ID +STATUS +MESSAGE\nl1 +sent\nl2 +already_sent\nl3 +failed +Rejected\\x0acheck logs/,
  );
  expect(r.out).toContain(completed.note);
});

it("stops after preview on typed no", async () => {
  const r = await run(batch, "no");
  expect(r.exit).toBe(2);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.arguments).not.toHaveProperty("confirmation");
});

it.each([
  ["Rejected", 6, "NOT_OBSERVED"],
  ["Outcome UNKNOWN", 8, "WRITE_UNCONFIRMED"],
  ["Re-send could not be confirmed", 8, "WRITE_UNCONFIRMED"],
] as const)(
  "retains evidence when all failed (%s)",
  async (message, exit, code) => {
    result = {
      ...completed,
      sent: 0,
      alreadySent: 0,
      failed: 3,
      results: completed.results.map(({ logId }, i) => ({
        logId,
        status: "failed",
        message: i === 1 ? message : "Rejected",
      })),
    };
    const r = await run([...batch, ...approve, "--json"]);
    expect(r.exit).toBe(exit);
    expect(r.json()).toMatchObject({ data: result, error: { code } });
  },
);

it("prints a copyable human preview without prompting or confirming", async () => {
  const r = await run([...batch, "--preview"], "yes");
  expect(r.exit).toBe(0);
  expect(r.err).toContain(preview.note);
  expect(commandOf(r.out.replace("After approval: ", ""))).toEqual([
    ...batch,
    ...approve,
  ]);
  expect(calls).toHaveLength(1);
});

it.each([0, 1])(
  "succeeds with %i previously sent items and no new sends",
  async (alreadySent) => {
    result = {
      status: "completed",
      total: alreadySent,
      sent: 0,
      alreadySent,
      failed: 0,
      results: alreadySent ? [{ logId: "l1", status: "already_sent" }] : [],
    };
    const r = await run([...base, "--logs", "l1", ...approve, "--json"]);
    expect(r.exit).toBe(0);
    expect(r.json().data).toEqual(result);
  },
);

it("does not report success when the counts contradict the results", async () => {
  result = { ...completed, sent: 2, failed: 0 };
  const r = await run([...batch, ...approve, "--json"]);
  expect(r.exit).toBe(8);
  expect(r.json().data).toEqual(result);
});

it.each([
  "updated",
  "accepted_or_already_observed",
  "unexpected",
  "confirmation_required",
])("refuses batch status %s", async (status) => {
  result = { ...completed, status };
  const r = await run([...batch, ...approve, "--json"]);
  expect(r.exit).toBe(8);
  expect(r.json().error.code).toBe("WRITE_UNCONFIRMED");
});

it("keeps single-event selectors on resend_event", async () => {
  result = { status: "accepted_or_already_observed" };
  const r = await run([
    ...base,
    "--log",
    "l1",
    "--at",
    "2026-01-01T00:00:00Z",
    "--outgoing",
    "o1",
    ...approve,
    "--json",
  ]);
  expect(r.exit).toBe(0);
  expect(calls).toEqual([
    {
      name: "resend_event",
      arguments: {
        websiteId: "w1",
        logId: "l1",
        integrationId: "i1",
        logDateUnix: 1767225600,
        outgoingLogId: "o1",
        confirmation: "nonce",
      },
    },
  ]);
});

it("reduces the unthrottled HTTP cost of ten preview/confirm pairs from 80 POSTs to 8", async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `l${i + 1}`);
  async function pair(selector: string[]) {
    const p = await run([...base, ...selector, "--preview", "--json"]);
    expect(p.exit).toBe(0);
    expect((await run(commandOf(p.json().data.confirmCommand))).exit).toBe(0);
  }
  result = { status: "accepted_or_already_observed" };
  for (const id of ids) await pair(["--log", id]);
  expect(posts).toBe(80);
  posts = 0;
  result = {
    status: "completed",
    total: 10,
    sent: 10,
    alreadySent: 0,
    failed: 0,
    results: ids.map((logId) => ({ logId, status: "sent" })),
  };
  await pair(["--logs", ids.join(",")]);
  expect(calls.at(-1)?.arguments.logIds).toEqual(ids);
  expect(posts).toBe(8);
});
