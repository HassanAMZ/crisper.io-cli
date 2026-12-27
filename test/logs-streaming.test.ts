import {
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type Session } from "../src/auth/session.js";
import { type CommandContext } from "../src/commands/context.js";
import { csvCell, logsExport } from "../src/commands/logs.js";
import { CliError, EXIT } from "../src/errors.js";
import { commandsFor } from "../src/invocation.js";
import { callTool } from "../src/mcp/client.js";
import { table } from "../src/output.js";
import { record } from "../src/record.js";

vi.mock("../src/mcp/client.js", () => ({ callTool: vi.fn() }));
vi.mock("node:fs/promises", { spy: true });

const header =
  "time,event,client,status,path,source,medium,value,currency,visitor,logId,emailMasked,phoneMasked,ipMasked\n";
const first = {
  time: "12:34",
  event: "Purchase",
  client: "Web",
  status: "ok",
  path: '/a,"b"',
  source: "search",
  medium: "cpc",
  value: -12.5,
  currency: "USD",
  visitor: "a",
  logId: "1",
  contact: { email: "e***", phone: "+123", ip: "1.*" },
};
const second = { event: "Café", path: "/a\nb" };
const csvFirst = `"12:34","Purchase","Web","ok","/a,""b""","search","cpc","-12.5","USD","a","1","e***","'+123","1.*"\n`;
const csvSecond = '"","Café","","","/a\nb","","","","","","","","",""\n';
const reply = (data: unknown) => ({ data, requestId: null });
const tool = vi.mocked(callTool);

function exportHandle() {
  const result = vi.mocked(open).mock.results[0];
  if (result?.type !== "return") throw new Error("Expected an open temp file");
  return result.value;
}

describe("streaming logs export", () => {
  let dir: string;
  let output: string;
  let controller: AbortController;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "crisper-export-"));
    output = join(dir, "out");
    controller = new AbortController();
    vi.mocked(open).mockClear();
    tool
      .mockReset()
      .mockResolvedValueOnce(
        reply({ sites: [{ websiteId: "w", domain: "example.test" }] }),
      );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  function run(format: string, force = false) {
    const ctx: Partial<CommandContext> = {
      signal: controller.signal,
      config: {
        origin: "https://example.test",
        clientId: null,
        scope: "profile",
      },
      resolved: {},
      writer: { out: () => {}, err: () => {} },
      sleep: async () => controller.abort(),
    };
    return logsExport(ctx as CommandContext, {} as Session, {
      org: "o",
      site: "w",
      since: "7d",
      output,
      format,
      force,
    });
  }

  for (const format of ["ndjson", "csv"]) {
    const prefix = format === "csv" ? header : "";
    const line1 = format === "csv" ? csvFirst : JSON.stringify(first) + "\n";
    const line2 = format === "csv" ? csvSecond : JSON.stringify(second) + "\n";

    it(`writes each ${format} page privately before requesting the next`, async () => {
      tool
        .mockResolvedValueOnce(
          reply({ events: [first, second], nextCursor: "a" }),
        )
        .mockImplementationOnce(async () => {
          const names = await readdir(dir);
          expect(names).toHaveLength(1);
          expect(names[0]).toMatch(/^out\..+\.tmp$/);
          const temp = join(dir, names[0]!);
          expect(await readFile(temp, "utf8")).toBe(prefix + line1 + line2);
          if (process.platform !== "win32")
            expect((await stat(temp)).mode & 0o777).toBe(0o600);
          return reply({ events: [second], nextCursor: null });
        });
      const result = await run(format);
      expect(result.data).toMatchObject({ rows: 3, pages: 2, complete: true });
      expect(await readFile(output, "utf8")).toBe(
        prefix + line1 + line2 + line2,
      );
      expect(await readdir(dir)).toEqual(["out"]);
    });

    it(`creates an empty ${format} export on clean completion`, async () => {
      tool.mockResolvedValueOnce(reply({ events: [] }));
      expect((await run(format)).data.rows).toBe(0);
      expect(await readFile(output, "utf8")).toBe(prefix);
      expect(await readdir(dir)).toEqual(["out"]);
    });

    for (const code of ["SERVER_ERROR", "INTERRUPTED"] as const) {
      async function stop(): Promise<never> {
        if (code === "INTERRUPTED") controller.abort();
        throw new CliError(code, "Stopped", {
          exit: code === "INTERRUPTED" ? EXIT.interrupted : EXIT.failure,
        });
      }

      it(`leaves no ${format} file on ${code} before any rows`, async () => {
        tool
          .mockResolvedValueOnce(reply({ events: [], nextCursor: "a" }))
          .mockImplementationOnce(stop);
        await expect(run(format)).rejects.toMatchObject({ code });
        expect(await readdir(dir)).toEqual([]);
      });

      it(`publishes only completed ${format} pages on ${code}`, async () => {
        tool
          .mockResolvedValueOnce(reply({ events: [first], nextCursor: "a" }))
          .mockResolvedValueOnce(reply({ events: [second], nextCursor: "b" }))
          .mockImplementationOnce(stop);
        await expect(run(format)).rejects.toMatchObject({
          code,
          data: { rows: 2, pages: 2, complete: false, nextCursor: "b" },
        });
        expect(await readFile(output, "utf8")).toBe(prefix + line1 + line2);
        expect(await readdir(dir)).toEqual(["out"]);
      });
    }
  }

  it("saves completed pages when Ctrl-C interrupts a rate-limit wait", async () => {
    tool
      .mockResolvedValueOnce(reply({ events: [first], nextCursor: "a" }))
      .mockRejectedValueOnce(
        new CliError("RATE_LIMITED", "Wait", { exit: EXIT.rateLimited }),
      );
    await expect(run("csv")).rejects.toMatchObject({
      code: "INTERRUPTED",
      data: { rows: 1, pages: 1, nextCursor: "a" },
    });
    expect(await readFile(output, "utf8")).toBe(header + csvFirst);
    expect(await readdir(dir)).toEqual(["out"]);
  });

  it("keeps a file that appears between pages without --force", async () => {
    tool
      .mockResolvedValueOnce(reply({ events: [first], nextCursor: "a" }))
      .mockImplementationOnce(async () => {
        await writeFile(output, "existing");
        return reply({ events: [second] });
      });
    await expect(run("csv")).rejects.toThrow("appeared while exporting");
    await expect(run("csv")).rejects.toThrow("already exists");
    expect(await readFile(output, "utf8")).toBe("existing");
    expect(await readdir(dir)).toEqual(["out"]);
  });

  it("retries a short write even when it splits a UTF-8 character", async () => {
    tool
      .mockResolvedValueOnce(reply({ events: [first], nextCursor: "a" }))
      .mockImplementationOnce(async () => {
        const handle = await exportHandle();
        const write = handle.write.bind(handle);
        vi.spyOn(handle, "write").mockImplementationOnce(async (data) => {
          const bytes = Buffer.from(data);
          const { bytesWritten } = await write(
            bytes,
            0,
            bytes.indexOf("é") + 1,
          );
          return { bytesWritten, buffer: data };
        });
        return reply({ events: [second] });
      });
    await run("csv");
    expect(await readFile(output, "utf8")).toBe(header + csvFirst + csvSecond);
  });

  it("keeps already-streamed rows and removes temp on a raw transport error", async () => {
    tool
      .mockResolvedValueOnce(reply({ events: [first], nextCursor: "a" }))
      .mockRejectedValueOnce(new Error("HTTP 502 Bad Gateway"));
    await expect(run("ndjson")).rejects.toMatchObject({
      code: "SERVER_ERROR",
      exit: 1,
      data: { rows: 1, pages: 1, complete: false, nextCursor: "a" },
    });
    expect(await readFile(output, "utf8")).toBe(JSON.stringify(first) + "\n");
    expect(await readdir(dir)).toEqual(["out"]);
  });

  it("removes the unfinished temp on disk failure even with --force", async () => {
    await writeFile(output, "existing");
    tool
      .mockResolvedValueOnce(reply({ events: [first], nextCursor: "a" }))
      .mockImplementationOnce(async () => {
        const handle = await exportHandle();
        vi.spyOn(handle, "write").mockRejectedValueOnce(
          Object.assign(new Error("Disk full"), { code: "ENOSPC" }),
        );
        return reply({ events: [second] });
      });
    await expect(run("csv", true)).rejects.toMatchObject({ code: "ENOSPC" });
    expect(await readFile(output, "utf8")).toBe("existing");
    expect(await readdir(dir)).toEqual(["out"]);
  });
});

