import { expect, it } from "vitest";
import { documentPath, fill, isTemplatePath, templateName, titleOf } from "../src/templates.js";

it("turns what someone typed into a safe document path", () => {
  expect(documentPath(" Launch plan ")).toBe("Launch plan.md");
  expect(documentPath("/notes//standup.md")).toBe("notes/standup.md");
  expect(documentPath("notes\\weekly")).toBe("notes/weekly.md");
  for (const bad of ["", "notes/", "../escape", "a/./b", ".quire/state", "notes/.hidden", 'a"b', "x".repeat(300)]) expect(documentPath(bad)).toBeNull();
  expect(titleOf("notes/standup.md")).toBe("standup");
});

it("fills the title and date, and leaves other braces alone", () => {
  expect(fill("# {{title}}\n{{ date }} {{owner}}", "Plan", new Date(2026, 0, 5))).toBe("# Plan\n2026-01-05 {{owner}}");
  expect(isTemplatePath("templates/rfc.md")).toBe(true);
  expect(isTemplatePath("docs/templates/rfc.md")).toBe(false);
  expect(templateName("templates/weekly_review.md")).toBe("weekly review");
});
