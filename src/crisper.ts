#!/usr/bin/env node
import { VERSION } from "./version.js";

// A downstream reader (e.g. head) can finish before we do; preserve the real exit code.
process.stdout.on("error", (error) => {
  if (error.code === "EPIPE") return;
  throw error;
});

const argv = process.argv.slice(2);
const versionFlags = ["--version", "-V", "--json", "--no-color", "--timing"];
if (
  (argv.includes("--version") || argv.includes("-V")) &&
  argv.every((arg) => versionFlags.includes(arg))
) {
  if (argv.includes("--json")) {
    const { versionJson } = await import("./output.js");
    console.log(versionJson(VERSION));
  } else console.log(VERSION);
} else if (argv.length === 0 && process.stdin.isTTY && process.stderr.isTTY) {
  const { shell } = await import("./shell.js");
  process.exitCode = await shell();
} else {
  const { EXIT } = await import("./errors.js");
  const SIGNALS = [
    ["SIGINT", EXIT.interrupted],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const;
  const abort = new AbortController();
  const handlers = SIGNALS.map(([sig, exit]) => {
    const onSignal = () => {
      abort.abort();
      process.exitCode = exit;
    };
    process.once(sig, onSignal);
    return [sig, onSignal] as const;
  });

  try {
    const { createProgram } = await import("./cli.js");
    const { run } = createProgram({ signal: abort.signal });
    const code = await run(argv);
    if (process.exitCode === undefined || process.exitCode === EXIT.ok)
      process.exitCode = code;
  } finally {
    for (const [sig, onSignal] of handlers) process.off(sig, onSignal);
  }
}
