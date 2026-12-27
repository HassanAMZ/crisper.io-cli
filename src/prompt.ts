import { createInterface } from "node:readline";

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
  /** Ask a question and return the trimmed answer. */
  ask(question: string): Promise<string>;
  /** Ask without echoing what is typed. */
  secret(question: string): Promise<string>;
  /** Read all of standard input (for `--token-stdin`). */
  stdin(): Promise<string>;
  /** Choose one from a list with the arrow keys; null when skipped. */
  choose(question: string, choices: Choice[]): Promise<string | null>;
};

/** What arrows, function keys and paste markers send: ESC [ … or ESC O …. */
const ESCAPES = /\u001b(?:\[\[?[0-?]*[ -/]*[@-~]?|O[0-9;]*[A-Za-z]?)/g;
/** One cut off by the end of a chunk; the rest follows at once. */
const PARTIAL_ESCAPE = /\u001b(?:\[\[?[0-?]*[ -/]*|O[0-9;]*)?$/;
const PARTIAL_MS = 100;

export const terminal: Prompter = {
  ask(question) {
    const rl = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    return new Promise((resolve, reject) => {
      let settled = false;
      // Ctrl-C or Ctrl-D closes readline without answering: that's a cancel.
      rl.once("close", () => {
        if (settled) return;
        settled = true;
        reject(
          new CliError("INTERRUPTED", "Cancelled.", { exit: EXIT.interrupted }),
        );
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
        if (result === null)
          reject(
            new CliError("INTERRUPTED", "Cancelled.", {
              exit: EXIT.interrupted,
            }),
          );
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
  async stdin() {
    if (process.stdin.isTTY)
      throw new CliError(
        "INVALID_ARGUMENT",
        "Stdin input needs the token or configuration JSON piped in.",
        {
          exit: EXIT.usage,
          next: "Pipe it, or omit the stdin option to use the hidden prompt.",
        },
      );
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8").trim();
  },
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
  const answer = await prompter.ask(`${question} Type yes to continue: `);
  if (answer.toLowerCase() !== "yes")
    throw new CliError("INVALID_ARGUMENT", "Nothing was changed.", {
      exit: EXIT.usage,
    });
}
