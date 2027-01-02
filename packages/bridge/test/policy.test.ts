import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  AgentBudget,
  type Author,
  BudgetLedger,
  DEFAULT_POLICY,
  allRuns,
  changedLockedSection,
  insertAttributed,
  isRangeLocked,
  knownAuthors,
  lockedRanges,
  measureUpdate,
  proposeDelete,
  readPolicy,
  registerAuthor,
  registerRun,
  runAt,
  sections,
  summarise,
  writePolicy,
} from "../src/index.js";

const human: Author = { id: "h1", name: "Heet", color: "#3b5bdb", kind: "human" };
const agent: Author = { id: "a1", name: "Claude", color: "#ea9d34", kind: "agent" };

function doc(initial = ""): { doc: Y.Doc; text: Y.Text } {
  const d = new Y.Doc();
  const text = d.getText("content");
  if (initial) text.insert(0, initial);
  return { doc: d, text };
}

describe("agent policy", () => {
  it("defaults to a far tighter delete budget than insert budget", () => {
    // Runaway deletion loses work; runaway insertion is noise that reverts cleanly.
    expect(DEFAULT_POLICY.maxDeletes).toBeLessThan(DEFAULT_POLICY.maxInserts);
  });

  it("round-trips through the document, so it travels with the file", () => {
    const { doc: d } = doc();
    writePolicy(d, { mode: "propose", maxDeletes: 50, lockedSections: ["Security"] });
    const read = readPolicy(d);
    expect(read.mode).toBe("propose");
    expect(read.maxDeletes).toBe(50);
    expect(read.lockedSections).toEqual(["Security"]);
  });
});

describe("a stored policy that makes no sense", () => {
  it.each([
    [{ mode: "nonsense" }, { mode: "read-only" }],
    [{ mode: "toString" }, { mode: "read-only" }],
    [{ maxInserts: "lots", maxDeletes: Number.NaN, maxOpenComments: -1 }, { maxInserts: 20_000, maxDeletes: 2_000, maxOpenComments: 10 }],
    [{ maxInserts: 1.5, lockedSections: "Rules" }, { maxInserts: 20_000, lockedSections: [] }],
    [{ lockedSections: ["Rules", 3] }, { mode: "edit", lockedSections: ["Rules"] }],
  ])("reads %o safely", (stored, expected) => {
    const { doc: d } = doc();
    for (const [key, value] of Object.entries(stored)) d.getMap("agentPolicy").set(key, value);
    expect(readPolicy(d)).toMatchObject(expected);
  });
});

describe("budgets", () => {
  it("refuses deletions past the ceiling and does not charge for the refusal", () => {
    const budget = new AgentBudget({ ...DEFAULT_POLICY, maxDeletes: 100 });
    expect(budget.admit({ inserted: 0, deleted: 60 }).allowed).toBe(true);

    const refused = budget.admit({ inserted: 0, deleted: 60 });
    expect(refused.allowed).toBe(false);
    expect(refused.reason).toContain("Deletion budget");
    // An agent that hit its ceiling should not also be billed for the attempt.
    expect(budget.spent.deleted).toBe(60);
    expect(budget.remaining.deleted).toBe(40);

    expect(budget.admit({ inserted: 0, deleted: 40 }).allowed).toBe(true);
  });

  it("refuses everything in read-only mode", () => {
    const budget = new AgentBudget({ ...DEFAULT_POLICY, mode: "read-only" });
    const verdict = budget.admit({ inserted: 1, deleted: 0 });
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toContain("read-only");
  });

  it("measures a real Yjs update rather than trusting the sender", () => {
    const a = new Y.Doc();
    const text = a.getText("content");
    text.insert(0, "hello world");

    const insertUpdate = Y.encodeStateAsUpdate(a);
    expect(measureUpdate(insertUpdate).inserted).toBeGreaterThanOrEqual(11);

    const before = Y.encodeStateVector(a);
    text.delete(0, 6);
    expect(measureUpdate(Y.encodeStateAsUpdate(a, before)).deleted).toBeGreaterThanOrEqual(6);
  });

  it("treats an undecodable update as empty rather than throwing", () => {
    expect(measureUpdate(new Uint8Array([9, 9, 9, 9]))).toEqual({ inserted: 0, deleted: 0 });
  });
});

