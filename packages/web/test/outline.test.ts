import { expect, it } from "vitest";
import { headings, sectionAt } from "../src/outline.js";

it("lists headings, not lines that only look like them", () => {
  const text = "---\ntitle: x\n# not a heading\n---\n# Plan\n\n```sh\n# a comment\n```\n## Goals ##\n#hashtag\n### **Risks**\n";
  expect(headings(text).map((h) => [h.level, h.text, h.line])).toEqual([[1, "Plan", 5], [2, "Goals", 10], [3, "Risks", 12]]);
  const list = headings(text);
  expect(text.slice(list[1]!.from).startsWith("## Goals")).toBe(true);
  expect(sectionAt(list, 0)).toBe(-1);
  expect(sectionAt(list, list[1]!.from + 3)).toBe(1);
  expect(sectionAt(list, text.length)).toBe(2);
});
