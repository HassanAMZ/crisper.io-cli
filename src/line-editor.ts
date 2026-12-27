import { cut, dropLastChar, readRaw, writeTerminal } from "./raw-input.js";

/**
 * The interactive prompt's input line. As you type, the commands that match
 * appear underneath: ↑/↓ pick one, Tab fills it in, Enter runs it. With no
 * suggestion showing, ↑/↓ walk back through earlier lines. The state and the
 * drawing are plain functions; `readLine` wires them to a raw-mode terminal.
 */
export type Suggestion = {
  /** What gets typed: "sites list". */
  command: string;
  /** Shown after it: "<domain> --type <platform>". */
  usage: string;
  description: string;
};

export type EditorState = {
  text: string;
  selected: number;
  /** Esc hides suggestions until the next keystroke. */
  hidden: boolean;
  /** Position in history while walking it; -1 when editing a new line. */
  historyAt: number;
};

export type EditorKey =
  | "up"
  | "down"
  | "tab"
  | "enter"
  | "escape"
  | "erase"
  | "eraseWord"
  | "clear"
  | "interrupt"
  | "eof"
  | { text: string };

/** Suggestions shown at once. */
export const MAX_SUGGESTIONS = 6;

export function editorKeys(chunk: string): EditorKey[] {
  const keys: EditorKey[] = [];
  for (let i = 0; i < chunk.length; i++) {
    const ch = chunk[i]!;
    if (ch === "\u001b") {
      const next = chunk[i + 1];
      if (next === "[" || next === "O") {
        let end = i + 2;
        while (end < chunk.length && !/[A-Za-z~]/.test(chunk[end]!)) end++;
        if (chunk[end] === "A") keys.push("up");
        else if (chunk[end] === "B") keys.push("down");
        i = end;
      } else keys.push("escape");
    } else if (ch === "\r" || ch === "\n") keys.push("enter");
    else if (ch === "\t") keys.push("tab");
    else if (ch === "\u007f" || ch === "\b") keys.push("erase");
    else if (ch === "\u0017") keys.push("eraseWord");
    else if (ch === "\u0015") keys.push("clear");
    else if (ch === "\u0003") keys.push("interrupt");
    else if (ch === "\u0004") keys.push("eof");
    else if (ch >= " ") {
      const last = keys.at(-1);
      // Typed or pasted text arrives together; keep it as one key.
      if (last && typeof last === "object") last.text += ch;
      else keys.push({ text: ch });
    }
  }
  return keys;
}

type Index = {
  descriptions: string[];
  /** Longest command or description: nothing longer can match. */
  longest: number;
  lastText: string;
  lastResult: Suggestion[];
};

/** Lowercased descriptions and the last answer, per list of commands. */
const indexes = new WeakMap<Suggestion[], Index>();

/**
 * Commands matching what's typed: those starting with it first, then those
 * containing it, then those whose description mentions it. Nothing once the
 * line goes past a command into its arguments. The last answer is kept (a key
 * and its redraw ask for the same one), so don't edit `all` in place.
 */
export function suggest(text: string, all: Suggestion[]): Suggestion[] {
  let index = indexes.get(all);
  if (index?.descriptions.length !== all.length) {
    const descriptions = all.map((s) => s.description.toLowerCase());
    let longest = 0;
    for (const [i, s] of all.entries())
      longest = Math.max(longest, s.command.length, descriptions[i]!.length);
    index = { descriptions, longest, lastText: "", lastResult: [] };
    indexes.set(all, index);
  }
  if (text !== index.lastText) {
    index.lastResult = search(text, all, index);
    index.lastText = text;
  }
  return index.lastResult;
}

function search(text: string, all: Suggestion[], index: Index): Suggestion[] {
  const typed = text.trimStart().toLowerCase().replace(/\s+/g, " ");
  const trimmed = typed.trimEnd();
  if (!trimmed || trimmed.length > index.longest) return [];
  const starts: Suggestion[] = [];
  const contains: Suggestion[] = [];
  const described: Suggestion[] = [];
  for (const [i, s] of all.entries()) {
    const { command } = s;
    if (typed.startsWith(command) && typed[command.length] === " ") return [];
    if (command.startsWith(typed)) starts.push(s);
    else if (trimmed.length >= 2 && command.includes(trimmed)) contains.push(s);
    else if (trimmed.length >= 3 && index.descriptions[i]!.includes(trimmed))
      described.push(s);
  }
  const found = [...starts, ...contains, ...described];
  // A finished command needs no list under it.
  if (found.length === 1 && found[0]!.command === trimmed) return [];
  return found;
}

/**
 * What Ctrl-W leaves: `text.replace(/\S+\s*$/, "")`, read from the end. With
 * another word after a long pasted one, the regex retries from every character
 * of the long one, which takes seconds. `trimEnd` and `\s` agree on whitespace.
 */
