import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ANY_AGENT, CommentStore, SignoffStore } from "@quire/bridge";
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

describe("comments as an agent's to-do list", () => {
  const thread = async (assignedTo: string | null, by = "u_heet") => {
    const handle = server.vault.getDoc("plan.md");
    const store = new CommentStore(handle.doc);
    const id = store.add({ text: handle.text, from: 6, to: 13, body: "Why no date?", authorId: by, authorName: "Heet" });
    if (assignedTo) store.assign(id, assignedTo);
    return { id, store };
  };

  it("lists only what is for this agent, and the first to answer takes an open one", async () => {
    const forOther = await thread("agent-codex");
    const forAny = await thread(ANY_AGENT);
    const listed = await call("list_assignments", {});
    expect(listed).toContain(forAny.id);
    expect(listed).not.toContain(forOther.id);
    expect(await call("reply_to_comment", { path: "plan.md", thread_id: forAny.id, body: "Added one.", resolve: true })).toBe(`Replied on ${forAny.id} and resolved it.`);
    const [answered] = forAny.store.list().filter((t) => t.id === forAny.id);
    expect(answered).toMatchObject({ assignedTo: "agent-claude", resolved: true, replies: [expect.objectContaining({ authorName: "Claude", body: "Added one." })] });
    expect(await call("list_assignments", {})).toBe("Nothing assigned.");
  });

  it("answers a person's question without closing it for them", async () => {
    const { id, store } = await thread(null);
    expect(await call("reply_to_comment", { path: "plan.md", thread_id: id, body: "Friday.", resolve: true })).toContain("Only a thread assigned to you");
    expect(await call("reply_to_comment", { path: "plan.md", thread_id: id, body: "Friday." })).toBe(`Replied on ${id}.`);
    expect(store.list()[0]).toMatchObject({ resolved: false, replies: [expect.objectContaining({ body: "Friday." })] });
    expect(await call("list_comments", { path: "plan.md" })).toContain(`${id} [open] Heet on "No date": Why no date?\n  reply from Claude: Friday.`);
  });
});

it("tells an agent whether a plan is approved as it now stands", async () => {
  expect(await call("check_signoff", { path: "plan.md" })).toBe("No one has signed off plan.md.");
  const handle = server.vault.getDoc("plan.md");
  new SignoffStore(handle.doc).approve(handle.text, { id: "u_heet", name: "Heet" });
  expect(await call("check_signoff", { path: "plan.md" })).toMatch(/^plan.md is signed off by 1 of 1.\nHeet approved this text/);
  // An approved document takes an agent's changes only as suggestions, so it stays approved.
  expect(await call("append_document", { path: "plan.md", text: "- [ ] One more\n" })).toMatch(/^plan.md is signed off by Heet, so this went in as suggestion s_/);
  expect(await call("edit_document", { path: "plan.md", old_text: "No date", new_text: "Undated" })).toContain("went in as suggestion");
  expect(await call("edit_document", { path: "plan.md", old_text: "Later", new_text: "Soon", suggest: true })).toContain("Proposed change");
  expect(await call("check_signoff", { path: "plan.md" })).toContain("Heet approved this text");
  expect(await file()).not.toContain("One more");
  // Once a person changes it, the approval is for an earlier version and agents edit as usual.
  handle.text.insert(0, "x");
  expect(await call("check_signoff", { path: "plan.md" })).toContain("Heet approved an earlier version");
  expect(await call("append_document", { path: "plan.md", text: "- [ ] Now direct\n" })).toContain("Appended");
});

it("checks the vault's agent instruction files", async () => {
  expect(await call("check_instructions", {})).toBe("There are no agent instruction files in this vault.");
  await writeFile(join(dir, "AGENTS.md"), "- Run the tests before every commit\n");
  await writeFile(join(dir, "CLAUDE.md"), "- Prefer small pull requests always\n");
  await expect.poll(() => server.vault.list()).toContain("CLAUDE.md");
  const report = await call("check_instructions", {});
  expect(report).toContain("CLAUDE.md [not-imported]");
  expect(report).toContain("CLAUDE.md [differs]");
});

it("keeps an agent from relaxing its own limits or burying a document in comments", async () => {
  expect(await call("set_agent_policy", { path: "plan.md", max_deletes: 99_999 })).toBe("An agent cannot relax its own limits (delete budget). A person can change them in the Insight panel.");
  expect(await call("set_agent_policy", { path: "plan.md", max_open_comments: 2 })).toContain("2 open comments per agent");
  expect(await call("get_agent_policy", { path: "plan.md" })).toContain("open comments:  2 per agent");
  expect(await call("add_comment", { path: "plan.md", quote: "No date", body: "When?" })).toBe("Comment added to plan.md.");
  expect(await call("add_comment", { path: "plan.md", quote: "Later", body: "How much later?" })).toBe("Comment added to plan.md.");
  expect(await call("add_comment", { path: "plan.md", quote: "Check me", body: "One more" })).toBe(
    "You already have 2 open comments on this document, the most it allows. Wait for people to answer them, or resolve the ones that are done, before adding more.",
  );
  expect(new CommentStore(server.vault.getDoc("plan.md").doc).list().map((c) => c.body)).toEqual(["When?", "How much later?"]);
});
