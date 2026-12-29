import { expect, it } from "vitest";
import { lockChoices } from "../src/agent-limits.js";

const markdown = "# Plan\n\n## Rules\n\n### Child\n\n## Notes\n\n```\n# comment\n```\n";
const summary = (text: string, locks: string[]) =>
  lockChoices(text, locks).map((c) => `${c.heading}${c.locked ? " locked" : ""}${c.by ? ` by ${c.by}` : ""}${c.missing ? " missing" : ""}`);

it("offers each heading once and shows what a lock carries with it", () => {
  expect(summary(markdown, [])).toEqual(["Plan", "Rules", "Child", "Notes"]);
  expect(summary(markdown, ["rules"])).toEqual(["Plan", "Rules locked", "Child by Rules", "Notes"]);
  expect(summary(markdown, ["Plan"])).toEqual(["Plan locked", "Rules by Plan", "Child by Plan", "Notes by Plan"]);
  expect(summary("# A\n\n# Same\n\n# B\n\n# same\n", ["Same"])).toEqual(["A", "Same locked", "B"]);
});

it("does not call a heading covered when another of the same name is open", () => {
  expect(summary("# Rules\n\n## Goals\n\n# Notes\n\n## Goals\n", ["Rules"])).toEqual(["Rules locked", "Goals", "Notes"]);
});

it("keeps a lock whose heading is gone, so it can be taken off", () => {
  expect(summary(markdown, ["Security"])).toContain("Security locked missing");
});
