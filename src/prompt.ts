import { createInterface } from "node:readline";
import { type Readable } from "node:stream";

import { CliError, EXIT } from "./errors.js";
import { viaRunner } from "./invocation.js";
import { shellArg } from "./output.js";
import { type Choice, pick } from "./picker.js";
import { dropLastChar, readRaw, writeTerminal } from "./raw-input.js";

/**
 * Reading from the person at the terminal. Secrets are read with echo off and
 * never from a command-line flag, so they stay out of shell history and `ps`.
 */
export type Prompter = {
  /** Ask a question and return the trimmed answer; `signal` cancels it. */
  ask(question: string, signal?: AbortSignal): Promise<string>;
  /** Ask without echoing what is typed. */
  secret(question: string): Promise<string>;
  /** Read all of standard input (for `--token-stdin`), until `signal` aborts. */
  stdin(signal?: AbortSignal): Promise<string>;
  /** Choose one from a list with the arrow keys; null when skipped. */
  choose(question: string, choices: Choice[]): Promise<string | null>;
};

/** What arrows, function keys and paste markers send: ESC [ … or ESC O …. */
const ESCAPES = /\u001b(?:\[\[?[0-?]*[ -/]*[@-~]?|O[0-9;]*[A-Za-z]?)/g;
/** One cut off by the end of a chunk; the rest follows at once. */
const PARTIAL_ESCAPE = /\u001b(?:\[\[?[0-?]*[ -/]*|O[0-9;]*)?$/;
const PARTIAL_MS = 100;

const cancelled = () =>
  new CliError("INTERRUPTED", "Cancelled.", { exit: EXIT.interrupted });

/**
 * The most piped input read into memory. The commands have their own, much
 * smaller limits (24,000 characters at most); this only stops a wrong file or
 * an endless pipe before it fills memory.
 */
export const MAX_STDIN_BYTES = 256 * 1024;

/**
 * Read a piped stream to its end. Ctrl-C (`signal`) or too much input ends it
 * at once: the stream is paused and let go, so an open pipe can't keep the
 * process running.
 */
export function readStdin(
  stream: Readable & { isTTY?: boolean },
  signal?: AbortSignal,
  maxBytes = MAX_STDIN_BYTES,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (stream.isTTY)
      return reject(
        new CliError(
          "INVALID_ARGUMENT",
          "Stdin input needs the token or configuration JSON piped in.",
          {
            exit: EXIT.usage,
            next: "Pipe it, or omit the stdin option to use the hidden prompt.",
          },
        ),
      );
    if (signal?.aborted) return reject(cancelled());
    // Already read to the end: no event would ever come.
    if (stream.readableEnded) return resolve("");

    const chunks: Buffer[] = [];
    let size = 0;
    // Synchronous, so chunks already buffered aren't delivered after the end.
    const release = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", fail);
      stream.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
      stream.pause();
    };
    const fail = (error: Error, destroy = false) => {
      release();
      // Destroy the underlying pipe on cancel or overflow so its handle can't
      // keep Node alive while an upstream writer leaves the pipe open.
      if (destroy) stream.destroy();
      reject(error);
    };
    const onAbort = () => fail(cancelled(), true);
    const onData = (chunk: Buffer | string) => {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += bytes.length;
      if (size > maxBytes)
        return fail(
          new CliError("INVALID_ARGUMENT", "Piped input is too large.", {
            exit: EXIT.usage,
          }),
          true,
        );
      chunks.push(bytes);
    };
    const onEnd = () => {
      release();
      resolve(Buffer.concat(chunks).toString("utf8").trim());
    };
    // Closed without "end": what arrived may be cut short, so don't use it.
    const onClose = () =>
      fail(
        new CliError("INVALID_ARGUMENT", "Piped input stopped early.", {
          exit: EXIT.usage,
        }),
      );
    if (stream.destroyed) return onClose();

    signal?.addEventListener("abort", onAbort, { once: true });
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", fail);
    stream.on("close", onClose);
    stream.resume();
  });
}

export const terminal: Prompter = {
  ask(question, signal) {
    if (signal?.aborted) return Promise.reject(cancelled());
    const rl = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    return new Promise((resolve, reject) => {
      let settled = false;
      // A SIGINT sent from outside never reaches readline, only the signal.
      const abort = () => rl.close();
      signal?.addEventListener("abort", abort, { once: true });
      // Ctrl-C or Ctrl-D closes readline without answering: that's a cancel.
      rl.once("close", () => {
        signal?.removeEventListener("abort", abort);
        if (settled) return;
        settled = true;
        reject(cancelled());
      });
      rl.once("SIGINT", () => rl.close());
      rl.question(question, (answer) => {
        settled = true;
        rl.close();
        resolve(answer.trim());
      });
    });
  },
  secret(question) {
    return new Promise((resolve, reject) => {
      const input = process.stdin;
      if (!input.isTTY) {
        reject(
          new CliError(
            "INVALID_ARGUMENT",
            "No terminal to type the token into.",
            {
              exit: EXIT.usage,
              next: "Pipe it instead: `… | crisper integrations connect … --token-stdin`.",
            },
          ),
        );
        return;
      }
      process.stderr.write(question);
      let value = "";
      let partial = "";
      let partialAt = 0;
      const done = (result: string | null, disconnected = false) => {
        // Leave raw mode before writing the trailing newline so tcsetattr(TCSADRAIN)
        // never blocks on an un-drained PTY output buffer.
        release();
        writeTerminal(process.stderr, "\n", disconnected);
        if (result === null) reject(cancelled());
        else resolve(result.trim());
      };
      const onData = (chunk: string) => {
        // A lone Esc keypress expires after PARTIAL_MS, but an already-started
        // CSI/SS3 sequence (`ESC[` or `ESCO`) stays buffered across slow chunks.
        const keepPartial =
          partial.length >= 2 || Date.now() - partialAt < PARTIAL_MS;
        let text = keepPartial ? partial + chunk : chunk;
        partial = PARTIAL_ESCAPE.exec(text)?.[0] ?? "";
        partialAt = Date.now();
        text = text.slice(0, text.length - partial.length);
        for (const ch of text.replace(ESCAPES, "")) {
          if (ch === "\r" || ch === "\n") return done(value);
          // Ctrl-C or Ctrl-D cancels.
          if (ch === "\u0003" || ch === "\u0004") return done(null);
          if (ch === "\u007f" || ch === "\b") value = dropLastChar(value);
          else if (ch >= " ") value += ch;
        }
      };
      const release = readRaw(input, onData, () => done(null, true));
    });
  },
  stdin: (signal) => readStdin(process.stdin, signal),
  choose: pick,
};

/**
 * A change needs a typed yes, or `--yes` when no one is at the keyboard.
 * Without either, nothing is changed and the command exits 2.
 */
export async function confirm(
  prompter: Prompter,
  interactive: boolean,
  yes: boolean,
  question: string,
  protocol: { changes: string[]; argv: string[] },
  signal?: AbortSignal,
): Promise<void> {
  if (yes) return;
  if (!interactive) {
    // Insert before `--`, if present, so --yes remains an option on replay.
    const argv = [...protocol.argv];
    const end = argv.indexOf("--");
    argv.splice(end === -1 ? argv.length : end, 0, "--yes");
    const error = new CliError(
      "CONFIRMATION_REQUIRED",
      "This change needs approval. Nothing was changed.",
      {
        exit: EXIT.usage,
        next: "Show the changes to the person, then run the confirmCommand.",
      },
    );
    error.data = {
      changes: protocol.changes,
      // Started with npx there is no `crisper` command to replay with.
      confirmCommand: `${viaRunner() ? "npx crisperio" : "crisper"} ${argv.map(shellArg).join(" ")}`,
    };
    throw error;
  }
  const answer = await prompter.ask(
    `${question} Type yes to continue: `,
    signal,
  );
  if (answer.toLowerCase() !== "yes")
    throw new CliError("INVALID_ARGUMENT", "Nothing was changed.", {
      exit: EXIT.usage,
    });
}
