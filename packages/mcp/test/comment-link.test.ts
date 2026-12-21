import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CommentStore } from "@quire/bridge";
import { QuireServer } from "@quire/server";
import { createQuireMcpServer } from "../src/index.js";

/** A reviewer's agent, given a comment link, can do what the reviewer can: comment. */

let dir: string;
let server: QuireServer;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-comment-link-"));
  await writeFile(join(dir, "plan.md"), "# Plan\n\nShip Friday.\n");
  server = await QuireServer.start({ root: dir, port: 0, git: false, host: "0.0.0.0", allowedHosts: ["127.0.0.2"] } as never);
});
afterEach(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

it("comments and replies through a comment link, and still cannot edit", async () => {
  const share = server.shares.create({ role: "comment", path: null });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await (await createQuireMcpServer({ serverUrl: `http://127.0.0.1:${server.port}`, agentName: "Codex", agentColor: "#ea9d34", shareToken: share.token })).connect(a);
  const agent = new Client({ name: "t", version: "1" });
  await agent.connect(b);
  const call = async (name: string, args: object) => ((await agent.callTool({ name, arguments: args as never })).content as Array<{ text: string }>)[0]!.text;
  expect(await call("add_comment", { path: "plan.md", quote: "Friday", body: "Which one?" })).toBe("Comment added to plan.md.");
  const handle = server.vault.getDoc("plan.md");
  const [thread] = new CommentStore(handle.doc).list();
  expect(thread).toMatchObject({ body: "Which one?", authorName: "Codex" });
  expect(await call("reply_to_comment", { path: "plan.md", thread_id: thread!.id, body: "The 20th.", resolve: true })).toBe(`Replied on ${thread!.id} and resolved it.`);
  expect(await call("edit_document", { path: "plan.md", old_text: "Friday", new_text: "Monday" })).toBe("This link allows comments, not edits to the document.");
  expect(handle.getContent()).toBe("# Plan\n\nShip Friday.\n");
  await agent.close();
});