function dropLastWord(text: string): string {
  let at = text.trimEnd().length;
  // Only spaces: there is no word to drop, so they stay.
  if (at === 0) return text;
  while (at > 0 && !/\s/.test(text[at - 1]!)) at--;
  return text.slice(0, at);
}

export type EditorResult = { state: EditorState; submit?: string | null };

export function edit(
  state: EditorState,
  key: EditorKey,
  all: Suggestion[],
  history: string[],
): EditorResult {
  // Only the keys that act on the list look it up; typing never does.
  const shown = () => (state.hidden ? [] : suggest(state.text, all));
  const typing = (text: string): EditorResult => ({
    state: { text, selected: 0, hidden: false, historyAt: -1 },
  });
  if (typeof key === "object") return typing(state.text + key.text);
  switch (key) {
    case "erase":
      return typing(dropLastChar(state.text));
    case "eraseWord":
      return typing(dropLastWord(state.text));
    case "clear":
      return typing("");
    case "escape":
      return { state: { ...state, hidden: true } };
    case "interrupt":
      // On a half-typed line Ctrl-C clears it; on an empty one it's a leave.
      return state.text ? typing("") : { state, submit: "\u0003" };
    case "eof":
      return state.text ? { state } : { state, submit: null };
    case "tab": {
      const pick = shown()[state.selected];
      return pick ? typing(`${pick.command} `) : { state };
    }
    case "enter": {
      const pick = shown()[state.selected];
      return { state, submit: pick ? pick.command : state.text };
    }
    case "up":
    case "down": {
      const count = shown().length;
      if (count > 0) {
        const delta = key === "up" ? -1 : 1;
        const selected = (state.selected + delta + count) % count;
        return { state: { ...state, selected } };
      }
      // No list showing: walk the history, newest first.
      const at =
        key === "up"
          ? Math.min(state.historyAt + 1, history.length - 1)
          : state.historyAt - 1;
      if (at < 0)
        return {
          state: { text: "", selected: 0, hidden: true, historyAt: -1 },
        };
      return {
        state: {
          text: history[at] ?? "",
          selected: 0,
          hidden: true,
          historyAt: at,
        },
      };
    }
  }
}

/** The lines under the input: the matching commands, the chosen one marked. */
export function suggestionLines(
  state: EditorState,
  all: Suggestion[],
  columns = 80,
): string[] {
  if (state.hidden) return [];
  if (!state.text.trim())
    return [
      cut(
        "  Type to see matching commands · Enter for a menu of everything",
        columns - 1,
      ),
    ];
  const shown = suggest(state.text, all);
  if (shown.length === 0) return [];
  const first = Math.min(
    Math.max(0, state.selected - MAX_SUGGESTIONS + 1),
    Math.max(0, shown.length - MAX_SUGGESTIONS),
  );
  const rows = shown.slice(first, first + MAX_SUGGESTIONS);
  const names = rows.map((s) => `${s.command} ${s.usage}`.trim());
  let width = 0;
  for (const name of names) width = Math.max(width, name.length);
  const lines = rows.map(
    (s, i) =>
      `${first + i === state.selected ? "❯" : " "} ${names[i]!.padEnd(width)}  ${s.description}`,
  );
  if (shown.length > rows.length)
    lines.push(`  ${shown.length - rows.length} more · keep typing to narrow`);
  lines.push("  ↑/↓ choose · Tab fill in · Enter run · Esc hide");
  return lines.map((line) => cut(line, columns - 1));
}

/** Only characters every terminal draws one column wide. */
const PLAIN =
  /^[ -~\u00a0-\u00ac\u00ae-\u02ff\u0370-\u0482\u048a-\u052f\u2010-\u2027\u2030-\u205e]*$/;
const NO_WIDTH = /[\p{Mn}\p{Me}\p{Cf}\p{Cc}]/u;
const TWO_WIDE =
  /[\p{Emoji_Presentation}\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]/u;

/**
 * Where the cursor ends up after writing `text` from cell `at`, counting
 * cells left to right and on through the wrapped rows.
 */
function advance(at: number, text: string, columns: number): number {
  if (PLAIN.test(text)) return at + text.length;
  for (const ch of text) {
    if (NO_WIDTH.test(ch)) continue;
    if (TWO_WIDE.test(ch)) {
      // It doesn't fit in the last column, so the terminal wraps first.
      if (at % columns === columns - 1) at++;
      at += 2;
    } else at++;
  }
  return at;
}

