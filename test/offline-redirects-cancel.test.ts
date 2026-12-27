import { getEventListeners } from "node:events";
import { type Server, createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pollForToken, requestDeviceCode } from "../src/auth/device.js";
import { refreshTokens } from "../src/auth/tokens.js";
import { toolError } from "../src/mcp/client.js";
import {
  CONNECT_RETRY_DELAYS_MS,
  hasNetworkInterface,
  retryingFetch,
} from "../src/net.js";
import { confirm, terminal } from "../src/prompt.js";
import { validateDomain } from "../src/validation.js";

vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>();
  return { ...os, networkInterfaces: vi.fn(os.networkInterfaces) };
});

const address = (
  value: string,
  { internal = false, family = "IPv4" as "IPv4" | "IPv6" } = {},
) =>
  ({
    address: value,
    netmask: "",
    mac: "00:00:00:00:00:00",
    cidr: null,
    internal,
    family,
    ...(family === "IPv6" ? { scopeid: 0 } : {}),
  }) as NetworkInterfaceInfo;

const loopback = {
  lo0: [
    address("127.0.0.1", { internal: true }),
    address("::1", { internal: true, family: "IPv6" }),
    address("fe80::1", { internal: true, family: "IPv6" }),
  ],
};

describe("hasNetworkInterface", () => {
  it("ignores loopback and link-local addresses", () => {
    expect(hasNetworkInterface({})).toBe(false);
    expect(hasNetworkInterface(loopback)).toBe(false);
    expect(
      hasNetworkInterface({
        ...loopback,
        en0: [address("169.254.10.2")],
        awdl0: [address("fe80::aa", { family: "IPv6" })],
        utun0: [address("FE80::BB", { family: "IPv6" })],
        gone: undefined,
      }),
    ).toBe(false);
  });

  it("counts any other IPv4 or IPv6 address", () => {
    expect(
      hasNetworkInterface({
        ...loopback,
        en0: [
          address("fe80::1", { family: "IPv6" }),
          address("192.168.1.20"),
        ],
      }),
    ).toBe(true);
    expect(
      hasNetworkInterface({ en0: [address("2001:db8::5", { family: "IPv6" })] }),
    ).toBe(true);
  });

  it("assumes a network when the list can't be read, so retries still happen", async () => {
    const denied = () => {
      throw new Error("uv_interface_addresses returned an error");
    };
    vi.mocked(networkInterfaces).mockImplementationOnce(denied);
    expect(hasNetworkInterface()).toBe(true);

    vi.mocked(networkInterfaces)
      .mockImplementationOnce(denied)
      .mockImplementationOnce(denied);
    const { fetcher, calls } = unreachable("ENOTFOUND");
    await expect(
      retryingFetch(fetcher, async () => {})("https://crisper.io"),
    ).rejects.toThrow("fetch failed");
    expect(calls()).toBe(3);
  });
});

function unreachable(code: string) {
  let calls = 0;
  const error = new TypeError("fetch failed", { cause: { code } });
  const fetcher = (async () => {
    calls++;
    throw error;
  }) as unknown as typeof fetch;
  return { fetcher, error, calls: () => calls };
}

describe("retryingFetch with no network", () => {
  it.each(["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"])(
    "fails at once on %s with the same error",
    async (code) => {
      const { fetcher, error, calls } = unreachable(code);
      const sleep = vi.fn(async () => {});
      await expect(
        retryingFetch(fetcher, sleep, () => false)("https://crisper.io/x"),
      ).rejects.toBe(error);
      expect(calls()).toBe(1);
      expect(sleep).not.toHaveBeenCalled();
    },
  );

  it("keeps the 1 s and 3 s retries while a network is up", async () => {
    const { fetcher, calls } = unreachable("ENOTFOUND");
    const waits: number[] = [];
    await expect(
      retryingFetch(
        fetcher,
        async (ms) => void waits.push(ms),
        () => true,
      )("https://crisper.io"),
    ).rejects.toThrow("fetch failed");
    expect(calls()).toBe(3);
    expect(waits).toEqual(CONNECT_RETRY_DELAYS_MS);
  });

  it("stops retrying when the network goes away between tries", async () => {
    const { fetcher, calls } = unreachable("ENOTFOUND");
    const online = [true, false];
    await expect(
      retryingFetch(fetcher, async () => {}, () => online.shift()!)(
        "https://crisper.io",
      ),
    ).rejects.toThrow();
    expect(calls()).toBe(2);
  });

  it.each([
    "http://localhost:3010/x",
    "http://127.0.0.1:3010",
    "http://[::1]:3010",
    new URL("http://localhost:3010"),
    new Request("http://localhost:3010"),
  ])("still retries this computer (%s)", async (input) => {
    const { fetcher, calls } = unreachable("ECONNREFUSED");
    await expect(
      retryingFetch(fetcher, async () => {}, () => false)(input),
    ).rejects.toThrow();
    expect(calls()).toBe(3);
  });

  it("never asks about the network unless a connection failed", async () => {
    const isOnline = vi.fn(() => false);
    const ok = (async () => new Response("ok")) as unknown as typeof fetch;
    await retryingFetch(ok, async () => {}, isOnline)("https://crisper.io");
    const reset = unreachable("ECONNRESET");
    await expect(
      retryingFetch(reset.fetcher, async () => {}, isOnline)(
        "https://crisper.io",
      ),
    ).rejects.toThrow();
    expect(isOnline).not.toHaveBeenCalled();
  });
});

