import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ANY_AGENT, CommentStore } from "@quire/bridge";
import { QuireServer } from "@quire/server";
import { createQuireMcpServer } from "../src/index.js";

/** An agent can wait for someone to give it something, instead of asking over and over. */

let dir: string;
let server: QuireServer;
const agents: Client[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-waiting-"));
  await writeFile(join(dir, "plan.md"), "# Plan\n\nSome text.\n\n- [ ] Draft it @Claude\n- [ ] Not yours @Codex\n");
  await writeFile(join(dir, "other.md"), "# Other\n\nText.\n");
  server = await QuireServer.start({ root: dir, port: 0, git: false });
});
afterEach(async () => {
  await Promise.all(agents.splice(0).map((a) => a.close()));
  await server.close();
  await rm(dir, { recursive: true, force: true });
});
async function agent(agentName: string, shareToken?: string) {
  const mcp = await createQuireMcpServer({ serverUrl: `http://127.0.0.1:${server.port}`, agentName, agentColor: "#fff", ...(shareToken ? { shareToken } : {}) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([mcp.connect(a), client.connect(b)]);
  agents.push(client);
  return async (name: string, args: object = {}) => ((await client.callTool({ name, arguments: { ...args } })).content as Array<{ text: string }>)[0]!.text;
}
const store = (path: string) => new CommentStore(server.vault.getDoc(path).doc);
/** As a person does it in the page, so the host sees it arrive. */
function comment(path: string, body: string, to: string | null): string {
  const { text } = server.vault.getDoc(path);
  const id = store(path).add({ text, from: 2, to: 6, body, authorId: "u_heet", authorName: "Heet" });
  if (to) store(path).assign(id, to);
  server.activity.record({ kind: "comment", path, actor: "Heet", actorKind: "human", via: "browser" });
  return id;
}

it("returns what is already waiting, once, and then what is new", async () => {
  const claude = await agent("Claude");
  const first = await claude("wait_for_work", { seconds: 1 });
  expect(first).toContain("plan.md:5: - [ ] Draft it @Claude");
  expect(first).not.toContain("Not yours");
  expect(await claude("wait_for_work", { seconds: 1 })).toContain("Nothing new yet");

  const started = performance.now();
  const waiting = claude("wait_for_work", { seconds: 20 });
  setTimeout(() => comment("other.md", "Say more here", "agent-claude"), 300);
  expect(await waiting).toContain("Say more here");
  expect(performance.now() - started).toBeLessThan(5_000);
});

it("wakes for a reply, a comment for any agent and work sent back, not for other people's", async () => {
  const claude = await agent("Claude");
  const id = comment("other.md", "Say more here", "agent-claude");
  await claude("wait_for_work", { seconds: 1 });
  comment("other.md", "For Codex", "agent-codex");
  comment("other.md", "For nobody", null);
  store("other.md").reply(id, "My own answer", "agent-claude", "Claude");
  server.activity.record({ kind: "comment", path: "other.md", actor: "Claude", actorKind: "agent", via: "mcp" });
  expect(await claude("wait_for_work", { seconds: 1 })).toContain("Nothing new yet");
  store("other.md").reply(id, "Shorter please", "u_heet", "Heet");
  expect(await claude("wait_for_work", { seconds: 1 })).toContain("Shorter please");
  comment("other.md", "Whoever is free", ANY_AGENT);
  expect(await claude("wait_for_work", { seconds: 1 })).toContain("Whoever is free");

  const { text } = server.vault.getDoc("plan.md");
  const at = text.toString().indexOf(" @Claude") + 8;
  text.insert(at, " #needs-review");
  expect(await claude("wait_for_work", { seconds: 1 })).toContain("Nothing new yet");
  text.delete(at, 14);
  expect(await claude("wait_for_work", { seconds: 1 })).toContain("Draft it @Claude");
});

it("sees only what its link covers, and stops waiting when the host stops", async () => {
  const share = server.shares.create({ role: "edit", path: "other.md" });
  const guest = await agent("Claude", share.token);
  comment("plan.md", "Private", "agent-claude");
  comment("other.md", "Shared", "agent-claude");
  const seen = await guest("wait_for_work", { seconds: 1 });
  expect(seen).toContain("Shared");
  expect(seen).not.toMatch(/Private|Draft it/);
  const waiting = guest("wait_for_work", { seconds: 30 });
  await new Promise((r) => setTimeout(r, 300));
  const started = performance.now();
  await server.close();
  await waiting;
  expect(performance.now() - started).toBeLessThan(5_000);
});
