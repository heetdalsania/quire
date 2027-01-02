import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { QuireServer } from "@quire/server";
import { createQuireMcpServer } from "../src/index.js";

/** Two agents in one document: who is working where, and what changed since each one read it. */

const DOC = "# Plan\n\nIntro.\n\n## Rules\n\nKeep this.\n\n## Notes\n\nOpen.\n";
let dir: string;
let server: QuireServer;
const agents: Client[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-mcp-claims-"));
  await writeFile(join(dir, "plan.md"), DOC);
  server = await QuireServer.start({ root: dir, port: 0, git: false });
});
afterEach(async () => {
  await Promise.all(agents.splice(0).map((a) => a.close()));
  await server.close();
  await rm(dir, { recursive: true, force: true });
});
async function agent(agentName: string) {
  const mcp = await createQuireMcpServer({ serverUrl: `http://127.0.0.1:${server.port}`, agentName, agentColor: "#fff" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([mcp.connect(a), client.connect(b)]);
  agents.push(client);
  return async (name: string, args: object = {}) => ((await client.callTool({ name, arguments: { path: "plan.md", ...args } })).content as Array<{ text: string }>)[0]!.text;
}
const file = () => readFile(join(dir, "plan.md"), "utf8");

it("keeps another agent out of a claimed section until it is released, and never a person", async () => {
  const [claude, codex] = [await agent("Claude"), await agent("Codex")];
  expect(await claude("claim_section", { heading: "Rules", note: "Rewriting the rules" })).toContain('"Rules" is yours for 15 minutes');
  expect(await codex("who_is_here")).toContain('plan.md: Claude is working on "Rules" for up to 15 more minutes: Rewriting the rules');
  expect(await codex("claim_section", { heading: "Rules" })).toContain('Claude is working on "Rules"');
  expect(await codex("edit_document", { old_text: "Keep this.", new_text: "Mine." })).toContain('Claude is working on "Rules" for up to 15 more minutes');
  expect(await codex("edit_document", { old_text: "Keep this.", new_text: "Mine.", suggest: true })).toContain("Claude is working on");
  expect(await codex("edit_document", { old_text: "Open.", new_text: "Closed." })).toContain("Applied");
  expect(await claude("edit_document", { old_text: "Keep this.", new_text: "Keep all." })).toContain("Applied");
  const { text } = server.vault.getDoc("plan.md");
  text.insert(text.toString().indexOf("Keep all."), "People: ");
  expect(await claude("release_section", { heading: "Rules" })).toContain("released");
  expect(await codex("edit_document", { old_text: "Keep all.", new_text: "Keep both." })).toContain("Applied");
  await expect.poll(file).toBe(DOC.replace("Keep this.", "People: Keep both.").replace("Open.", "Closed."));
});

it("tells an agent when the section it edits has changed since it read it", async () => {
  const [claude, codex] = [await agent("Claude"), await agent("Codex")];
  await claude("read_document");
  await codex("read_document");
  await codex("edit_document", { old_text: "Keep this.", new_text: "Keep this. Never ship on Friday." });
  // Another section, and its own earlier edits, are not news.
  expect(await claude("edit_document", { old_text: "Open.", new_text: "Open, for now." })).not.toContain("since you read");
  expect(await claude("edit_document", { old_text: "for now", new_text: "today" })).not.toContain("since you read");
  expect(await claude("edit_document", { old_text: "Keep this.", new_text: "Keep these." })).toContain('"Rules" had changed since you read it');
  expect(await claude("edit_document", { old_text: "Keep these.", new_text: "Keep them." })).not.toContain("since you read");
});
