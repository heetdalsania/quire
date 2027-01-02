import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  acceptSuggestion, brokenContract, brokenLimit, insertAttributed, KEPT_KINDS, keptItems, loosenedBy, lostItems, proposeDelete, readPolicy, writePolicy,
  type AgentPolicy, type Author, type KeptKind,
} from "../src/index.js";

/** What agents may change in a document, and what has to be there afterwards. */

const agent: Author = { id: "a1", name: "Claude", color: "#ea9d34", kind: "agent" };
const START = "# Plan\n\nIntro.\n\n## Notes\n\nOpen.\n\n### Detail\n\nMore.\n\n## Rules\n\nFixed.\n";

function room(markdown: string, policy: Partial<AgentPolicy>) {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, markdown);
  writePolicy(doc, policy);
  /** What the host says about a change, made on an agent's own copy. */
  const attempt = (change: (text: Y.Text) => void): string | null => {
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    const seen = Y.encodeStateVector(copy);
    copy.transact(() => change(copy.getText("content")));
    return brokenLimit(doc, Y.encodeStateAsUpdate(copy, seen));
  };
  const replace = (from: string, to: string) => attempt((text) => {
    const at = text.toString().indexOf(from);
    expect(at, from).toBeGreaterThanOrEqual(0);
    text.delete(at, from.length);
    text.insert(at, to);
  });
  return { doc, text: doc.getText("content"), attempt, replace };
}

describe("only some sections", () => {
  const only = (sections: string[]) => room(START, { onlySections: sections });

  it("allows changes inside them and nowhere else", () => {
    const { replace } = only(["Notes"]);
    expect(replace("Open.", "Closed, with more words.")).toBeNull();
    expect(replace("More.", "")).toBeNull();
    expect(replace("Open.", "Open.\n\n### New\n\nText.")).toBeNull();
    for (const [from, to] of [["Intro.", "Changed."], ["Fixed.", ""], ["# Plan", "# Plans"], ["## Rules", "### Rules"]] as const) {
      expect(replace(from, to), from).toBe('Agents may only change "Notes" in this document.');
    }
  });

  it.each([
    ["renaming it", "## Notes", "## Other"],
    ["taking its heading away", "## Notes\n\n", ""],
    ["moving its heading up a level", "## Notes", "# Notes"],
    ["starting a section beside it", "Open.", "Open.\n\n## Extra\n\nText."],
    ["hiding the next heading in a code block", "More.", "More.\n\n```"],
    ["joining the next heading to its last line", "More.\n\n", "More. "],
    ["removing all of it", "## Notes\n\nOpen.\n\n### Detail\n\nMore.\n\n", ""],
  ])("does not stretch by %s", (_how, from, to) => {
    expect(only(["Notes"]).replace(from, to)).toContain("Agents may only change");
  });

  it("covers suggestions, and several sections at once", () => {
    const { attempt, replace } = only(["Detail", "Rules"]);
    expect(replace("More.", "Less.")).toBeNull();
    expect(replace("Fixed.", "Loose.")).toBeNull();
    expect(replace("Open.", "Shut.")).toBe('Agents may only change "Detail", "Rules" in this document.');
    expect(attempt((text) => proposeDelete(text, START.indexOf("Intro."), START.indexOf("Intro.") + 6, agent, "s1"))).toContain("may only change");
    expect(attempt((text) => proposeDelete(text, START.indexOf("More."), START.indexOf("More.") + 5, agent, "s1"))).toBeNull();
  });

  it("allows nothing when the section is not there, or only looks like a heading", () => {
    expect(only(["Missing"]).replace("Intro.", "x")).toContain('"Missing"');
    const fenced = room("# A\n\n```\n## Notes\n```\n\nText.\n", { onlySections: ["Notes"] });
    expect(fenced.replace("Text.", "x")).toContain("may only change");
  });

  it("still keeps agents out of a locked part of an allowed section", () => {
    const { replace } = room(START, { onlySections: ["Notes"], lockedSections: ["Detail"] });
    expect(replace("Open.", "Shut.")).toBeNull();
    expect(replace("More.", "Less.")).toBe('"Detail" is locked against agent edits in this document.');
  });
});

