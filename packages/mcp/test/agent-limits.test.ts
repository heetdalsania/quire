import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import WebSocket from "ws";
import * as Y from "yjs";
import { acceptSuggestion, ANY_AGENT, CommentStore, pendingSuggestions, SignoffStore, spans, writePolicy, type AgentPolicy } from "@quire/bridge";
import { QuireServer } from "@quire/server";
import { createQuireMcpServer } from "../src/server.js";

/** What an agent's tools do when the document's limits get in the way. */

const START = "# Plan\n\nIntro.\n\n- [ ] ship it\n\n# Locked\n\nDo not touch.\n\n- [ ] locked task\n";
const TOO_LONG = "A replacement longer than ten characters.";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let dir: string;
let server: QuireServer;
let client: Client;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-mcp-limits-"));
  await writeFile(join(dir, "doc.md"), START);
  server = await QuireServer.start({ root: dir, port: 0, git: false });
  client = await connectAgent("Claude");
});
afterEach(async () => {
  await client.close();
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

async function connectAgent(agentName: string): Promise<Client> {
  const mcp = await createQuireMcpServer({ serverUrl: `http://127.0.0.1:${server.port}`, agentName, agentColor: "#fff" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const connected = new Client({ name: "test", version: "1" });
  await Promise.all([mcp.connect(a), connected.connect(b)]);
  return connected;
}

async function call(name: string, args: Record<string, unknown>, from = client): Promise<{ text: string; failed: boolean }> {
  const result = await from.callTool({ name, arguments: { path: "doc.md", ...args } });
  return { text: (result.content as Array<{ text: string }>)[0]!.text, failed: result.isError === true };
}
const handle = (path = "doc.md") => server.vault.getDoc(path);
const policy = (change: Partial<AgentPolicy>, path = "doc.md") => writePolicy(handle(path).doc, change);
/** The file, once anything still on its way to disk has had time to arrive. */
const disk = async (path = "doc.md") => { await sleep(400); return readFile(join(dir, path), "utf8"); };

describe("a refused change leaves nothing behind", () => {
  it("keeps the original text when a replacement is refused", async () => {
    policy({ maxInserts: 10 });
    const reply = await call("edit_document", { old_text: "Intro.", new_text: TOO_LONG });
    expect(reply).toMatchObject({ failed: true, text: expect.stringContaining("Insertion budget exhausted") });
    expect(await disk()).toBe(START);
  });

  it("leaves no half-made suggestion when a proposed replacement is refused", async () => {
    policy({ maxInserts: 10 });
    const reply = await call("edit_document", { old_text: "Intro.", new_text: TOO_LONG, suggest: true });
    expect(reply.failed).toBe(true);
    expect(pendingSuggestions(handle().text)).toEqual([]);
    expect(await disk()).toBe(START);
  });

  it("leaves an assignment unclaimed when its answer is refused", async () => {
    const comments = new CommentStore(handle().doc);
    const thread = comments.add({ text: handle().text, from: 8, to: 14, body: "Expand", authorId: "u_heet", authorName: "Heet" });
    comments.assign(thread, ANY_AGENT);
    policy({ maxInserts: 10 });
    const reply = await call("answer_assignment", { thread_id: thread, new_text: TOO_LONG });
    expect(reply.failed).toBe(true);
    expect(pendingSuggestions(handle().text)).toEqual([]);
    expect(comments.list()[0]).toMatchObject({ assignedTo: ANY_AGENT, replies: [] });
  });

  it("applies an allowed replacement as one attributed, undoable change", async () => {
    const undo = new Y.UndoManager(handle().text, { trackedOrigins: new Set([WebSocket]), captureTimeout: 0 });
    const reply = await call("edit_document", { old_text: "Intro.", new_text: "Opening." });
    expect(reply.failed).toBe(false);
    const edited = START.replace("Intro.", "Opening.");
    expect(await disk()).toBe(edited);
    const at = edited.indexOf("Opening.");
    expect(spans(handle().text).find((s) => s.from === at)).toMatchObject({ to: at + 8, author: "agent-claude" });
    undo.undo();
    expect(await disk()).toBe(START);
    undo.destroy();
  });
});

const task = { line: 5, task: "- [ ] ship it", done: true };
const lockedTask = { line: 11, task: "- [ ] locked task", done: true };

describe("propose mode", () => {
  it.each([
    ["edit_document", { old_text: "Intro.", new_text: "Changed." }, START.replace("Intro.", "Changed.")],
    ["append_document", { text: "Appended.\n" }, `${START}Appended.\n`],
    ["set_task", task, START.replace("[ ] ship", "[x] ship")],
  ])("%s makes a suggestion, says so, and lands when accepted", async (tool, args, accepted) => {
    policy({ mode: "propose" });
    const reply = await call(tool, args);
    const [suggestion] = pendingSuggestions(handle().text);
    expect(reply).toEqual({ failed: false, text: `Agents can only propose changes to doc.md, so this went in as suggestion ${suggestion} for a person to accept. The file on disk is unchanged.` });
    expect(await disk()).toBe(START);
    acceptSuggestion(handle().text, suggestion!);
    expect(await disk()).toBe(accepted);
  });

  it("does not stack a second change on a task that is waiting for review", async () => {
    policy({ mode: "propose" });
    await call("set_task", task);
    expect(await call("set_task", { ...task, done: undefined, due: "2027-01-05" }))
      .toEqual({ failed: true, text: "doc.md:5 already has a suggested change waiting for a person to review." });
  });

  it("finds a task by its line on disk when suggestions sit above it", async () => {
    await call("edit_document", { old_text: "Intro.", new_text: "One.\n\nTwo.\n\nThree.", suggest: true });
    expect((await call("set_task", task)).text).toBe("Updated doc.md:5: - [x] ship it");
    expect(await disk()).toBe(START.replace("[ ] ship", "[x] ship"));
  });

  it("still lets an agent create a document", async () => {
    policy({ mode: "propose" });
    expect((await call("create_document", { path: "new.md", content: "# New\n" })).failed).toBe(false);
    expect(await disk("new.md")).toBe("# New\n");
  });
});

it("suggests a task change on a signed-off document", async () => {
  new SignoffStore(handle().doc).approve(handle().text, { id: "u_heet", name: "Heet" });
  expect((await call("set_task", task)).text).toMatch(/^doc\.md is signed off by Heet, so this went in as suggestion s_/);
  expect(await disk()).toBe(START);
});

describe("locked sections", () => {
  it.each([
    ["edit_document", { old_text: "Do not touch.", new_text: "Touched." }],
    ["edit_document", { old_text: "Do not touch.", new_text: "Touched.", suggest: true }],
    ["append_document", { text: "Appended.\n" }],
    ["set_task", lockedTask],
  ])("%s is refused inside one", async (tool, args) => {
    policy({ lockedSections: ["Locked"] });
    expect(await call(tool, args)).toEqual({ failed: true, text: "\"Locked\" is locked against agent edits in this document." });
    expect(await disk()).toBe(START);
  });

  it.each([
    ["a smaller heading", "# A\n\n## Locked\n\nTop.\n\n### Child\n\nInner.\n"],
    ["a comment in a code block", "## Locked\n\n```bash\n# install\nnpm ci\n```\n\nInner.\n"],
  ])("reach past %s", async (_what, content) => {
    await call("create_document", { path: "other.md", content });
    policy({ lockedSections: ["Locked"] }, "other.md");
    expect((await call("edit_document", { path: "other.md", old_text: "Inner.", new_text: "Edited." })).text)
      .toBe("\"Locked\" is locked against agent edits in this document.");
    expect(await disk("other.md")).toBe(content);
  });

  it("does not stop work in the rest of the document", async () => {
    policy({ lockedSections: ["Locked"] });
    expect((await call("set_task", task)).failed).toBe(false);
    expect((await call("append_document", { text: "# Next\n\nOpen.\n" })).failed).toBe(false);
    expect(await disk()).toBe(`${START.replace("[ ] ship", "[x] ship")}# Next\n\nOpen.\n`);
  });
});

it("does not get a new budget by trying again after a refusal", async () => {
  policy({ maxInserts: 10 });
  const append = async (text: string, from = client) => (await call("append_document", { text }, from)).failed;
  expect([await append("12345678"), await append("abcdefgh"), await append("ABCDEFGH")]).toEqual([false, true, true]);
  // Another agent has its own.
  const other = await connectAgent("Codex");
  expect(await append("ijklmnop", other)).toBe(false);
  await other.close();
  expect(await disk()).toBe(`${START}12345678ijklmnop`);
});

describe("a contract for agents", () => {
  const FACTS = "# Plan\n\nIntro.\n\n# Notes\n\nUp 25%, see [data](d.csv).\n";
  beforeEach(() => { const { text } = handle(); text.delete(0, text.length); text.insert(0, FACTS); });

  it("is explained by the tools before anything is sent", async () => {
    policy({ onlySections: ["Notes"], keep: ["numbers", "links"] });
    expect(await call("edit_document", { old_text: "Intro.", new_text: "Opening." })).toEqual({ failed: true, text: 'Agents may only change "Notes" in this document.' });
    expect(await call("edit_document", { old_text: "Up 25%", new_text: "Up 52%", suggest: true })).toMatchObject({ failed: true, text: expect.stringContaining('loses or moves "25%"') });
    expect((await call("edit_document", { old_text: "Up 25%, see", new_text: "Growth was 25%. See" })).failed).toBe(false);
    expect((await call("append_document", { text: "More.\n" })).failed).toBe(false);
    expect((await call("append_document", { text: "\n# Extra\n" })).failed).toBe(true);
    expect(await disk()).toBe(FACTS.replace("Up 25%, see", "Growth was 25%. See") + "More.\n");
    expect((await call("get_agent_policy", {})).text).toMatch(/may change: +Notes\nmust keep: +numbers, links/);
  });

  it("can be set by one agent for another, and only tightened", async () => {
    expect((await call("set_agent_policy", { only_sections: ["Notes"], keep: ["numbers"] })).text).toContain("may change: Notes, must keep: numbers");
    expect(await call("set_agent_policy", { only_sections: [] })).toMatchObject({ failed: true, text: expect.stringContaining("sections it may change") });
    expect(await call("set_agent_policy", { keep: [] })).toMatchObject({ failed: true, text: expect.stringContaining("what it must keep") });
    expect((await call("set_agent_policy", { keep: ["numbers", "quotes"] })).failed).toBe(false);
  });
});
