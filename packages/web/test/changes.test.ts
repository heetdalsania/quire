import { expect, it } from "vitest";
import { describeCounts, summarize, wordDiff } from "../src/changes.js";

it("changes whole words, never halves of them", () => {
  expect(wordDiff("Ship on Friday.", "Ship on Monday.")).toEqual([
    { kind: "same", text: "Ship on " }, { kind: "removed", text: "Friday" }, { kind: "added", text: "Monday" }, { kind: "same", text: "." },
  ]);
});

it("shows only the paragraphs that changed, and counts words", () => {
  const before = "# Plan\n\nFirst part stays.\n\nShip on Friday.\n\nLast part stays.\n";
  const after = "# Plan\n\nFirst part stays.\n\nShip on Monday with the team.\n\nLast part stays.\n";
  const summary = summarize(before, after);
  expect(summary.paragraphs).toHaveLength(1);
  expect(summary.paragraphs[0]!.map((p) => p.text).join("")).toBe("Ship on FridayMonday with the team.");
  expect(describeCounts(summary)).toBe("4 words added, 1 removed");
  const [[from, to]] = summary.insertions as [[number, number]];
  expect(after.slice(from, to)).toBe("Monday with the team");
});

it("says so when nothing but spacing moved", () => {
  expect(describeCounts(summarize("a b", "a  b"))).toBe("Only spacing or punctuation changed");
  expect(summarize("same", "same").paragraphs).toEqual([]);
});

it("keeps a long untouched stretch short", () => {
  const long = "word ".repeat(200);
  const summary = summarize(`${long}end.`, `${long}finish.`);
  expect(summary.paragraphs[0]![0]!.text.length).toBeLessThan(200);
  expect(summary.paragraphs[0]![0]!.text.startsWith("…")).toBe(true);
});