it("quotes CSV cells and guards formula prefixes without changing numbers", () => {
  for (const value of ["", null, undefined]) expect(csvCell(value)).toBe('""');
  for (const value of [-12.5, NaN, Infinity, "café", "a,b", "a=b"])
    expect(csvCell(value)).toBe(`"${value}"`);
  expect(csvCell('a"b')).toBe('"a""b"');
  for (const value of ["\tplain", "\rplain", "-12.5", -Infinity])
    expect(csvCell(value)).toBe(`"'${value}"`);
  for (const prefix of ["", " ", "\n", "\u0000\u001f", "\u00a0", "\ufeff "])
    for (const sign of "=+-@")
      expect(csvCell(prefix + sign + '"x')).toBe(`"'${prefix}${sign}""x"`);
});

it("aligns 150,000 rows without spreading them onto the call stack", () => {
  const rows = Array<string[]>(150_000).fill(["x", "ok "]);
  rows[149_999] = ["\x1b", "last"];
  expect(table(rows)).toBe("x     ok\n".repeat(149_999) + "\\x1b  last");
});

it("skips parsing large runner output and preserves approval commands", () => {
  const rewrite = commandsFor(true);
  const large = JSON.stringify({ data: "x".repeat(4_000_000) });
  const approval = JSON.stringify({
    data: { confirmCommand: "crisper orgs create" },
  });
  const parse = vi.spyOn(JSON, "parse");
  try {
    const plain = rewrite(large);
    const command = rewrite('{"command":"crisper billing link"}');
    expect(parse).not.toHaveBeenCalled();
    expect(plain).toBe(large);
    expect(command).toBe('{"command":"npx crisperio billing link"}');
    expect(rewrite(approval)).toBe(approval);
  } finally {
    parse.mockRestore();
  }
});

it("shares a frozen fallback for missing records and preserves objects", () => {
  const empty = record(null);
  expect(record(undefined)).toBe(empty);
  expect(record(42)).toBe(empty);
  expect(Object.isFrozen(empty)).toBe(true);
  expect(record(first)).toBe(first);
});
