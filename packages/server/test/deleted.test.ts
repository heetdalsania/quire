import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CommentStore } from "@quire/bridge";
import { createQuireMcpServer } from "@quire/mcp";
import { QuireServer } from "../src/index.js";

let dir: string;
let server: QuireServer;
let base: string;
const start = async () => {
  server = await QuireServer.start({ root: dir, port: 0, git: false });
  base = `http://127.0.0.1:${server.port}`;
};
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-gone-"));
  await mkdir(join(dir, "docs"));
  await writeFile(join(dir, "docs/plan.md"), "# Plan\n\nImportant.\n");
  await writeFile(join(dir, "other.md"), "Other\n");
  await start();
});
afterEach(async () => { await server.close(); await rm(dir, { recursive: true, force: true }); });

const deleted = async (query = "") => ((await (await fetch(`${base}/api/deleted${query}`)).json()) as { documents: Array<{ path: string; id: string }> }).documents;
const post = (body: object, query = "") => fetch(`${base}/api/deleted${query}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ doc: "docs/plan.md", actor: "Heet", ...body }),
});
const remove = async () => {
  await rm(join(dir, "docs/plan.md"));
  await expect.poll(async () => (await deleted()).map((d) => d.path)).toEqual(["docs/plan.md"]);
};
const file = () => readFile(join(dir, "docs/plan.md"), "utf8");

it("brings a deleted document back with its comments and what was typed since", async () => {
  const handle = server.vault.getDoc("docs/plan.md");
  new CommentStore(handle.doc).add({ text: handle.text, from: 0, to: 6, body: "Keep me", authorId: "u_a", authorName: "Ann" });
  await remove();
  handle.text.insert(handle.text.length, "Typed in an open tab.\n");
  expect((await post({ action: "recover" })).status).toBe(200);
  expect(await file()).toBe("# Plan\n\nImportant.\nTyped in an open tab.\n");
  expect(new CommentStore(server.vault.getDoc("docs/plan.md").doc).list()).toHaveLength(1);
  expect(await deleted()).toEqual([]);
  expect((await post({ action: "recover" })).status).toBe(409);
  expect(server.activity.list().map((e) => e.kind).slice(0, 2)).toEqual(["recovered", "deleted"]);
});

it("brings one back after a restart, and when it went while Quire was stopped", async () => {
  await remove();
  await server.close();
  await start();
  expect((await post({ action: "recover" })).status).toBe(200);
  expect(await file()).toBe("# Plan\n\nImportant.\n");
  server.vault.getDoc("docs/plan.md").text.insert(0, "Edited. ");
  await server.close();
  await rm(join(dir, "docs"), { recursive: true });
  await start();
  const [gone] = await deleted();
  expect(gone!.id).toContain("deleted");
  const preview = await (await fetch(`${base}/api/versions?doc=docs/plan.md&id=${gone!.id}`)).json();
  expect(preview).toEqual({ content: "Edited. # Plan\n\nImportant.\n", current: "" });
  expect((await post({ action: "recover", id: gone!.id })).status).toBe(200);
  expect(await file()).toBe("Edited. # Plan\n\nImportant.\n");
});

it("does not call a document deleted when it was only moved while Quire was stopped", async () => {
  server.vault.getDoc("docs/plan.md").text.insert(0, "Edited. ");
  server.versions!.save("docs/plan.md", "An earlier draft", "saved");
  await server.close();
  await rename(join(dir, "docs/plan.md"), join(dir, "moved.md"));
  await start();
  expect(await deleted()).toEqual([]);
  expect(server.versions!.list("moved.md")).toHaveLength(1);
});

it("lets an agent create a new document where one was deleted", async () => {
  await remove();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await (await createQuireMcpServer({ serverUrl: base, agentName: "Claude", agentColor: "#ea9d34" })).connect(a);
  const agent = new Client({ name: "t", version: "1" });
  await agent.connect(b);
  await agent.callTool({ name: "create_document", arguments: { path: "docs/plan.md", content: "Brand new.\n" } });
  await expect.poll(() => file().catch(() => "")).toBe("Brand new.\n");
  await agent.close();
});

it("keeps deleted documents from links that should not see them, and forgets on request", async () => {
  await remove();
  const of = (role: "view" | "edit", path?: string) => `?share=${server.shares.create({ role, path: path ?? null }).token}`;
  expect((await fetch(`${base}/api/deleted${of("view")}`)).status).toBe(403);
  expect(await deleted(of("edit", "other.md"))).toEqual([]);
  expect((await post({ action: "recover" }, of("edit", "other.md"))).status).toBe(403);
  expect((await post({ action: "forget" }, of("edit"))).status).toBe(403);
  expect((await post({ action: "recover", doc: "../x.md" })).status).toBe(400);
  expect((await post({ action: "forget" })).status).toBe(200);
  expect(await deleted()).toEqual([]);
  expect(server.versions!.list("docs/plan.md")).toEqual([]);
});
