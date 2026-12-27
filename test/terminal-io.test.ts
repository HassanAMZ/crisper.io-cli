import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type Suggestion, readLine } from "../src/line-editor.js";
import { pick } from "../src/picker.js";
import { terminal } from "../src/prompt.js";

const HIDE = "\u001b[?25l";
const SHOW = "\u001b[?25h";
const UP = "\u001b[A";
const DOWN = "\u001b[B";

class FakeStdin extends EventEmitter {
  isTTY = true;
  raw = false;
  readableEnded = false;
  destroyed = false;
  setRawMode(on: boolean) {
    this.raw = on;
    return this;
  }
  setEncoding() {}
  resume() {}
  pause() {}
  type(chunk: string) {
    this.emit("data", chunk);
  }
}

/** Enough of a terminal to see what a person would: wraps late, scrolls. */
class Screen {
  lines: string[][] = [[]];
  row = 0;
  col = 0;
  constructor(
    public columns: number,
    readonly rows: number,
  ) {}
  private get top() {
    return Math.max(0, this.lines.length - this.rows);
  }
  private down() {
    this.row++;
    while (this.lines.length <= this.row) this.lines.push([]);
  }
  write(data: string) {
    for (const [token] of data.matchAll(/\u001b\[[?\d;]*[A-Za-z]|[^]/gu)) {
      if (token.startsWith("\u001b")) {
        // A count of 0 means 1, as in a real terminal.
        const n = Number(token.slice(2, -1)) || 1;
        const kind = token.at(-1);
        if (kind === "A") this.row = Math.max(this.top, this.row - n);
        else if (kind === "C")
          this.col = Math.min(this.columns - 1, this.col + n);
        else if (kind === "J") {
          this.col = Math.min(this.col, this.columns - 1);
          this.lines[this.row]!.length = Math.min(
            this.lines[this.row]!.length,
            this.col,
          );
          for (const line of this.lines.slice(this.row + 1)) line.length = 0;
        }
      } else if (token === "\r") this.col = 0;
      else if (token === "\n") {
        this.col = 0;
        this.down();
      } else {
        const wide = /[\u4e00-\u9fff]/.test(token);
        if (this.col + (wide ? 2 : 1) > this.columns) {
          this.col = 0;
          this.down();
        }
        const line = this.lines[this.row]!;
        while (line.length < this.col) line.push(" ");
        line[this.col++] = token;
        if (wide) line[this.col++] = "";
      }
    }
  }
  /** Rows with something on them, blanks at the ends dropped. */
  text() {
    const rows = this.lines.map((l) => l.join("").trimEnd());
    while (rows.at(-1) === "") rows.pop();
    return rows;
  }
}

let stdin: FakeStdin;
let writes: string[];
let screen: Screen;
const saved = {
  stdin: Object.getOwnPropertyDescriptor(process, "stdin")!,
  columns: Object.getOwnPropertyDescriptor(process.stderr, "columns"),
  rows: Object.getOwnPropertyDescriptor(process.stderr, "rows"),
};

function setSize(columns: number, rows: number) {
  screen = new Screen(columns, rows);
  for (const [key, value] of Object.entries({ columns, rows }))
    Object.defineProperty(process.stderr, key, { value, configurable: true });
}

beforeEach(() => {
  stdin = new FakeStdin();
  writes = [];
  Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
  setSize(80, 24);
  vi.stubEnv("NO_COLOR", "1");
  vi.spyOn(process.stderr, "write").mockImplementation((data) => {
    writes.push(String(data));
    screen.write(String(data));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Object.defineProperty(process, "stdin", saved.stdin);
  for (const key of ["columns", "rows"] as const) {
    const was = saved[key];
    if (was) Object.defineProperty(process.stderr, key, was);
    else Reflect.deleteProperty(process.stderr, key);
  }
});

const turn = () => new Promise((resolve) => setImmediate(resolve));
const bytes = () => Buffer.byteLength(writes.join(""));
const listeners = () =>
  ["data", "end", "error"].reduce((n, e) => n + stdin.listenerCount(e), 0) +
  process.listenerCount("SIGTERM") +
  process.listenerCount("SIGHUP");

const commands: Suggestion[] = [
  { command: "dns check", usage: "", description: "check the DNS records" },
  { command: "dns records", usage: "", description: "what to add" },
  { command: "sites list", usage: "", description: "every site" },
];

/** The rows a line fills when a terminal wraps it. */
function wrapped(text: string, columns: number) {
  const rows: string[] = [];
  for (let i = 0; i < text.length; i += columns)
    rows.push(text.slice(i, i + columns).trimEnd());
  return rows;
}

describe("the list on screen", () => {
  const choices = Array.from({ length: 5_000 }, (_, i) => ({
    label: `Org ${i}`,
    value: `org_${i}`,
  }));

  it("draws each key in one write and leaves nothing behind", async () => {
    const picked = pick("Which?", choices);
    for (let i = 0; i < 50; i++) stdin.type(DOWN);
    expect(writes).toHaveLength(51);
    expect(writes[0]!.startsWith(HIDE)).toBe(true);
    expect(screen.text()).toContain("❯ Org 50");
    stdin.type("\r");
    expect(await picked).toBe("org_50");
    expect(writes).toHaveLength(52);
    expect(writes.at(-1)!.endsWith(SHOW)).toBe(true);
    expect(screen.text()).toEqual([]);
    expect(stdin.raw).toBe(false);
  });
});

describe("the input line on screen", () => {
  it("draws a key at once, in one write", async () => {
    void readLine("> ", commands, []);
    stdin.type("d");
    expect(writes).toHaveLength(2);
    expect(screen.text()[0]).toBe("> d");
    expect(screen.text().join("\n")).toContain("❯ dns check");
    expect([screen.row, screen.col]).toEqual([0, 3]);
    await turn();
    expect(writes).toHaveLength(2);
    stdin.emit("end");
  });

  const paste = "abcdefghij".repeat(1_024);
  const chunks = paste.match(/.{1,64}/g)!;

  it("draws a paste arriving in one burst twice, not once per piece", async () => {
    const line = readLine("> ", commands, []);
    writes.length = 0;
    for (const chunk of chunks) stdin.type(chunk);
    await turn();
    expect(writes).toHaveLength(2);
    expect(bytes()).toBeLessThan(paste.length + 100);
    expect(screen.text()).toEqual(wrapped(`> ${paste}`, 80));
    stdin.type("\r");
    expect(await line).toBe(paste);
    expect(screen.text()).toEqual(wrapped(`> ${paste}`, 80));
  });

  it("writes a slow paste once over, however many pieces it comes in", async () => {
    const line = readLine("> ", commands, []);
    writes.length = 0;
    for (const chunk of chunks) {
      stdin.type(chunk);
      await turn();
    }
    expect(bytes()).toBeLessThan(paste.length * 1.2);
    expect(screen.text()).toEqual(wrapped(`> ${paste}`, 80));
    // Enter in the same burst as the last piece still shows all of it.
    stdin.type("X");
    stdin.type("Y");
    stdin.type("\r");
    expect(await line).toBe(`${paste}XY`);
    expect(screen.text()).toEqual(wrapped(`> ${paste}XY`, 80));
    const after = writes.length;
    await turn();
    expect(writes).toHaveLength(after);
  });

  it("puts the cursor on the next row when the text fills one exactly", async () => {
    setSize(20, 24);
    void readLine("> ", [{ ...commands[0]!, command: "x".repeat(30) }], []);
    stdin.type("x".repeat(18));
    expect(screen.text()[0]).toBe(`> ${"x".repeat(18)}`);
    expect(screen.text()[2]).toMatch(/^❯ x/);
    expect([screen.row, screen.col]).toEqual([1, 0]);
    expect(writes.join("")).not.toContain("\u001b[0C");
    await turn();
    stdin.type("x");
    expect(screen.text()[1]).toBe("x");
    expect([screen.row, screen.col]).toEqual([1, 1]);
    await turn();
    stdin.type("\u007f\u007f");
    expect(screen.text()[0]).toBe(`> ${"x".repeat(17)}`);
    expect([screen.row, screen.col]).toEqual([0, 19]);
    stdin.emit("end");
  });

  it("keeps wide characters whole at the right edge", async () => {
    setSize(11, 24);
    const line = readLine("> ", commands, []);
    for (const ch of "中文中文中文中文a中") {
      stdin.type(ch);
      await turn();
    }
    expect(screen.text()).toEqual(["> 中文中文", "中文中文a中"]);
    stdin.type("\r");
    expect(await line).toBe("中文中文中文中文a中");
    expect(screen.text()).toEqual(["> 中文中文", "中文中文a中"]);
  });

  it.each([7, 13, 20, 40])(
    "shows the same screen after any keys as drawing it afresh (%i columns)",
    async (columns) => {
      // Fixed seed, so a failure repeats.
      let seed = columns;
      const next = (n: number) =>
        ((seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0) % n);
      const keys = [
        ..."dns recordsx",
        "\u007f",
        "\u007f\u007f\u007f",
        "\u0017",
        "\u0015",
        "\t",
        "\u001b",
        UP,
        DOWN,
        "a longer pasted piece ",
      ];
      setSize(columns, 60);
      const history = ["sites list --json", "y".repeat(columns * 2 - 2)];
      const line = readLine("> ", commands, history);
      const typed: string[] = [];
      for (let i = 0; i < 250; i++) {
        typed.push(keys[next(keys.length)]!);
        stdin.type(typed.at(-1)!);
        if (next(2)) await turn();
      }
      await turn();
      const seen = { text: screen.text(), at: [screen.row, screen.col] };
      stdin.emit("end");
      await line;

      // The same keys in one chunk are drawn once, from an empty prompt.
      setSize(columns, 60);
      const fresh = readLine("> ", commands, history);
      stdin.type(typed.join(""));
      expect(seen).toEqual({
        text: screen.text(),
        at: [screen.row, screen.col],
      });
      stdin.emit("end");
      await fresh;
    },
  );
  it("does not erase prior output when editing wide chars at an exact column edge or after resize", async () => {
    setSize(6, 20);
    screen.write("PRIOR\n");
    const line = readLine("> ", [], []);
    stdin.type("中文");
    await turn();
    stdin.type("\u007f");
    await turn();
    stdin.type("\r");
    expect(await line).toBe("中");
    expect(screen.text()[0]).toBe("PRIOR");

    // Shrink terminal width mid-edit (18 -> 8) without reflow and without erasing prior line.
    setSize(18, 20);
    screen.write("KEEP\n");
    const line2 = readLine("> ", [], []);
    stdin.type("abcdefghij");
    await turn();
    screen.columns = 8;
    Object.defineProperty(process.stderr, "columns", {
      value: 8,
      configurable: true,
    });
    stdin.type("\u007f\r");
    expect(await line2).toBe("abcdefghi");
    expect(screen.text()[0]).toBe("KEEP");
  });

  it("drops an entire surrogate pair on backspace", async () => {
    setSize(40, 20);
    const line = readLine("> ", [], []);
    stdin.type("a😀\u007f\r");
    expect(await line).toBe("a");
  });
});

describe("the hidden prompt", () => {
  async function secret(...pieces: string[]) {
    const answer = terminal.secret("Token: ");
    for (const piece of pieces) stdin.type(piece);
    stdin.type("\r");
    return await answer;
  }

  it("takes only what was typed or pasted, not arrows or paste markers", async () => {
    expect(await secret("sec", UP, "\u001b[C", "\u001bOB", "ret")).toBe(
      "secret",
    );
    expect(await secret("\u001b[200~secret\u001b[201~")).toBe("secret");
    expect(await secret("\u001b[1;5Dsecret\u001b[3~")).toBe("secret");
    expect(await secret('{"a":["O[A",1]}')).toBe('{"a":["O[A",1]}');
    expect(writes.join("")).not.toContain("secret");
  });

  it("recognises a marker split between two pieces", async () => {
    const pasted = "\u001b[200~secret\u001b[201~";
    for (let i = 1; i < pasted.length; i++)
      expect(await secret(pasted.slice(0, i), pasted.slice(i))).toBe("secret");
    expect(await secret(...pasted)).toBe("secret");
  });

  it("keeps what follows a lone Esc keypress", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const answer = terminal.secret("Token: ");
    stdin.type("\u001b");
    now.mockReturnValue(2_000);
    stdin.type("Open[1]");
    stdin.type("\r");
    expect(await answer).toBe("Open[1]");
  });
});

describe("when the terminal goes away", () => {
  const reads = {
    pick: () => pick("Which?", [{ label: "One", value: "1" }]),
    readLine: () => readLine("> ", commands, []),
    secret: () =>
      terminal
        .secret("Token: ")
        .catch((error: { code: string }) =>
          error.code === "INTERRUPTED" ? null : error,
        ),
  };
  const endings: Record<string, () => void> = {
    end: () => stdin.emit("end"),
    error: () => stdin.emit("error", new Error("EIO")),
    SIGTERM: () => process.emit("SIGTERM", "SIGTERM"),
    SIGHUP: () => process.emit("SIGHUP", "SIGHUP"),
  };

  it.each(
    Object.keys(reads).flatMap((read) =>
      Object.keys(endings).map((ending) => [read, ending] as const),
    ),
  )("%s stops on %s and restores the terminal", async (read, ending) => {
    // Someone else listening means the signal isn't sent again to this process.
    const other = () => {};
    process.on("SIGTERM", other).on("SIGHUP", other);
    try {
      const before = listeners();
      const answer = reads[read as keyof typeof reads]();
      expect(stdin.raw).toBe(true);
      endings[ending]!();
      expect(await answer).toBeNull();
      expect(stdin.raw).toBe(false);
      expect(listeners()).toBe(before);
      const out = writes.join("");
      expect(out.lastIndexOf(SHOW)).toBeGreaterThanOrEqual(
        out.lastIndexOf(HIDE),
      );
    } finally {
      process.off("SIGTERM", other).off("SIGHUP", other);
    }
  });

  it("asks for the signal again when nobody else handles it", async () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const others = process.listeners("SIGTERM");
    process.removeAllListeners("SIGTERM");
    try {
      const answer = pick("Which?", [{ label: "One", value: "1" }]);
      process.emit("SIGTERM", "SIGTERM");
      expect(await answer).toBeNull();
      expect(kill).toHaveBeenCalledExactlyOnceWith(process.pid, "SIGTERM");
    } finally {
      for (const other of others) process.on("SIGTERM", other);
    }
  });

  it.each(Object.keys(reads))(
    "%s answers at once when input is already over",
    async (read) => {
      stdin.readableEnded = true;
      expect(await reads[read as keyof typeof reads]()).toBeNull();
      expect(stdin.raw).toBe(false);
    },
  );

  it("tolerates EIO on disconnected stderr during terminal-loss cleanup", async () => {
    const origWrite = process.stderr.write;
    const eio = Object.assign(new Error("write EIO"), { code: "EIO" });
    const answer = readLine("> ", [], []);
    (process.stderr as { write: unknown }).write = () => {
      throw eio;
    };
    try {
      stdin.emit("end");
      expect(await answer).toBeNull();
      expect(stdin.raw).toBe(false);
    } finally {
      (process.stderr as { write: unknown }).write = origWrite;
    }
  });

  it("keeps buffered CSI sequences across >100ms chunk delays and erases emoji cleanly in secret()", async () => {
    vi.useFakeTimers();
    try {
      const answer = terminal.secret("Token: ");
      stdin.type("\u001b[20");
      vi.advanceTimersByTime(150);
      stdin.type("0~sec😀\u007fret\u001b[201~\r");
      expect(await answer).toBe("secret");
    } finally {
      vi.useRealTimers();
    }
  });
});