/** Up `rows`, then to `column`. ANSI reads a count of 0 as 1, so skip those. */
const move = (rows: number, column: number) =>
  `${rows > 0 ? `\u001b[${rows}A` : ""}\r${column > 0 ? `\u001b[${column}C` : ""}`;

const dim = (text: string) => `\u001b[2m${text}\u001b[22m`;

/**
 * Read one line with live suggestions. Resolves with the line, "\u0003" for
 * Ctrl-C on an empty line, or null for Ctrl-D.
 */
export function readLine(
  prompt: string,
  all: Suggestion[],
  history: string[],
  prefill = "",
): Promise<string | null> {
  const input = process.stdin;
  const output = process.stderr;
  const color = !process.env.NO_COLOR;
  return new Promise((resolve) => {
    let state: EditorState = {
      text: prefill,
      selected: 0,
      hidden: false,
      historyAt: -1,
    };
    // What's on screen. The cursor is always left at the end of the text.
    let drawn = {
      text: "",
      at: 0,
      /** Physical cursor row from the last draw (independent of later resize or pending-wrap edge). */
      cursorRow: 0,
      columns: 0,
      /** Rows under the text. */
      below: 0,
      /** Whether `at` is certain, whatever the terminal. */
      plain: true,
      /** Whether the text fills its last row and the cursor is on a new one. */
      newRow: false,
    };

    /**
     * What to write so the screen shows the prompt, `text` and `lines` under
     * it. Text already there stays, so a paste arriving in pieces costs its
     * own length rather than the whole line again for every piece.
     */
    const render = (text: string, lines: string[]): string => {
      const columns = output.columns || 80;
      const row = (at: number) => Math.floor(at / columns);
      const promptEnd = advance(0, prompt, columns);
      const plain = PLAIN.test(prompt) && PLAIN.test(text);
      const kept = text.startsWith(drawn.text)
        ? drawn.text
        : drawn.text.startsWith(text)
          ? text
          : "";
      const from =
        kept === drawn.text ? drawn.at : advance(promptEnd, kept, columns);
      const up = drawn.cursorRow - row(from);
      // With nothing under the text the cursor hasn't moved since writing it,
      // so more can follow without knowing where that is.
      const inPlace = kept === drawn.text && drawn.below === 0 && !drawn.newRow;
      // Start over from the prompt when nothing is drawn yet, after a resize,
      // or when `from` is uncertain or scrolled off the top.
      const over =
        drawn.columns !== columns ||
        (!inPlace &&
          (!plain || !drawn.plain || up >= (output.rows || 24) - drawn.below));
      const added = over ? prompt + text : text.slice(kept.length);
      const at = advance(over ? 0 : from, added, columns);
      let out = over
        ? `${move(drawn.cursorRow, 0)}\u001b[J${added}`
        : inPlace
          ? added
          : `${from === drawn.at ? "" : move(up, from % columns)}\u001b[J${added}`;
      // Terminals wait at the right edge until the next character; a space
      // moves on, so the cursor is where `at` says. Not needed twice.
      const newRow =
        at > 0 && at % columns === 0 && (plain || lines.length > 0);
      if (newRow) out += " \r";
      if (lines.length)
        out += `\n${lines.map((l) => (color ? dim(l) : l)).join("\n")}${move(lines.length, at % columns)}`;
      // When text ends at an exact column boundary without forcing a wrap,
      // the terminal keeps the physical cursor on the previous row's right margin.
      const cursorRow =
        at > 0 && at % columns === 0 && !newRow
          ? at / columns - 1
          : Math.floor(at / columns);
      drawn = {
        text,
        at,
        cursorRow,
        columns,
        below: lines.length,
        plain,
        newRow,
      };
      return out;
    };
    const draw = () => {
      const lines = suggestionLines(state, all, output.columns || 80);
      output.write(render(state.text, lines));
    };

    // The first key of a burst is drawn at once; the rest of it together.
    let burst: NodeJS.Immediate | undefined;
    let stale = false;
    const redraw = () => {
      if (burst) {
        stale = true;
        return;
      }
      draw();
      burst = setImmediate(() => {
        burst = undefined;
        if (stale) draw();
        stale = false;
      });
    };

    const finish = (value: string | null, disconnected = false) => {
      if (burst) clearImmediate(burst);
      // Leave raw mode before final write so tcsetattr(TCSADRAIN) never stalls on a slow PTY.
      release();
      // Leave the typed line on screen, drop the suggestions under it.
      const line = render(
        value && value !== "\u0003" ? value : state.text,
        [],
      );
      writeTerminal(output, drawn.newRow ? line : `${line}\n`, disconnected);
      resolve(value);
    };
    const onData = (chunk: string) => {
      for (const key of editorKeys(chunk)) {
        const next = edit(state, key, all, history);
        state = next.state;
        if (next.submit !== undefined) return finish(next.submit);
      }
      redraw();
    };
    const release = readRaw(input, onData, () => finish(null, true));
    draw();
  });
}
