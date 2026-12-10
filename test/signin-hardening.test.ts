import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { pollForToken, requestDeviceCode } from "../src/auth/device.js";
import { discoverAuth } from "../src/auth/metadata.js";
import { ConfigStore, MemoryStore } from "../src/auth/store.js";
import { createProgram } from "../src/cli.js";
import { type CommandContext } from "../src/commands/context.js";
import { type OutputMode, type Writer } from "../src/output.js";

const ORIGIN = "https://crisper.io";
const issuer = "https://clerk.example";
const docs: Record<string, unknown> = {
  [`${ORIGIN}/.well-known/oauth-protected-resource/api/mcp`]: {
    resource: `${ORIGIN}/api/mcp`,
    authorization_servers: [issuer],
  },
  [`${issuer}/.well-known/oauth-authorization-server`]: {
    issuer,
    device_authorization_endpoint: `${issuer}/oauth/device_authorization`,
    token_endpoint: `${issuer}/oauth/token`,
    grant_types_supported: ["urn:ietf:params:oauth:grant-type:device_code"],
  },
};

/**
 * A server that accepts the request and never answers: the promise settles
 * only if the request's own signal aborts it, as real fetch does.
 */
function stalled(answer: (url: string) => Response | null = () => null) {
  const inits: RequestInit[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    inits.push(init ?? {});
    const ready = answer(String(input));
    if (ready) return ready;
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const abort = () => {
        const error = new Error("This operation was aborted");
        error.name = "AbortError";
        reject(error);
      };
      if (signal?.aborted) abort();
      signal?.addEventListener("abort", abort, { once: true });
    });
  }) as unknown as typeof fetch;
  return { fetcher, inits };
}

/** Runs `crisper <argv>` against a fake context; Ctrl-C after `abortAfterMs`. */
async function runCli(
  argv: string[],
  fetcher: typeof fetch,
  abortAfterMs: number,
) {
  const out: string[] = [];
  const err: string[] = [];
  const writer: Writer = { out: (s) => out.push(s), err: (s) => err.push(s) };
  const configs = new ConfigStore(
    join(await mkdtemp(join(tmpdir(), "crisperio-signin-")), "config.json"),
  );
  const controller = new AbortController();
  const context = (mode: OutputMode, signal: AbortSignal): CommandContext => ({
    config: { origin: ORIGIN, clientId: "cid", scope: "profile" },
    mode,
    writer,
    secrets: new MemoryStore(),
    configs,
    fetcher,
    interactive: false,
    openBrowser: async () => {},
    signal,
    now: Date.now,
    prompter: {
      ask: async () => "",
      secret: async () => "",
      stdin: async () => "",
      choose: async () => null,
    },
    sleep: async () => {},
    resolved: {},
  });
  const timer = setTimeout(() => controller.abort(), abortAfterMs);
  try {
    const { run } = createProgram({
      context,
      writer,
      argv,
      signal: controller.signal,
    });
    const code = await run(argv);
    return { code, out, err };
  } finally {
    clearTimeout(timer);
  }
}

