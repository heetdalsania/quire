import { expect, it } from "vitest";
import { DocHandle, insertAttributed, spans } from "../src/index.js";

/**
 * Text that arrived from another program was written by nobody Quire knows.
 *
 * Yjs gives inserted text the formatting around it unless told otherwise, and here that
 * formatting is a claim about who wrote what.
 */
const claude = { id: "agent-claude", name: "Claude", color: "#ea9d34", kind: "agent" as const };

it("does not credit an agent with a line someone added in another editor", () => {
  const handle = new DocHandle("a.md");
  insertAttributed(handle.text, 0, "Agent one.\nAgent two.\n", claude);
  handle.lastDiskContent = handle.getContent();
  handle.applyFromDisk("Agent one.\nFrom vim.\nAgent two.\n");
  const credited = spans(handle.text).filter((s) => s.author === claude.id).map((s) => handle.text.toString().slice(s.from, s.to)).join("");
  expect(credited).not.toContain("vim");
  expect(credited).toContain("Agent two.");
});

it("does not absorb an outside edit into the suggestion beside it", () => {
  const handle = new DocHandle("a.md");
  handle.initFromDisk("One.\nTwo.\n");
  insertAttributed(handle.text, 5, "Proposed.\n", claude, { suggestion: "s1" });
  handle.applyFromDisk("One.\nFrom vim.\nTwo.\n");
  expect(handle.getContent()).toBe("One.\nFrom vim.\nTwo.\n");
});