describe("locked sections", () => {
  const markdown = "# Title\n\nintro\n\n## Security\n\nDo not touch.\n\n## Notes\n\nfine\n";

  it("finds the sections a document has", () => {
    expect(sections(markdown).map((s) => s.heading)).toEqual(["Title", "Security", "Notes"]);
  });

  it("locks only the named section", () => {
    const locked = lockedRanges(markdown, ["Security"]);
    expect(locked).toHaveLength(1);
    expect(markdown.slice(locked[0]!.from, locked[0]!.to)).toContain("Do not touch");
  });

  it("detects an edit that overlaps a locked range", () => {
    const at = markdown.indexOf("Do not touch");
    expect(isRangeLocked(markdown, ["Security"], at, at + 5)?.heading).toBe("Security");
    const elsewhere = markdown.indexOf("fine");
    expect(isRangeLocked(markdown, ["Security"], elsewhere, elsewhere + 4)).toBeNull();
  });

  it("matches headings case-insensitively", () => {
    expect(isRangeLocked(markdown, ["security"], markdown.indexOf("Do not"), markdown.indexOf("Do not") + 3)).not.toBeNull();
  });
});

describe("provenance", () => {
  it("reports who actually wrote the document", () => {
    const { doc: d, text } = doc();
    registerAuthor(d, human);
    registerAuthor(d, agent);
    insertAttributed(text, 0, "0123456789", human); // 10 chars
    insertAttributed(text, text.length, "abcdefghij", agent); // 10 chars

    const summary = summarise(d, text, knownAuthors(d) as never);
    expect(summary.totalChars).toBe(20);
    expect(summary.humanShare).toBeCloseTo(0.5);
    expect(summary.agentShare).toBeCloseTo(0.5);
    expect(summary.unattributedShare).toBe(0);
  });

  it("counts text nobody claimed as unattributed rather than human", () => {
    // Pre-existing file content has no author, and pretending it is human would make the
    // whole measure a lie.
    const { doc: d, text } = doc("written before Quire ever saw it");
    const summary = summarise(d, text, knownAuthors(d) as never);
    expect(summary.unattributedShare).toBe(1);
    expect(summary.humanShare).toBe(0);
  });

  it("answers why a passage exists", () => {
    const { doc: d, text } = doc("Existing. ");
    const runId = registerRun(d, {
      id: "r1",
      authorId: agent.id,
      model: "claude-opus-5",
      prompt: "Tighten the retry policy",
      tool: "edit_document",
    });
    insertAttributed(text, text.length, "Retries are capped at five.", agent, { run: runId });

    const found = runAt(d, text, text.toString().indexOf("Retries"));
    expect(found?.run?.prompt).toBe("Tighten the retry policy");
    expect(found?.run?.model).toBe("claude-opus-5");
    expect(allRuns(d)).toHaveLength(1);
  });

  it("returns no origin for text written by hand", () => {
    const { doc: d, text } = doc("typed by a person");
    expect(runAt(d, text, 3)?.run).toBeNull();
  });
});

describe("telling whether a locked section changed", () => {
  const before = "# A\n\nOne.\n\n# Rules\n\nKeep.\n\n# B\n\nTwo.\n";
  const changed = (after: string, locked = ["rules"]) => changedLockedSection(before, after, locked);

  it("ignores changes elsewhere, including ones that move the section", () => {
    expect(changed(before)).toBeNull();
    expect(changed(before.replace("One.", "One, longer.").replace("Two.", ""))).toBeNull();
    expect(changed(before.replace("Keep.", "Kept."), [])).toBeNull();
    expect(changed(before.replace("Keep.", "Kept."), ["Missing"])).toBeNull();
  });

  it("notices its text, its heading and its end", () => {
    for (const after of [
      before.replace("Keep.", "Kept."), before.replace("# Rules", "# Rule"), before.replace("# Rules", "Rules"),
      before.replace("# Rules\n\nKeep.\n\n", ""), before.replace("# B", "B"), before.replace("# B", "More.\n\n# B"), "",
    ]) expect(changed(after)).toBe("Rules");
  });

  it("protects every section with the name, and allows another to be added", () => {
    const twice = `${before}\n# Rules\n\nAgain.\n`;
    expect(changedLockedSection(twice, twice.replace("Again.", "Changed."), ["Rules"])).toBe("Rules");
    expect(changedLockedSection(twice, twice.replace("Keep.", "Changed."), ["Rules"])).toBe("Rules");
    expect(changedLockedSection(before, twice, ["Rules"])).toBeNull();
  });

  it("compares marks as well as words in live text", () => {
    const a = doc(before);
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a.doc));
    const text = b.getText("content");
    // Marks that come and go leave the text split up inside, which is not a change.
    text.format(before.indexOf("Keep"), 2, { x: "1" });
    text.format(before.indexOf("Keep"), 2, { x: null });
    expect(changedLockedSection(a.text, text, ["Rules"])).toBeNull();
    proposeDelete(text, before.indexOf("Keep"), before.indexOf("Keep") + 4, agent, "s1");
    expect(text.toString()).toBe(before);
    expect(changedLockedSection(a.text, text, ["Rules"])).toBe("Rules");
  });
});

