import { describe, expect, it } from "vitest";

import {
  type PickerState,
  VISIBLE_ROWS,
  frame,
  keysOf,
  step,
  visible,
} from "../src/picker.js";

const choices = ["Sol Livio", "Herb", "Scaled Ai", "Loopsy"].map((label) => ({
  label,
  value: `org_${label}`,
}));
const start: PickerState = { cursor: 0, filter: "" };

function press(input: string, state = start) {
  for (const key of keysOf(input)) {
    const next = step(state, key, choices);
    if (next.done !== undefined) return next.done;
    state = next.state;
  }
  return state;
}

describe("picker", () => {
  it("reads arrows in both terminal modes, Enter, Space, Esc and Ctrl-C", () => {
    expect(keysOf("\u001b[A\u001bOB\r \u001b\u0003")).toEqual([
      "up",
      "down",
      "choose",
      "choose",
      "skip",
      "cancel",
    ]);
    // Other escape sequences (here: right arrow, delete) are ignored.
    expect(keysOf("\u001b[C\u001b[3~")).toEqual([]);
  });

  it("moves with the arrows, wrapping at both ends, and chooses", () => {
    expect(press("\u001b[B\u001b[B\r")).toBe("org_Scaled Ai");
    expect(press("\u001b[A ")).toBe("org_Loopsy");
    expect(press("\u001b[B\u001b")).toBeNull();
  });

  it("typing filters the list; Enter takes the first match", () => {
    expect(press("loo\r")).toBe("org_Loopsy");
    expect(press("HERB\r")).toBe("org_Herb");
    expect(press("zzz\r")).toEqual({ cursor: 0, filter: "zzz" });
    expect(press("zzz\u007f\u007f\u007fsol\r")).toBe("org_Sol Livio");
  });

  it("shows ten rows at a time around the cursor, cut to the terminal width", () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      label: `Org ${i + 1}`,
      value: `org_${i + 1}`,
    }));
    const top = frame("Which?", start, many);
    expect(top.filter((l) => /Org \d/.test(l))).toHaveLength(VISIBLE_ROWS);
    expect(top).toContain("❯ Org 1");
    expect(top.at(-1)).toContain("1–10 of 25");
    const low = frame("Which?", { cursor: 14, filter: "" }, many);
    expect(low).toContain("❯ Org 15");
    expect(low.at(-1)).toContain("6–15 of 25");
    for (const line of frame("Which?", start, many, 12))
      expect([...line].length).toBeLessThan(12);
  });

  it("keeps typed or pasted text together, Space still choosing", () => {
    expect(keysOf("sol livio\u007fx")).toEqual([
      { text: "sol" },
      "choose",
      { text: "livio" },
      "erase",
      { text: "x" },
    ]);
    expect(keysOf("\u001b[200~héllo😀\u001b[201~")).toEqual([
      { text: "héllo😀" },
    ]);
  });

  it("reads each label once, however many keys and frames follow", () => {
    let reads = 0;
    const many = Array.from({ length: 5_000 }, (_, i) => ({
      get label() {
        reads++;
        return `Org ${i}`;
      },
      value: `org_${i}`,
    }));
    let state: PickerState = { cursor: 0, filter: "" };
    for (const input of ["ORG 4", ...Array<string>(50).fill("\u001b[B")])
      for (const key of keysOf(input)) {
        // "ORG 4" has a space, which would choose: type it as text instead.
        const next = step(state, key === "choose" ? { text: " " } : key, many);
        state = next.state;
        frame("Which?", state, many);
      }
    expect(state).toEqual({ cursor: 50, filter: "ORG 4" });
    expect(step(state, "choose", many).done).toBe("org_439");
    // Once for the search, then only the ten rows on screen.
    expect(reads).toBeLessThan(5_000 + 60 * VISIBLE_ROWS);

    reads = 0;
    const paste = "x".repeat(5_120);
    for (const key of keysOf(paste)) state = step(state, key, many).state;
    expect(state).toEqual({ cursor: 0, filter: `ORG 4${paste}` });
    expect(reads).toBe(0);
    expect(frame("Which?", state, many)).toContain("  (nothing matches)");
  });

  it("searches again when the list grows or the search changes", () => {
    const list = [{ label: "Sol", value: "1" }];
    expect(visible(list, "s")).toHaveLength(1);
    list.push({ label: "Solo", value: "2" });
    expect(visible(list, "s")).toHaveLength(2);
    expect(visible(list, "solo")).toHaveLength(1);
    expect(visible(list, "")).toBe(list);
  });

  it("cuts at whole characters", () => {
    const line = frame("😀".repeat(20), start, choices, 11)[0];
    expect(line).toBe("😀".repeat(10));
  });
});
