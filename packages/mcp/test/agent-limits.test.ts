import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import WebSocket from "ws";
import * as Y from "yjs";
import { ANY_AGENT, CommentStore, pendingSuggestions, spans, writePolicy, type AgentPolicy } from "@quire/bridge";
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