describe("what agents have spent on a document", () => {
  it("remembers a limited number, without ever renewing one that is over", () => {
    const ledger = new BudgetLedger();
    ledger.budgetFor("agent-0").admit({ inserted: 5, deleted: 0 });
    for (let i = 1; i < 500; i++) ledger.budgetFor(`agent-${i}`);
    expect(ledger.budgetFor("agent-0").spent.inserted).toBe(5);
    expect(ledger.budgetFor("agent-498")).toBe(ledger.budgetFor("agent-499"));
    expect(ledger.budgetFor("agent-499")).toBe(ledger.budgetFor(null));
  });

  it("lists what was used, and starts everyone again when reset", () => {
    const ledger = new BudgetLedger();
    const held = ledger.budgetFor("a");
    held.admit({ inserted: 3, deleted: 1 });
    ledger.budgetFor("b");
    ledger.budgetFor("line\nbreak").admit({ inserted: 2, deleted: 0 });
    expect(ledger.spent()).toEqual([{ agentId: "a", inserted: 3, deleted: 1 }, { agentId: null, inserted: 2, deleted: 0 }]);
    ledger.reset();
    expect(ledger.spent()).toEqual([]);
    // A connection that was open all along is using the same budget.
    expect(ledger.budgetFor("a")).toBe(held);
  });

  it("measures only what is new to the document", () => {
    const { doc: d, text } = doc("Hello world");
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(d));
    other.getText("content").delete(0, 6);
    other.getText("content").insert(0, "Dear ");
    const everything = Y.encodeStateAsUpdate(other);
    expect(measureUpdate(everything, d)).toEqual({ inserted: 5, deleted: 6 });
    Y.applyUpdate(d, everything);
    expect(text.toString()).toBe("Dear world");
    expect(measureUpdate(everything, d)).toEqual({ inserted: 0, deleted: 0 });
  });
});

describe("how far a lock reaches", () => {
  const locks = (markdown: string, ...names: string[]) => lockedRanges(markdown, names).map((s) => markdown.slice(s.from, s.to));

  it("covers smaller headings and stops at one of the same or a higher level", () => {
    const section = "## Rules\n\nTop.\n\n### Child\n\n#### Deeper\n\nInner.\n\n";
    expect(locks(`# A\n\n${section}## Next\n\nOpen.\n`, "Rules")).toEqual([section]);
    expect(locks(`# A\n\n${section}# B\n\nOpen.\n`, "Rules")).toEqual([section]);
    expect(locks(`# A\n\n${section}`, "Rules")).toEqual([section]);
    expect(locks(`# A\n\n${section}`, "Child")).toEqual([section.slice(section.indexOf("### Child"))]);
  });

  it.each([
    ["backtick", "```bash\n# install\nnpm ci\n```\n"],
    ["tilde", "~~~\n# install\n~~~\n"],
    ["longer", "````md\n```\n# install\n```\n# more\n````\n"],
    ["mixed", "```\n~~~\n# install\n```\n"],
    ["indented", "  ```\n# install\n  ```\n"],
  ])("is not ended by a comment in a %s code block", (_kind, code) => {
    const section = `## Rules\n\n${code}\nAfter code.\n\n`;
    expect(locks(`${section}## Next\n`, "Rules")).toEqual([section]);
  });

  it("runs to the end when a code block in it is never closed", () => {
    const markdown = "## Rules\n\n```\n# install\n\n## Next\n\nText.\n";
    expect(locks(markdown, "Rules")).toEqual([markdown]);
  });

  it("holds while someone is typing a code block above it", () => {
    const typing = "# A\n\n```\n\n## Rules\n\nKeep.\n";
    expect(locks(typing, "Rules")).toEqual(["## Rules\n\nKeep.\n"]);
    expect(changedLockedSection(typing, typing.replace("Keep", "Lose"), ["Rules"])).toBe("Rules");
  });

  it("covers every section with the name, however the heading is dressed", () => {
    const markdown = "## Rules\n\nOne.\n\n## Next\n\n## **rules** ##\n\nTwo.\n";
    expect(locks(markdown, "Rules")).toEqual(["## Rules\n\nOne.\n\n", "## **rules** ##\n\nTwo.\n"]);
    expect(locks(markdown, "**RULES** ##")).toHaveLength(2);
    expect(locks("## Rules\r\n\r\nOne.\r\n\r\n## Next\r\n", "Rules")).toEqual(["## Rules\r\n\r\nOne.\r\n\r\n"]);
  });

  it("does not mistake an opening rule for front matter", () => {
    expect(sections("---\n\n# A\n\nText.\n").map((s) => s.heading)).toEqual(["A"]);
    expect(sections("---\n# yaml\n---\n# A\n").map((s) => s.heading)).toEqual(["A"]);
  });
});
