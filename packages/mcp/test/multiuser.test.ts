import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Author, insertAttributed } from "@quire/bridge";
import { QuireServer } from "@quire/server";
import { createQuireMcpServer } from "../src/server.js";
import { AgentSession } from "../src/session.js";

/**
 * Several people and agents on one vault at once.
 *
 * Each case here is a way a team lost work: an agent that kept "succeeding" after the host
 * restarted, an agent whose every later edit vanished after one refusal, and edits that
 * never reached the file another person was reading.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let dir: string;
let server: QuireServer;
let port: number;
const clients: Client[] = [];
const sessions: AgentSession[] = [];

async function startServer(extra: Partial<Parameters<typeof QuireServer.start>[0]> = {}): Promise<void> {
  server = await QuireServer.start({ root: dir, port, git: false, ...extra });
  port = server.port;
}

async function agent(name: string): Promise<Client> {
  const mcp = await createQuireMcpServer({
    serverUrl: `http://127.0.0.1:${port}`, agentName: name, agentColor: "#2f9e44", polite: false,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(a);
  const client = new Client({ name, version: "1" });
  await client.connect(b);
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
  return { ok: !result.isError, text };
}

const onDisk = (path: string): Promise<string> => readFile(join(dir, path), "utf8");

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-multi-"));
  port = 0;
  await writeFile(join(dir, "plan.md"), "# Plan\n\nIntro.\n", "utf8");
  await writeFile(join(dir, "progress.md"), "# Board\n\nTasks.\n\n## Iteration log\n\n- one\n", "utf8");
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const session of sessions.splice(0)) session.close();
  await server?.close();
  await rm(dir, { recursive: true, force: true });
});

describe("agents on a shared host", () => {
  it("keeps writing after the host restarts instead of reporting success into a dead socket", async () => {
    await startServer();
    const a = await agent("Alpha");
    expect((await call(a, "append_document", { path: "plan.md", text: "\nBefore restart.\n" })).ok).toBe(true);
    await expect.poll(() => onDisk("plan.md")).toContain("Before restart.");

    await server.close();
    await startServer();

    const after = await call(a, "append_document", { path: "plan.md", text: "\nAfter restart.\n" });
    expect(after.ok, after.text).toBe(true);
    await expect.poll(() => onDisk("plan.md"), { timeout: 5000 }).toContain("After restart.");
    const text = await onDisk("plan.md");
    // Reconnecting with the old document would merge it in as concurrent text and double it.
    expect(text.split("Before restart.").length).toBe(2);
    expect(text.split("# Plan").length).toBe(2);
  });

  it("reads what the host has now, not what it had before a restart", async () => {
    await startServer();
    const a = await agent("Alpha");
    expect((await call(a, "read_document", { path: "plan.md" })).text).toContain("Intro.");
    await server.close();
    await writeFile(join(dir, "plan.md"), "# Plan\n\nRewritten while the host was down.\n", "utf8");
    await startServer();
    const read = await call(a, "read_document", { path: "plan.md" });
    expect(read.text).toContain("Rewritten while the host was down.");
    expect(read.text).not.toContain("Intro.");
  });

  it("lands an agent's next edit after one of its edits was refused", async () => {
    await startServer({ appendOnlyLogs: ["progress.md"] });
    const a = await agent("Alpha");
    const refused = await call(a, "edit_document", { path: "progress.md", old_text: "- one", new_text: "- rewritten" });
    expect(refused.ok).toBe(false);

    const next = await call(a, "append_document", { path: "progress.md", text: "- two\n" });
    expect(next.ok, next.text).toBe(true);
    await expect.poll(() => onDisk("progress.md"), { timeout: 5000 }).toContain("- two");
    // And the agent must not go on believing its refused text is there.
    const read = await call(a, "read_document", { path: "progress.md" });
    expect(read.text).not.toContain("rewritten");
    expect(read.text).toContain("- one");
  });

  it("does not let a refused edit hide another agent's work from it", async () => {
    await startServer({ appendOnlyLogs: ["progress.md"] });
    const a = await agent("Alpha");
    const b = await agent("Beta");
    await call(a, "edit_document", { path: "progress.md", old_text: "- one", new_text: "- rewritten" });
    expect((await call(b, "append_document", { path: "progress.md", text: "- from beta\n" })).ok).toBe(true);
    await expect.poll(async () => (await call(a, "read_document", { path: "progress.md" })).text, { timeout: 5000 })
      .toContain("- from beta");
  });
});

describe("many writers on one document", () => {
  it("converges every peer and the file on disk under concurrent edits", async () => {
    await startServer();
    const authors: Author[] = ["Ann", "Bo", "Cy", "Di", "Ed"].map((name) => ({
      id: name.toLowerCase(), name, color: "#2f9e44", kind: name === "Cy" ? "agent" : "human",
    }));
    for (const author of authors) {
      const s = new AgentSession(`http://127.0.0.1:${port}`, "plan.md", author);
      sessions.push(s);
      await s.connect();
    }
    // Seeded so a failure reproduces exactly.
    let seed = 7;
    const random = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
    const tokens: string[] = [];
    for (let round = 0; round < 60; round++) {
      for (const [i, s] of sessions.entries()) {
        const length = s.text.length;
        if (random(5) === 0 && length > 20) {
          s.text.delete(random(length - 5), 1 + random(3));
        } else {
          const token = `<${i}.${round}>`;
          tokens.push(token);
          insertAttributed(s.text, random(length + 1), token, authors[i]!);
        }
      }
      if (round % 10 === 0) await sleep(5);
    }
    const expected = (): string => server.vault.getDoc("plan.md").text.toString();
    await expect.poll(() => sessions.every((s) => s.text.toString() === expected()), { timeout: 5000 }).toBe(true);
    await expect.poll(() => onDisk("plan.md"), { timeout: 5000 }).toBe(expected());
  });
});

describe("team tools", () => {
  it("finds work assigned to the agent and ticks it off as itself", async () => {
    await writeFile(join(dir, "tasks.md"), "# Tasks\n\n- [ ] Write tests @Alpha\n- [ ] Design @Heet\n", "utf8");
    await startServer();
    const a = await agent("Alpha");
    const mine = await call(a, "list_tasks", { owner: "alpha" });
    expect(mine.text).toBe("tasks.md:3: - [ ] Write tests @Alpha");

    const done = await call(a, "set_task", { path: "tasks.md", line: 3, task: "- [ ] Write tests @Alpha", done: true });
    expect(done.ok, done.text).toBe(true);
    await expect.poll(() => onDisk("tasks.md")).toContain("- [x] Write tests @Alpha");
    expect((await call(a, "list_tasks", { owner: "alpha" })).text).toContain("No open tasks for @alpha");

    const stale = await call(a, "set_task", { path: "tasks.md", line: 4, task: "- [ ] Design @Someone", done: true });
    expect(stale.ok).toBe(false);
    expect(await onDisk("tasks.md")).toContain("- [ ] Design @Heet");
  });

  it("shows the agent who else is here and what has happened", async () => {
    await startServer();
    const a = await agent("Alpha");
    const b = await agent("Beta");
    await call(b, "append_document", { path: "plan.md", text: "\nBeta was here.\n" });
    await expect.poll(async () => (await call(a, "who_is_here", {})).text).toContain("Beta (agent)");
    await expect.poll(async () => (await call(a, "list_activity", { path: "plan.md" })).text).toMatch(/edit plan\.md Beta \(agent, via mcp\) \+\d+/);
  });
});

describe("an agent whose connection goes silent", () => {
  it("reads and writes the host's current document once it can reach it again", async () => {
    const { connect, createServer } = await import("node:net");
    await startServer();
    let silent = false;
    const sockets = new Set<import("node:net").Socket>();
    const proxy = createServer((client) => {
      const upstream = connect(port, "127.0.0.1");
      // Silence belongs to the connection, as when a tunnel drops one: new ones still work.
      let dead = false;
      sockets.add(client); sockets.add(upstream);
      client.on("data", (d) => { dead ||= silent; if (!dead) upstream.write(d); });
      upstream.on("data", (d) => { dead ||= silent; if (!dead) client.write(d); });
      for (const s of [client, upstream]) s.on("error", () => {});
      client.on("close", () => upstream.destroy());
    });
    await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
    const real = port;
    port = (proxy.address() as { port: number }).port;
    const a = await agent("Alpha");
    port = real;
    expect((await call(a, "read_document", { path: "plan.md" })).text).toContain("Intro.");

    silent = true;
    server.vault.getDoc("plan.md").text.insert(0, "Changed meanwhile.\n");
    await sleep(200);
    silent = false;
    const read = await call(a, "read_document", { path: "plan.md" });
    expect(read.text).toContain("Changed meanwhile.");
    const wrote = await call(a, "append_document", { path: "plan.md", text: "\nBack again.\n" });
    expect(wrote.ok, wrote.text).toBe(true);
    await expect.poll(() => onDisk("plan.md")).toContain("Back again.");
    for (const s of sockets) s.destroy();
    await new Promise((done) => proxy.close(done));
  }, 30_000);
});
