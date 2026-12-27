import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { normalizeDomain } from "../src/commands/target.js";
import {
  CONNECT_RETRY_DELAYS_MS,
  LOOPBACK_REFUSED_DELAYS_MS,
  retryingFetch,
} from "../src/net.js";
import { MAX_STDIN_BYTES, readStdin, terminal } from "../src/prompt.js";

const EVENTS = ["data", "end", "error", "close"] as const;
const listeners = (stream: Readable) =>
  EVENTS.map((event) => stream.listenerCount(event));

/** An abort signal that counts the listeners left on it. */
function trackedAbort() {
  const controller = new AbortController();
  const { signal } = controller;
  const add = vi.spyOn(signal, "addEventListener");
  const remove = vi.spyOn(signal, "removeEventListener");
  return {
    controller,
    signal,
    left: () => add.mock.calls.length - remove.mock.calls.length,
  };
}

const interrupted = { code: "INTERRUPTED", exit: 130, message: "Cancelled." };
const tooLarge = {
  code: "INVALID_ARGUMENT",
  exit: 2,
  message: "Piped input is too large.",
};

describe("readStdin", () => {
  it("reads to the end, trims, and leaves no listeners behind", async () => {
    const stream = new PassThrough();
    const before = listeners(stream);
    const abort = trackedAbort();
    const read = readStdin(stream, abort.signal);
    stream.write('  {"a":');
    stream.end('"b"}\n');
    expect(await read).toBe('{"a":"b"}');
    expect(listeners(stream)).toEqual(before);
    expect(abort.left()).toBe(0);
  });

  it("works without a signal, as before", async () => {
    expect(await readStdin(Readable.from([Buffer.from("token\n")]))).toBe(
      "token",
    );
    expect(await readStdin(Readable.from([]))).toBe("");
  });

  it("keeps characters whose bytes are split across chunks", async () => {
    const text = "Zürich 東京 🛒";
    const bytes = [...Buffer.from(text)].map((byte) => Buffer.from([byte]));
    expect(await readStdin(Readable.from(bytes))).toBe(text);
  });

  it("reads text chunks from a stream with an encoding set", async () => {
    const stream = new PassThrough();
    stream.setEncoding("utf8");
    stream.end("東京");
    expect(await readStdin(stream)).toBe("東京");
  });

  it("doesn't touch the stream when already cancelled", async () => {
    const stream = new PassThrough();
    const before = listeners(stream);
    await expect(readStdin(stream, AbortSignal.abort())).rejects.toMatchObject(
      interrupted,
    );
    expect(listeners(stream)).toEqual(before);
    expect(stream.readableFlowing).toBeNull();
  });

  it("Ctrl-C ends a stalled pipe at once and lets the stream go", async () => {
    const stream = new PassThrough();
    const before = listeners(stream);
    const abort = trackedAbort();
    const read = readStdin(stream, abort.signal);
    stream.write('{"half":');
    await new Promise((resolve) => setImmediate(resolve));
    const started = performance.now();
    abort.controller.abort();
    await expect(read).rejects.toMatchObject(interrupted);
    expect(performance.now() - started).toBeLessThan(50);
    expect(listeners(stream)).toEqual(before);
    expect(abort.left()).toBe(0);
    expect(stream.isPaused()).toBe(true);
  });

  it("stops reading once the input is over the limit", async () => {
    let produced = 0;
    const chunk = Buffer.alloc(64 * 1024, "x");
    const endless = new Readable({
      read() {
        produced += chunk.length;
        this.push(chunk);
      },
    });
    const before = listeners(endless);
    await expect(readStdin(endless)).rejects.toMatchObject(tooLarge);
    expect(listeners(endless)).toEqual(before);
    expect(endless.isPaused()).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    // The limit, the chunk that passed it, and the stream's own read-ahead.
    expect(produced).toBeLessThanOrEqual(MAX_STDIN_BYTES + 3 * chunk.length);
  });

  it("allows exactly the limit and counts bytes, not characters", async () => {
    const full = "x".repeat(MAX_STDIN_BYTES);
    expect(await readStdin(Readable.from([Buffer.from(full)]))).toBe(full);
    await expect(
      readStdin(Readable.from([Buffer.from("東東")]), undefined, 5),
    ).rejects.toMatchObject(tooLarge);
  });

  it("a read error or an early close fails instead of using partial input", async () => {
    const broken = new PassThrough();
    const failed = readStdin(broken);
    broken.write("half a tok");
    broken.destroy(new Error("EIO"));
    await expect(failed).rejects.toThrow("EIO");

    const closed = new PassThrough();
    const early = readStdin(closed);
    closed.write("half a tok");
    closed.destroy();
    await expect(early).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(readStdin(closed)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("answers for a stream that was already read to its end", async () => {
    const stream = Readable.from([Buffer.from("x")]);
    await readStdin(stream);
    expect(await readStdin(stream)).toBe("");
  });

  it("refuses a terminal", async () => {
    const stream = Object.assign(new PassThrough(), { isTTY: true });
    await expect(readStdin(stream)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      exit: 2,
      message: "Stdin input needs the token or configuration JSON piped in.",
    });
  });
});

describe("terminal.stdin", () => {
  const original = Object.getOwnPropertyDescriptor(process, "stdin")!;
  afterEach(() => Object.defineProperty(process, "stdin", original));

  it("reads process.stdin and passes the signal on", async () => {
    const use = (value: Readable) =>
      Object.defineProperty(process, "stdin", { value, configurable: true });
    use(Readable.from([Buffer.from(" piped \n")]));
    expect(await terminal.stdin()).toBe("piped");

    use(new PassThrough());
    const controller = new AbortController();
    const read = terminal.stdin(controller.signal);
    controller.abort();
    await expect(read).rejects.toMatchObject(interrupted);
  });

  it("exits immediately on oversized input or SIGINT even while the pipe writer stays open", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crisperio-stdin-test-"));
    try {
      const require = createRequire(import.meta.url);
      const tsc = require.resolve("typescript/bin/tsc");
      execFileSync(process.execPath, [
        tsc,
        "-p",
        "tsconfig.build.json",
        "--outDir",
        dir,
      ]);
      await writeFile(join(dir, "package.json"), '{"type":"module"}\n');
      const promptUrl = pathToFileURL(join(dir, "prompt.js")).href;
      const runChild = (script: string) =>
        spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["pipe", "pipe", "pipe"],
        });

      // Oversized input with writer held open: child must exit without EOF.
      const overflowChild = runChild(`
        import { terminal } from ${JSON.stringify(promptUrl)};
        try {
          await terminal.stdin();
        } catch (err) {
          process.stdout.write(String(err?.code ?? ""));
          process.exitCode = err?.exit ?? 1;
        }
      `);
      let overflowOut = "";
      overflowChild.stdout.on("data", (d) => {
        overflowOut += d.toString();
      });
      overflowChild.stdin.on("error", () => {});
      const overflowDone = new Promise<number | null>((resolve) =>
        overflowChild.once("exit", (code) => resolve(code)),
      );
      overflowChild.stdin.write(Buffer.alloc(MAX_STDIN_BYTES + 1, "x"));
      // Deliberately keep overflowChild.stdin open (no .end()).
      const overflowCode = await Promise.race([
        overflowDone,
        new Promise<"timeout">((resolve) =>
          setTimeout(() => resolve("timeout"), 3_000),
        ),
      ]);
      overflowChild.kill("SIGKILL");
      overflowChild.stdin.destroy();
      expect(overflowCode).toBe(2);
      expect(overflowOut).toBe("INVALID_ARGUMENT");

      // SIGINT with writer held open: child must exit 130 without EOF.
      const sigintChild = runChild(`
        import { terminal } from ${JSON.stringify(promptUrl)};
        const ac = new AbortController();
        process.once("SIGINT", () => ac.abort());
        process.stdout.write("READY\\n");
        try {
          await terminal.stdin(ac.signal);
        } catch (err) {
          process.stdout.write(String(err?.code ?? ""));
          process.exitCode = err?.exit ?? 1;
        }
      `);
      let sigintOut = "";
      let ready!: () => void;
      const isReady = new Promise<void>((resolve) => {
        ready = resolve;
      });
      sigintChild.stdout.on("data", (d) => {
        sigintOut += d.toString();
        if (sigintOut.includes("READY")) ready();
      });
      sigintChild.stdin.on("error", () => {});
      const sigintDone = new Promise<number | null>((resolve) =>
        sigintChild.once("exit", (code) => resolve(code)),
      );
      await isReady;
      sigintChild.stdin.write('{"partial":');
      sigintChild.kill("SIGINT");
      // Deliberately keep sigintChild.stdin open (no .end()).
      const sigintCode = await Promise.race([
        sigintDone,
        new Promise<"timeout">((resolve) =>
          setTimeout(() => resolve("timeout"), 3_000),
        ),
      ]);
      sigintChild.kill("SIGKILL");
      sigintChild.stdin.destroy();
      expect(sigintCode).toBe(130);
      expect(sigintOut).toContain("INTERRUPTED");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("retryingFetch delays", () => {
  /** Runs one failing request and returns the waits between its tries. */
  async function waits(
    input: Parameters<typeof fetch>[0],
    fetcher: typeof fetch,
    expectedCalls = 3,
  ) {
    const delays: number[] = [];
    let calls = 0;
    const counted = ((...args: Parameters<typeof fetch>) => {
      calls++;
      return fetcher(...args);
    }) as typeof fetch;
    await expect(
      retryingFetch(
        counted,
        async (ms) => void delays.push(ms),
        () => true,
      )(input),
    ).rejects.toThrow("fetch failed");
    expect(calls).toBe(expectedCalls);
    return delays;
  }
  const failing = (cause: unknown) =>
    (async () => {
      throw new TypeError("fetch failed", { cause });
    }) as typeof fetch;
  const refused = failing({ code: "ECONNREFUSED" });

  async function closedPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as { port: number };
    await new Promise((resolve) => server.close(resolve));
    return port;
  }

  it.each(["127.0.0.1", "localhost"])(
    "is quick when a real closed port on %s refuses",
    async (host) => {
      const url = `http://${host}:${await closedPort()}/api/mcp`;
      expect(await waits(url, fetch)).toEqual([50, 150]);
    },
  );

  it("takes a string, URL or Request, and IPv6", async () => {
    const url = "http://localhost:9/x";
    for (const input of [url, new URL(url), new Request(url)])
      expect(await waits(input, refused)).toEqual(LOOPBACK_REFUSED_DELAYS_MS);
    expect(await waits("http://[::1]:9/", refused)).toEqual([50, 150]);
  });

  it.each([
    "https://crisper.io",
    "https://localhost.example.com",
    "https://127.0.0.1.example.com",
    "https://example.com/?next=http://localhost",
    "http://192.168.1.10:3000",
    "not a url",
  ])("keeps the long waits for %s", async (url) => {
    expect(await waits(url, refused)).toEqual([1_000, 3_000]);
  });

  it.each(["UND_ERR_CONNECT_TIMEOUT", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH"])(
    "keeps the long waits for %s on this computer",
    async (code) => {
      expect(await waits("http://localhost:9", failing({ code }))).toEqual(
        CONNECT_RETRY_DELAYS_MS,
      );
    },
  );

  it("never retries ETIMEDOUT, which may come after connecting", async () => {
    let calls = 0;
    await expect(
      retryingFetch(
        (async () => {
          calls++;
          throw new TypeError("fetch failed", { cause: { code: "ETIMEDOUT" } });
        }) as typeof fetch,
        async () => {},
      )("http://localhost:9"),
    ).rejects.toThrow("fetch failed");
    expect(calls).toBe(1);
  });

  it("needs every localhost address to have refused", async () => {
    const both = (second: string, syscall?: string) =>
      failing(
        Object.assign(
          new AggregateError([
            { code: "ECONNREFUSED", syscall: "connect" },
            { code: second, syscall },
          ]),
          { code: "ECONNREFUSED" },
        ),
      );
    const url = "http://localhost:9";
    expect(await waits(url, both("ECONNREFUSED"))).toEqual([50, 150]);
    expect(await waits(url, both("ETIMEDOUT", "connect"))).toEqual([1_000, 3_000]);
    // An ambiguous or post-connect timeout could have followed a write.
    expect(await waits(url, both("ETIMEDOUT"), 1)).toEqual([]);
    expect(await waits(url, both("ETIMEDOUT", "read"), 1)).toEqual([]);
  });
});

describe("normalizeDomain", () => {
  /** The regex version it replaced; the result must never differ. */
  const previous = (value: string) =>
    value
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/.*$/, "")
      .replace(/^www\./, "");

  it.each([
    ["example.com", "example.com"],
    ["example.com/", "example.com"],
    ["EXAMPLE.com", "example.com"],
    ["  https://www.Example.COM/path/to?q=1#x \n", "example.com"],
    ["http://sub.example.com:8080/a", "sub.example.com:8080"],
    ["https://www.example.com//a//b", "example.com"],
    ["www.www.example.com", "www.example.com"],
    ["ftp://example.com/a", "ftp:"],
    ["https://", ""],
    ["/", ""],
    ["", ""],
  ])("%j is %j", (value, expected) => {
    expect(normalizeDomain(value)).toBe(expected);
    expect(previous(value)).toBe(expected);
  });

  it("matches the regex it replaced for every short mix of tricky parts", () => {
    const parts = ["/", "\n", "\r", "\u2028", "\u2029", "a.com", "www.", " "];
    parts.push("https://");
    let values = [""];
    for (let length = 0; length < 5; length++) {
      values = values.flatMap((value) => parts.map((part) => value + part));
      const different = values.filter(
        (value) => normalizeDomain(value) !== previous(value),
      );
      expect(different).toEqual([]);
    }
  });

  it("a line break in the path never becomes a valid domain", () => {
    expect(normalizeDomain("a.com/\nb.com")).toBe("a.com/\nb.com");
  });

  it("takes linear time on many slashes before a line break", () => {
    const value = `a.com${"/".repeat(40_000)}\nx`;
    const started = performance.now();
    expect(normalizeDomain(value)).toBe(value);
    expect(performance.now() - started).toBeLessThan(50);
  });
});