describe("sign-in requests never wait forever", () => {
  it("Ctrl-C stops `crisper login` while discovery gets no answer", async () => {
    const { fetcher } = stalled();
    const { code, out } = await runCli(
      ["login", "--no-browser", "--json"],
      fetcher,
      20,
    );
    expect(code).toBe(130);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toMatchObject({
      command: "login",
      ok: false,
      error: { code: "INTERRUPTED" },
    });
  }, 3_000);

  it("Ctrl-C stops `crisper login` while the device code request gets no answer", async () => {
    const { fetcher } = stalled((url) =>
      url in docs
        ? new Response(JSON.stringify(docs[url]), { status: 200 })
        : null,
    );
    const { code, out } = await runCli(
      ["login", "--no-browser", "--json"],
      fetcher,
      20,
    );
    expect(code).toBe(130);
    expect(JSON.parse(out[0]!)).toMatchObject({
      error: { code: "INTERRUPTED" },
    });
  }, 3_000);

  it("gives every discovery, device-code and poll request a time limit", async () => {
    const { fetcher, inits } = stalled((url) =>
      url in docs
        ? new Response(JSON.stringify(docs[url]), { status: 200 })
        : new Response(JSON.stringify({ error: "access_denied" }), {
            status: 400,
          }),
    );
    // No caller signal at all: the timeout is the only thing bounding them.
    await discoverAuth(ORIGIN, fetcher);
    await requestDeviceCode(
      {
        endpoint: `${issuer}/oauth/device_authorization`,
        clientId: "cid",
        scope: "profile",
        resource: `${ORIGIN}/api/mcp`,
      },
      { fetcher },
    ).catch(() => {});
    await pollForToken(
      {
        tokenEndpoint: `${issuer}/oauth/token`,
        clientId: "cid",
        resource: `${ORIGIN}/api/mcp`,
        start: {
          deviceCode: "d",
          userCode: "U",
          verificationUri: `${issuer}/device`,
          verificationUriComplete: null,
          expiresIn: 600,
          interval: 1,
        },
      },
      { fetcher, sleep: async () => {} },
    ).catch(() => {});
    expect(inits).toHaveLength(4);
    for (const init of inits) {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.signal!.aborted).toBe(false);
    }
  });
});

describe("device polling survives a gateway error", () => {
  const start = {
    deviceCode: "d",
    userCode: "U",
    verificationUri: `${issuer}/device`,
    verificationUriComplete: null,
    expiresIn: 600,
    interval: 5,
  };
  const args = {
    tokenEndpoint: `${issuer}/oauth/token`,
    clientId: "cid",
    resource: `${ORIGIN}/api/mcp`,
    start,
  };
  const replying = (replies: Response[]) => {
    let calls = 0;
    const fetcher = (async () => {
      calls += 1;
      const reply = replies.shift();
      if (!reply) throw new Error("no reply queued");
      return reply;
    }) as unknown as typeof fetch;
    return { fetcher, calls: () => calls };
  };
  const badGateway = () =>
    new Response("<html><body>502 Bad Gateway</body></html>", {
      status: 502,
      headers: { "content-type": "text/html" },
    });

  it("keeps polling after one HTML 502 and finishes the sign-in", async () => {
    const { fetcher, calls } = replying([
      badGateway(),
      new Response(JSON.stringify({ access_token: "at", expires_in: 60 }), {
        status: 200,
      }),
    ]);
    const tokens = await pollForToken(args, { fetcher, sleep: async () => {} });
    expect(tokens.accessToken).toBe("at");
    expect(calls()).toBe(2);
  });

  it("still gives up after repeated 5xx answers", async () => {
    const { fetcher, calls } = replying(
      Array.from({ length: 6 }, badGateway),
    );
    await expect(
      pollForToken(args, { fetcher, sleep: async () => {} }),
    ).rejects.toMatchObject({ code: "SERVER_ERROR" });
    expect(calls()).toBe(6);
  });

  it("still stops at once on an OAuth error in a 5xx", async () => {
    const { fetcher, calls } = replying([
      new Response(JSON.stringify({ error: "server_error" }), { status: 500 }),
    ]);
    await expect(
      pollForToken(args, { fetcher, sleep: async () => {} }),
    ).rejects.toMatchObject({ code: "SERVER_ERROR" });
    expect(calls()).toBe(1);
  });
});

describe("bare `crisper --json`", () => {
  it("names the commands instead of commander's internal (outputHelp)", async () => {
    const out: string[] = [];
    const writer: Writer = { out: (s) => out.push(s), err: () => {} };
    const { run } = createProgram({ writer, argv: ["--json"] });
    expect(await run(["--json"])).toBe(2);
    const env = JSON.parse(out.at(-1)!);
    expect(env.error.code).toBe("INVALID_ARGUMENT");
    expect(env.error.message).not.toContain("outputHelp");
    expect(env.error.message).toMatch(/^Choose a subcommand: .*login/);
  });
});
