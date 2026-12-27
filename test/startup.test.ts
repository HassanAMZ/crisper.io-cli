import { afterEach, expect, it, vi } from "vitest";

import { envelope, safeJson } from "../src/output.js";
import { VERSION } from "../src/version.js";

// Re-evaluate the bin without a build step, just as CI does before tsc.
vi.mock("../src/cli.js", () => {
  throw new Error("Version loaded Commander");
});
vi.mock("../src/shell.js", () => {
  throw new Error("Version loaded the shell");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([
  ["--version"],
  ["-V"],
  ["--version", "--json"],
  ["--no-color", "--json", "-V", "--timing"],
])("prints the version without loading the CLI (%s)", async (...flags) => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubGlobal("process", {
    ...process,
    argv: ["node", "crisper", ...flags],
    stdout: { on: vi.fn() },
  });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await import("../src/crisper.js");
  const expected = flags.includes("--json")
    ? safeJson(
        envelope(
          "version",
          { origin: "" },
          { ok: true, data: { version: VERSION } },
        ),
      )
    : VERSION;
  expect(log.mock.calls).toEqual([[expected]]);
});

it("ignores stdout EPIPE without overriding the process exit code", async () => {
  vi.resetModules();
  const listeners: Record<string, (err: NodeJS.ErrnoException) => void> = {};
  const exit = vi.fn();
  vi.stubGlobal("process", {
    ...process,
    argv: ["node", "crisper", "--version"],
    exit,
    stdout: {
      on: (event: string, fn: (err: NodeJS.ErrnoException) => void) => {
        listeners[event] = fn;
      },
    },
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  await import("../src/crisper.js");
  const epipe: NodeJS.ErrnoException = Object.assign(new Error("broken pipe"), {
    code: "EPIPE",
  });
  expect(() => listeners.error?.(epipe)).not.toThrow();
  expect(exit).not.toHaveBeenCalled();
  const other: NodeJS.ErrnoException = Object.assign(new Error("boom"), {
    code: "EIO",
  });
  expect(() => listeners.error?.(other)).toThrow("boom");
});
