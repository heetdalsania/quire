import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { QuireServer } from "@quire/server";
import { createQuireMcpServer } from "../src/index.js";

/** Agents are held to the same task review and document recovery as people. */

let dir: string;
let server: QuireServer;
let agent: Client;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-agent-team-"));
  await writeFile(join(dir, "plan.md"), "- [ ] No date\n- [ ] Later due:2027-01-01\n- [ ] Check me @Claude review:@Heet due:2020-01-01\n");
  server = await QuireServer.start({ root: dir, port: 0, git: false });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await (await createQuireMcpServer({ serverUrl: `http://127.0.0.1:${server.port}`, agentName: "Claude", agentColor: "#ea9d34" })).connect(a);
  agent = new Client({ name: "t", version: "1" });
  await agent.connect(b);
});
afterEach(async () => {
  await agent.close();
  await server.close();
  await rm(dir, { recursive: true, force: true });
});
const call = async (name: string, args: object) => ((await agent.callTool({ name, arguments: args as never })).content as Array<{ text: string }>)[0]!.text;
const file = (name = "plan.md") => readFile(join(dir, name), "utf8");

it("holds an agent to the same task review", async () => {
  expect(await call("list_tasks", { owner: "Claude" })).toContain("(overdue)");
  const task = "- [ ] Check me @Claude review:@Heet due:2020-01-01";
  expect(await call("set_task", { path: "plan.md", line: 3, task, done: true })).toContain("@Heet must check it");
  expect(await file()).toContain(`${task} #needs-review\n`);
  expect(await call("set_task", { path: "plan.md", line: 1, task: "- [ ] No date", due: "nope" })).toContain("must be a date");
});

it("lets an agent create a new document where one was deleted", async () => {
  await rm(join(dir, "plan.md"));
  await expect.poll(async () => ((await (await fetch(`http://127.0.0.1:${server.port}/api/deleted`)).json()) as { documents: unknown[] }).documents).toHaveLength(1);
  await call("create_document", { path: "plan.md", content: "Brand new.\n" });
  await expect.poll(() => file().catch(() => "")).toBe("Brand new.\n");
});