describe("a sign-in redirect whose body never ends", () => {
  let server: Server;
  let endpoint: string;
  let dropped: Promise<void>;

  beforeEach(async () => {
    let onDropped!: () => void;
    dropped = new Promise((resolve) => (onDropped = resolve));
    server = createServer((_req, res) => {
      res.on("close", onDropped);
      res.writeHead(302, {
        location: "https://portal.example/login",
        "content-type": "application/json",
      });
      // Headers and the start of a body, then silence.
      res.write('{"error":');
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  const start = {
    deviceCode: "d",
    userCode: "U",
    verificationUri: "https://clerk.example/device",
    verificationUriComplete: null,
    expiresIn: 600,
    interval: 1,
  };
  const common = { clientId: "cid", resource: "https://crisper.io/api/mcp" };
  // What the same redirect with an empty body has always produced.
  const requests = [
    {
      name: "requestDeviceCode",
      run: (url: string, fetcher?: typeof fetch) =>
        requestDeviceCode(
          { ...common, endpoint: url, scope: "profile" },
          fetcher ? { fetcher } : {},
        ),
      message: "Sign-in could not start.",
      next: "Try again in a minute.",
    },
    {
      name: "pollForToken",
      run: (url: string, fetcher?: typeof fetch) =>
        pollForToken(
          { ...common, tokenEndpoint: url, start },
          { sleep: async () => {}, ...(fetcher ? { fetcher } : {}) },
        ),
      message: "Sign-in failed.",
      next: "Run `crisper login` again.",
    },
    {
      name: "refreshTokens",
      run: (url: string, fetcher?: typeof fetch) =>
        refreshTokens({ ...common, tokenEndpoint: url, refreshToken: "r" }, fetcher),
      message: "Could not refresh your sign-in.",
      next: "Try again in a minute.",
    },
  ];

  // The limit is far under the 15 s this used to take, with room for a slow
  // CI machine's first connection.
  it.each(requests)(
    "$name fails at once and drops the connection",
    async ({ run, message, next }) => {
      const failure = {
        code: "SERVER_ERROR",
        exit: 1,
        retryable: true,
        message,
        next,
      };
      const began = performance.now();
      await expect(run(endpoint)).rejects.toMatchObject(failure);
      expect(performance.now() - began).toBeLessThan(1_000);
      await dropped;

      const empty = (async () =>
        new Response("{}", { status: 302 })) as unknown as typeof fetch;
      await expect(run(endpoint, empty)).rejects.toMatchObject(failure);
    },
    5_000,
  );

  it("a redirect with no body, or one that can't be cancelled, fails the same way", async () => {
    for (const body of [
      null,
      new ReadableStream({
        cancel: () => Promise.reject(new Error("already gone")),
      }),
    ]) {
      const fetcher = (async () =>
        new Response(body, { status: 307 })) as unknown as typeof fetch;
      await expect(requests[0]!.run(endpoint, fetcher)).rejects.toMatchObject({
        code: "SERVER_ERROR",
      });
    }
  });
});

describe("a question cancelled by the signal", () => {
  const streams = ["stdin", "stderr"] as const;
  const saved = streams.map((name) =>
    Object.getOwnPropertyDescriptor(process, name),
  );
  let stdin: PassThrough;
  let shown: string;

  beforeEach(() => {
    stdin = new PassThrough();
    shown = "";
    const stderr = new PassThrough();
    stderr.on("data", (chunk) => (shown += String(chunk)));
    for (const [name, value] of [
      ["stdin", stdin],
      ["stderr", stderr],
    ] as const)
      Object.defineProperty(process, name, { value, configurable: true });
  });
  afterEach(() => {
    streams.forEach((name, i) =>
      Object.defineProperty(process, name, saved[i]!),
    );
  });

  const interrupted = {
    code: "INTERRUPTED",
    exit: 130,
    message: "Cancelled.",
  };
  const listeners = (signal: AbortSignal) =>
    getEventListeners(signal, "abort").length;

  it("asks nothing when already cancelled", async () => {
    const signal = AbortSignal.abort();
    await expect(terminal.ask("Name? ", signal)).rejects.toMatchObject(
      interrupted,
    );
    expect(shown).toBe("");
    expect(stdin.listenerCount("data") + stdin.listenerCount("end")).toBe(0);
    expect(listeners(signal)).toBe(0);
  });

  it("stops waiting for an answer and leaves no listener behind", async () => {
    const controller = new AbortController();
    const answer = terminal.ask("Name? ", controller.signal);
    expect(listeners(controller.signal)).toBe(1);
    controller.abort();
    await expect(answer).rejects.toMatchObject(interrupted);
    expect(shown).toContain("Name? ");
    expect(listeners(controller.signal)).toBe(0);
    expect(stdin.isPaused()).toBe(true);
  });

  it("leaves no listener after an answer or a closed input", async () => {
    const { signal } = new AbortController();
    const answered = terminal.ask("Name? ", signal);
    stdin.write("  Clinic \n");
    expect(await answered).toBe("Clinic");
    expect(listeners(signal)).toBe(0);

    const closed = terminal.ask("Name? ", signal);
    stdin.end();
    await expect(closed).rejects.toMatchObject(interrupted);
    expect(listeners(signal)).toBe(0);
  });

  it("works without a signal", async () => {
    const answered = terminal.ask("Name? ");
    stdin.write("Clinic\n");
    expect(await answered).toBe("Clinic");
  });

  it("confirm() stops too, and approves nothing", async () => {
    const protocol = { changes: ["x"], argv: ["sites", "add"] };
    const controller = new AbortController();
    const approval = confirm(
      terminal,
      true,
      false,
      "Add this website?",
      protocol,
      controller.signal,
    );
    controller.abort();
    await expect(approval).rejects.toMatchObject(interrupted);
    await expect(
      confirm(terminal, true, false, "Again?", protocol, controller.signal),
    ).rejects.toMatchObject(interrupted);
    expect(listeners(controller.signal)).toBe(0);
  });
});

describe("oversized input is refused before the expensive work", () => {
  it("doesn't split a domain that is too long or has a bad character", () => {
    const split = vi.spyOn(String.prototype, "split");
    try {
      for (const domain of ["a.".repeat(127), "a.".repeat(500_000), "a_b.com"]) {
        split.mockClear();
        let error: unknown;
        try {
          validateDomain(domain);
        } catch (e) {
          error = e;
        }
        const splits = split.mock.contexts.filter((c) => String(c) === domain);
        expect(error).toMatchObject({ code: "INVALID_ARGUMENT", exit: 2 });
        expect(splits).toHaveLength(0);
      }
    } finally {
      split.mockRestore();
    }
  });

  it("still accepts and refuses the same domains", () => {
    const longest = `${`${"a".repeat(61)}.`.repeat(4)}abcde`;
    expect(longest).toHaveLength(253);
    for (const domain of ["example.com", "a-b.co.uk", longest])
      expect(() => validateDomain(domain)).not.toThrow();
    for (const domain of ["", "localhost", "a..b", "-a.com", "a-.com", "A.com", `a${longest}`])
      expect(() => validateDomain(domain)).toThrow("Invalid website domain.");
  });

  it("cleans a tool error's text only when it is shown", () => {
    const text = "bad\u001b[2J";
    const replace = vi.spyOn(String.prototype, "replace");
    const cleaned = (code: string | null, write = false) => {
      replace.mockClear();
      const { message } = toolError(text, code, write);
      const touched = replace.mock.contexts.some((c) => String(c) === text);
      return { message, touched };
    };
    try {
      for (const code of [
        "auth_required",
        "not_enabled",
        "unavailable",
        "rate_limited",
        "site_unavailable",
        "org_required",
        "tracking_not_ready",
        "no_subscription",
        "internal",
        null,
      ])
        for (const write of [false, true]) {
          const { message, touched } = cleaned(code, write);
          expect(touched, `${code}`).toBe(false);
          expect(message).not.toContain("bad");
        }
      for (const code of [
        "agent_disconnected",
        "in_progress",
        "domain_taken",
        "integration_taken",
        "integration_conflict",
        "admin_required",
        "confirmation_invalid",
        "invalid_argument",
        "failed",
      ])
        for (const write of [false, true])
          expect(cleaned(code, write).message, code).toBe("bad\\x1b[2J");
    } finally {
      replace.mockRestore();
    }
  });
});
