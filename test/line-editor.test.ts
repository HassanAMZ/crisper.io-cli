import { describe, expect, it } from "vitest";

import { createProgram } from "../src/cli.js";
import {
  type EditorState,
  edit,
  editorKeys,
  suggest,
  suggestionLines,
} from "../src/line-editor.js";
import { suggestionsFor } from "../src/shell.js";

const all = suggestionsFor(createProgram().program);
const fresh: EditorState = {
  text: "",
  selected: 0,
  hidden: false,
  historyAt: -1,
};

function type(input: string, history: string[] = [], state = fresh) {
  for (const key of editorKeys(input)) {
    const next = edit(state, key, all, history);
    if (next.submit !== undefined) return { submitted: next.submit, state };
    state = next.state;
  }
  return { submitted: undefined, state };
}

describe("suggestions while typing", () => {
  it("knows every command, with what each one needs", () => {
    const names = all.map((s) => s.command);
    expect(names).toContain("sites status");
    expect(names).toContain("dns check");
    expect(names).not.toContain("sites");
    expect(all.find((s) => s.command === "sites add")?.usage).toBe(
      "<domain> --type <platform>",
    );
  });

  it("shows commands that start with, contain, or are described by what's typed", () => {
    expect(suggest("dn", all).map((s) => s.command)).toEqual([
      "dns records",
      "dns check",
    ]);
    expect(suggest("status", all).map((s) => s.command)).toContain(
      "sites status",
    );
    // Past a command into its arguments, or a finished command: no list.
    expect(suggest("sites list --json", all)).toEqual([]);
    expect(suggest("sites list", all)).toEqual([]);
    expect(suggest("", all)).toEqual([]);
  });

  it("answers as the plain definition does, for every command and description", () => {
    /** The rule written out, one pass per kind of match. */
    const expected = (text: string) => {
      const typed = text.trimStart().toLowerCase().replace(/\s+/g, " ");
      const word = typed.trim();
      if (!typed || all.some((s) => typed.startsWith(`${s.command} `)))
        return [];
      const starts = all.filter((s) => s.command.startsWith(typed));
      const contains = all.filter(
        (s) =>
          !starts.includes(s) && word.length >= 2 && s.command.includes(word),
      );
      const described = all.filter(
        (s) =>
          !starts.includes(s) &&
          !contains.includes(s) &&
          word.length >= 3 &&
          s.description.toLowerCase().includes(word),
      );
      const found = [...starts, ...contains, ...described];
      return found.length === 1 && found[0]!.command === word ? [] : found;
    };
    const texts = new Set(["  DNS   re", "s ", "in ", "x".repeat(10_240)]);
    for (const s of all)
      for (const from of [s.command, s.description]) {
        for (let n = 1; n <= from.length; n++) texts.add(from.slice(0, n));
        for (const word of from.split(" ")) texts.add(word.toUpperCase());
        texts.add(` ${from} `).add(`${from} x`);
      }
    // Counted here: an assertion for each of thousands of texts is slow.
    const wrong = [...texts].filter((text) => {
      const got = suggest(text, all);
      const want = expected(text);
      return got.length !== want.length || got.some((s, i) => s !== want[i]);
    });
    expect(wrong).toEqual([]);
  });

  it("reads each description once, and nothing at all while typing", () => {
    let reads = 0;
    const list = all.map((s) => ({
      ...s,
      get description() {
        reads++;
        return s.description;
      },
    }));
    let state = fresh;
    for (const ch of "conversion events")
      state = edit(state, { text: ch }, list, []).state;
    expect(reads).toBe(0);
    for (let n = 1; n <= state.text.length; n++)
      suggest(state.text.slice(0, n), list);
    expect(reads).toBe(list.length);
    // The key and its redraw share one answer.
    expect(suggest("events", list)).toBe(suggest("events", list));
  });

  it("↓ then Enter runs the chosen suggestion; Tab fills it in", () => {
    expect(type("dns\u001b[B\r").submitted).toBe("dns check");
    expect(type("dns\r").submitted).toBe("dns records");
    expect(type("dns\t").state.text).toBe("dns records ");
    // Esc hides the list, so Enter sends exactly what was typed.
    expect(type("dns\u001b\r").submitted).toBe("dns");
  });

  it("↑ walks history when no list is showing; Ctrl-C clears, then leaves", () => {
    expect(type("\u001b[A\r", ["sites list", "auth status"]).submitted).toBe(
      "sites list",
    );
    expect(
      type("\u001b[A\u001b[A\r", ["sites list", "auth status"]).submitted,
    ).toBe("auth status");
    expect(type("sit\u0003").state.text).toBe("");
    expect(type("\u0003").submitted).toBe("\u0003");
    expect(type("\u0004").submitted).toBeNull();
    expect(type("sites lisx\u007ft\r").submitted).toBe("sites list");
  });

  it("Ctrl-W drops the last word exactly as the plain regex does", () => {
    const erase = (text: string) =>
      edit({ ...fresh, text }, "eraseWord", all, []).state.text;
    const plain = (text: string) => text.replace(/\S+\s*$/, "");
    expect(erase("sites add example.com  ")).toBe("sites add ");
    expect(erase("word")).toBe("");
    expect(erase("")).toBe("");
    expect(erase(" \t ")).toBe(" \t ");
    // Every mix of up to four of these: words, spaces, emoji, half an emoji.
    const parts = [
      ..."a \t\n\r\u00a0\u2003\u2028\u3000\ufeff\u200b\u00e9",
      "\u{1f600}",
      "\ud83d",
      "\ude00",
    ];
    const texts = [""];
    for (let from = 0, n = 0; n < 4; n++) {
      const to = texts.length;
      for (; from < to; from++)
        for (const part of parts) texts.push(texts[from]! + part);
    }
    // And every code unit there is, before, inside and after a word.
    for (let code = 0; code <= 0xffff; code++) {
      const ch = String.fromCharCode(code);
      texts.push(ch, `a${ch}`, `a b${ch}c`);
    }
    const wrong = texts.filter((text) => erase(text) !== plain(text));
    expect(wrong).toEqual([]);
  });

  it("Ctrl-W is instant on a line with a huge pasted word", () => {
    const huge = `sites add ${"x".repeat(40_000)}`;
    // The slow one for the regex (two seconds): a word after the huge one.
    let state: EditorState = { ...fresh, text: `${huge} --json` };
    const started = performance.now();
    state = type("\u0017", [], state).state;
    expect(state.text).toBe(`${huge} `);
    state = type("\u0017", [], state).state;
    expect(state.text).toBe("sites add ");
    expect(performance.now() - started).toBeLessThan(250);
  });

  it("draws at most six rows, the chosen one marked, cut to the width", () => {
    const lines = suggestionLines({ ...fresh, text: "s" }, all, 60);
    expect(lines.filter((l) => l.startsWith("❯"))).toHaveLength(1);
    const rows = lines.filter(
      (l) => /^[❯ ] \S/.test(l) && !l.includes("↑/↓") && !l.includes("more"),
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(6);
    // A long list says how many more there are.
    const many = suggestionLines({ ...fresh, text: "in" }, all);
    if (suggest("in", all).length > 6) expect(many.at(-2)).toContain("more");
    for (const line of lines) expect([...line].length).toBeLessThan(60);
    expect(suggestionLines(fresh, all)[0]).toContain("Type to see");
  });
});