describe("what counts as a number, link, quote or code", () => {
  it.each<[KeptKind, string, string[]]>([
    ["numbers", "Up 25% to $1,200.50 by 2027-01-18, not -3 or v1.2.", ["25%", "$1,200.50", "2027-01-18", "-3", "1.2"]],
    ["numbers", "1. First\n2) Second, 7 times\n\n- 8 eggs\n", ["7", "8"]],
    ["links", "[a](docs/x.md) ![i](p_(1).png \"T\") <https://a.dev/b> https://c.dev/d. [[Note|n]]\n\n[r]: ../y.md\n", ["docs/x.md", "p_(1).png", "https://a.dev/b", "https://c.dev/d", "Note", "../y.md"]],
    ["quotes", "She said \"ship it\" and “wait\nhere”. A 5\" pipe isn't one.\n\n> Two\n> lines\n", ["ship it", "wait here", "Two lines"]],
    ["code", "Run `npm i` or ``a`b``.\n\n```sh\nls -la\n```\n", ["npm i", "a`b", "sh\nls -la"]],
  ])("finds %s in %j", (kind, markdown, expected) => {
    expect(keptItems(markdown, kind)).toEqual(expected);
  });

  it("leaves what is inside a code block to the code rule", () => {
    const fenced = "```\nx = \"y\"\n[a](b.md)\n```\n";
    expect(keptItems(fenced, "quotes")).toEqual([]);
    expect(keptItems(fenced, "links")).toEqual([]);
    expect(keptItems("~~~\nopen to the end", "code")).toEqual(["\nopen to the end"]);
  });

  it("is not slowed down by text made to slow it down", () => {
    const started = performance.now();
    for (const piece of ['"a ', "\u201ca ", "`a ``b ", "](((", "[[", "1.", "> ", "https://a", "[a\n"]) {
      for (const kind of KEPT_KINDS) keptItems(piece.repeat(20_000), kind);
    }
    // Well under a second. One careless pattern took eight for a single piece.
    expect(performance.now() - started).toBeLessThan(4_000);
  });

  it("lists what a change lost, without the parts that only moved", () => {
    expect(lostItems("a 1 b 2 c 3", "a 1 b 5 c 3", "numbers")).toEqual(["2"]);
    expect(lostItems("a 1 b 2", "b 2 a 1", "numbers")).toEqual([]);
    expect(lostItems("5 3 5", "7 3 5", "numbers")).toEqual(["5"]);
  });
});

describe("things agents must keep", () => {
  const FACTS = "# Report\n\nSales rose 25% to 40 units. Costs were 12.\n\nSee [the data](data.csv). \"Ship it\", they said.\n\nRun `make all`.\n";

  it.each<[KeptKind, string, string, string]>([
    ["numbers", "25%", "52%", "25%"], ["numbers", "40 units", "units", "40"], ["numbers", "25% to 40", "40 to 25%", "25%"],
    ["links", "data.csv", "date.csv", "data.csv"], ["quotes", "Ship it", "Ship", "Ship it"], ["code", "make all", "make", "make all"],
  ])("refuses to lose %s: %s to %s", (kind, from, to, lost) => {
    const message = room(FACTS, { keep: [kind] }).replace(from, to);
    expect(message).toBe(`Agents must keep the ${kind} in this document as they are, in the same order. This edit loses or moves "${lost}".`);
    expect(room(FACTS, {}).replace(from, to)).toBeNull();
  });

  it("allows rewording around them, and adding more", () => {
    const { replace } = room(FACTS, { keep: ["numbers", "links", "quotes", "code"] });
    expect(replace("Sales rose 25% to 40 units.", "In 2026, sales grew by 25%, reaching 40 units.")).toBeNull();
    expect(replace("Costs were 12.", "Costs were 12, or `12` in [the sheet](costs.csv).")).toBeNull();
  });

  it("covers suggestions, which would lose them once accepted", () => {
    const { attempt } = room(FACTS, { keep: ["numbers"] });
    const at = FACTS.indexOf("25%");
    expect(attempt((text) => proposeDelete(text, at, at + 3, agent, "s1"))).toContain('"25%"');
    expect(attempt((text) => {
      proposeDelete(text, at, at + 3, agent, "s1");
      insertAttributed(text, at + 3, "25%, or more,", agent, { suggestion: "s1" });
    })).toBeNull();
  });

  it("does not blame an agent for what a person has already proposed to remove", () => {
    const { text, replace } = room(FACTS, { keep: ["numbers"] });
    const at = FACTS.indexOf("25%");
    proposeDelete(text, at, at + 3, { ...agent, id: "h1", kind: "human" }, "s9");
    expect(replace("they said", "said the team")).toBeNull();
    acceptSuggestion(text, "s9");
    expect(replace("they said", "said the team")).toBeNull();
  });
});

describe("the contract itself", () => {
  it("cannot be loosened by an agent, only tightened", () => {
    const at = (policy: Partial<AgentPolicy>) => { const doc = new Y.Doc(); writePolicy(doc, policy); return readPolicy(doc); };
    const before = at({ onlySections: ["Notes", "Rules"], keep: ["numbers"] });
    expect(loosenedBy(before, at({ onlySections: ["notes"], keep: ["numbers", "code"] }))).toEqual([]);
    expect(loosenedBy(at({}), before)).toEqual([]);
    expect(loosenedBy(before, at({ onlySections: [], keep: ["numbers"] }))).toEqual(["sections it may change"]);
    expect(loosenedBy(before, at({ onlySections: ["Notes", "Plan"], keep: ["numbers"] }))).toEqual(["sections it may change"]);
    expect(loosenedBy(before, at({ onlySections: ["Notes"], keep: ["links"] }))).toEqual(["what it must keep"]);
  });

  it.each([["onlySections", "Notes"], ["onlySections", ["Notes", 3]], ["keep", ["numbers", "nonsense"]], ["keep", 7]])(
    "stops agents rather than guessing when %s is stored as %j", (key, value) => {
      const doc = new Y.Doc();
      doc.getMap("agentPolicy").set(key, value);
      expect(readPolicy(doc).mode).toBe("read-only");
    });

  it("gives a tool the same answer before it sends anything", () => {
    const policy = { ...readPolicy(new Y.Doc()), onlySections: ["Notes"], keep: ["numbers" as const] };
    expect(brokenContract(START, START.replace("Intro.", "x"), policy)).toContain('may only change "Notes"');
    expect(brokenContract(START, START.replace("Open.", "x"), policy)).toBeNull();
  });
});
