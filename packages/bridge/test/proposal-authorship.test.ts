import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { ATTR_AUTHOR, ATTR_SUGGEST_DELETE, acceptSuggestion, committedText, insertAttributed, proposeDelete, rejectSuggestion, spans, suggestionOutcomes } from "../src/index.js";

const heet = { id: "u_heet", name: "Heet", color: "#111111", kind: "human" as const };
const claude = { id: "agent-claude", name: "Claude", color: "#222222", kind: "agent" as const };

function proposal(): Y.Text {
  const text = new Y.Doc().getText("content");
  insertAttributed(text, 0, "A paragraph Heet wrote.", heet);
  proposeDelete(text, 2, 11, claude, "s_1");
  return text;
}

describe("who wrote text that someone proposed deleting", () => {
  it("is still its writer while the proposal waits, and after it is rejected", () => {
    const text = proposal();
    expect(spans(text).every((s) => s.author === heet.id)).toBe(true);
    expect(spans(text).find((s) => s.suggestDelete)!.proposedBy).toBe(claude.id);
    rejectSuggestion(text, "s_1");
    expect(text.toDelta()).toEqual([{ insert: "A paragraph Heet wrote.", attributes: { [ATTR_AUTHOR]: heet.id } }]);
    expect(suggestionOutcomes(text.doc!)[0]).toMatchObject({ authorId: claude.id, action: "rejected" });
  });

  it("credits the proposer with the outcome when a deletion is accepted", () => {
    const text = proposal();
    acceptSuggestion(text, "s_1");
    expect(committedText(text)).toBe("A  Heet wrote.");
    expect(suggestionOutcomes(text.doc!)[0]).toMatchObject({ authorId: claude.id, action: "accepted" });
  });

  it("does not credit the proposer for text an older client already relabelled", () => {
    const text = new Y.Doc().getText("content");
    insertAttributed(text, 0, "Original.", heet);
    // What beta.5 agents send: the proposer overwrites the author.
    text.format(0, 9, { [ATTR_SUGGEST_DELETE]: "s_old", [ATTR_AUTHOR]: claude.id });
    expect(spans(text)[0]!.proposedBy).toBe(claude.id);
    rejectSuggestion(text, "s_old");
    expect(spans(text)[0]!.author).toBeNull();
  });
});
