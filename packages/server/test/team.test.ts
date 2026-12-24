import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import WebSocket from "ws";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import { readSyncMessage, writeSyncStep1, writeUpdate } from "y-protocols/sync";
import * as Y from "yjs";
import { QuireServer } from "../src/index.js";
import { ActivityLog } from "../src/activity.js";
import { locateTask, parseTasks } from "../src/tasks.js";

let dir: string;
let server: QuireServer;
let base: string;
const peers: Array<{ close(): void }> = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-team-"));
  await writeFile(join(dir, "plan.md"), "# Plan\n\n- [ ] Draft the API @Arun\n- [x] Pick a name @Heet\n", "utf8");
  await writeFile(join(dir, "notes.md"), "# Notes\n\n```md\n- [ ] not a task @Nobody\n```\n- [ ] Review notes @arun @Claude\n", "utf8");
  server = await QuireServer.start({ root: dir, port: 0, git: false });
  base = `http://127.0.0.1:${server.port}`;
});
afterEach(async () => {
  for (const peer of peers.splice(0)) peer.close();
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

/** A minimal collaborator speaking the real sync protocol. */
async function peer(path: string, user: { id: string; name: string; kind?: "human" | "agent" }, share?: string) {
  const url = new URL(`/sync?doc=${encodeURIComponent(path)}`, base.replace("http", "ws"));
  if (user.kind === "agent") url.searchParams.set("kind", "agent");
  if (share) url.searchParams.set("share", share);
  const ws = new WebSocket(url);
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  const send = (bytes: Uint8Array) => { if (ws.readyState === WebSocket.OPEN) ws.send(bytes); };
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin === ws) return;
    const enc = encoding.createEncoder(); encoding.writeVarUint(enc, 0); writeUpdate(enc, update); send(encoding.toUint8Array(enc));
  });
  awareness.on("update", ({ added, updated, removed }: Record<string, number[]>, origin: unknown) => {
    if (origin === ws) return;
    const enc = encoding.createEncoder(); encoding.writeVarUint(enc, 1);
    encoding.writeVarUint8Array(enc, encodeAwarenessUpdate(awareness, [...added!, ...updated!, ...removed!]));
    send(encoding.toUint8Array(enc));
  });
  let synced!: () => void;
  const ready = new Promise<void>((resolve) => { synced = resolve; });
  ws.on("message", (data: Buffer) => {
    const decoder = decoding.createDecoder(new Uint8Array(data));
    const type = decoding.readVarUint(decoder);
    if (type === 0) {
      const enc = encoding.createEncoder(); encoding.writeVarUint(enc, 0);
      if (readSyncMessage(decoder, enc, doc, ws) === 1) synced();
      if (encoding.length(enc) > 1) send(encoding.toUint8Array(enc));
    } else if (type === 1) applyAwarenessUpdate(awareness, decoding.readVarUint8Array(decoder), ws);
  });
  await new Promise<void>((resolve) => ws.once("open", () => resolve()));
  const enc = encoding.createEncoder(); encoding.writeVarUint(enc, 0); writeSyncStep1(enc, doc); send(encoding.toUint8Array(enc));
  await ready;
  awareness.setLocalStateField("user", { id: user.id, name: user.name, color: "#2f9e44", kind: user.kind ?? "human" });
  const handle = { doc, text: doc.getText("content"), awareness, close: () => { awareness.destroy(); ws.close(); } };
  peers.push(handle);
  return handle;
}

const get = async <T>(path: string): Promise<T> => (await fetch(base + path)).json() as Promise<T>;
const post = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const share = async (role: string, path?: string): Promise<string> =>
  ((await (await fetch(`${base}/api/share?role=${role}${path ? `&path=${path}` : ""}`, { method: "POST" })).json()) as { token: string }).token;

describe("tasks in plain Markdown", () => {
  it("reads checkboxes and their @owners, ignoring fenced examples", () => {
    const tasks = parseTasks("notes.md", "- [ ] One @Ann\n```\n- [ ] fenced @X\n```\n1. [x] Two @bo.b @Cy.\n  * [ ] Nested\n");
    expect(tasks.map((t) => [t.line, t.text, t.done, t.owners])).toEqual([
      [1, "One @Ann", false, ["Ann"]],
      [5, "Two @bo.b @Cy.", true, ["bo.b", "Cy"]],
      [6, "Nested", false, []],
    ]);
  });

  it("finds a task by its text after lines above it moved", () => {
    const markdown = "intro\n\nadded later\n- [ ] Ship it\n";
    expect(locateTask(markdown, 2, "- [ ] Ship it")).toMatchObject({ start: "intro\n\nadded later\n".length, task: { done: false } });
    expect(locateTask(markdown, 2, "- [ ] Gone")).toBeNull();
    expect(locateTask("```\n- [ ] Ship it\n```\n", 2, "- [ ] Ship it")).toBeNull();
  });

  it("lists open tasks across the vault, filtered by owner case-insensitively", async () => {
    const all = await get<{ tasks: Array<{ path: string; text: string }> }>("/api/tasks");
    expect(all.tasks.map((t) => t.text)).toEqual(["Review notes @arun @Claude", "Draft the API @Arun"].sort((a, b) =>
      all.tasks.findIndex((t) => t.text === a) - all.tasks.findIndex((t) => t.text === b)));
    expect(all.tasks).toHaveLength(2);
    const mine = await get<{ tasks: Array<{ text: string }> }>("/api/tasks?owner=ARUN");
    expect(mine.tasks).toHaveLength(2);
    const done = await get<{ tasks: Array<{ text: string }> }>("/api/tasks?state=done");
    expect(done.tasks.map((t) => t.text)).toEqual(["Pick a name @Heet"]);
  });

  it("ticks a task in the live document, attributed to the person, and logs it", async () => {
    const watcher = await peer("plan.md", { id: "u_watch1", name: "Watcher" });
    const res = await post("/api/tasks", {
      path: "plan.md", line: 3, source: "- [ ] Draft the API @Arun", done: true, actor: { id: "u_arun1", name: "Arun" },
    });
    expect(res.status).toBe(200);
    await expect.poll(() => watcher.text.toString()).toContain("- [x] Draft the API @Arun");
    expect(await readFile(join(dir, "plan.md"), "utf8")).toContain("- [x] Draft the API @Arun");
    const activity = await get<{ events: Array<{ kind: string; actor: string; detail: string }> }>("/api/activity?doc=plan.md");
    expect(activity.events[0]).toMatchObject({ kind: "task", actor: "Arun", detail: "Completed: Draft the API @Arun" });
  });

  it("refuses stale, anonymous and read-only task changes", async () => {
    const task = { path: "plan.md", line: 3, source: "- [ ] Draft the API @Arun", done: true };
    expect((await post("/api/tasks", { ...task, source: "- [ ] Something else" , actor: { id: "u_arun1", name: "Arun" } })).status).toBe(409);
    expect((await post("/api/tasks", { ...task, actor: { id: "u_arun1", name: "" } })).status).toBe(400);
    const view = await share("view");
    expect((await fetch(`${base}/api/tasks?share=${view}`, { method: "POST", body: JSON.stringify({ ...task, actor: { id: "u_x1234", name: "V" } }) })).status).toBe(403);
    expect(await readFile(join(dir, "plan.md"), "utf8")).toContain("- [ ] Draft the API @Arun");
  });

  it("only shows a scoped link the tasks in its own document", async () => {
    const scoped = await share("view", "plan.md");
    const result = await get<{ tasks: Array<{ path: string }> }>(`/api/tasks?state=all&share=${scoped}`);
    expect(new Set(result.tasks.map((t) => t.path))).toEqual(new Set(["plan.md"]));
  });
});

describe("vault presence", () => {
  it("reports who is in each document with the id they chose, without cursor noise", async () => {
    await peer("plan.md", { id: "u_ann001", name: "Ann" });
    await peer("notes.md", { id: "u_bo0001", name: "Bo" });
    await peer("notes.md", { id: "agent-claude", name: "Claude", kind: "agent" });
    await expect.poll(async () => {
      const { presence } = await get<{ presence: Record<string, Array<{ id: string; name: string; kind: string }>> }>("/api/presence");
      return Object.fromEntries(Object.entries(presence).map(([path, people]) => [path, people.map((p) => `${p.name}:${p.id}:${p.kind}`).sort()]));
    }).toEqual({ "plan.md": ["Ann:u_ann001:human"], "notes.md": ["Bo:u_bo0001:human", "Claude:agent-claude:agent"] });
  });

  it("does not reveal other documents to a scoped link", async () => {
    await peer("plan.md", { id: "u_ann001", name: "Ann" });
    await peer("notes.md", { id: "u_bo0001", name: "Bo" });
    const scoped = await share("view", "notes.md");
    await expect.poll(async () => Object.keys((await get<{ presence: object }>(`/api/presence?share=${scoped}`)).presence)).toEqual(["notes.md"]);
  });

  it("drops people when they leave", async () => {
    const ann = await peer("plan.md", { id: "u_ann001", name: "Ann" });
    await expect.poll(async () => Object.keys((await get<{ presence: object }>("/api/presence")).presence)).toEqual(["plan.md"]);
    ann.close();
    await expect.poll(async () => Object.keys((await get<{ presence: object }>("/api/presence")).presence)).toEqual([]);
  });
});

describe("activity", () => {
  it("records who edited, via what, and coalesces their typing", async () => {
    const claude = await peer("plan.md", { id: "agent-claude", name: "Claude", kind: "agent" });
    const ann = await peer("plan.md", { id: "u_ann001", name: "Ann" });
    await new Promise((r) => setTimeout(r, 100));
    claude.text.insert(claude.text.length, "Agent line.\n");
    for (const ch of "Hello") ann.text.insert(0, ch);
    await expect.poll(async () => {
      const { events } = await get<{ events: Array<{ kind: string; actor: string; via: string; inserted?: number }> }>("/api/activity?doc=plan.md");
      return events.filter((e) => e.kind === "edit").map((e) => `${e.actor}/${e.via}/${e.inserted}`).sort();
    }).toEqual(["Ann/browser/5", "Claude/mcp/12"]);
  });

  it("does not call opening a document a comment, and does record a real one", async () => {
    const ann = await peer("plan.md", { id: "u_ann001", name: "Ann" });
    ann.doc.getMap("authors").set("u_ann001", { name: "Ann", color: "#2f9e44", kind: "human" });
    await new Promise((r) => setTimeout(r, 200));
    const kinds = async () => (await get<{ events: Array<{ kind: string }> }>("/api/activity?doc=plan.md")).events.map((e) => e.kind);
    expect(await kinds()).toEqual(["joined"]);
    const { CommentStore } = await import("@quire/bridge");
    new CommentStore(ann.doc).add({ text: ann.text, from: 0, to: 4, body: "Why?", authorId: "u_ann001", authorName: "Ann" });
    await expect.poll(kinds).toEqual(["comment", "joined"]);
    ann.text.delete(0, 2);
    await expect.poll(kinds).toEqual(["edit", "comment", "joined"]);
  });

  it("records refusals so a team can see what did not land", async () => {
    const view = await share("view");
    const reader = await peer("plan.md", { id: "u_view01", name: "Reader" }, view);
    await new Promise((r) => setTimeout(r, 100));
    reader.text.insert(0, "nope");
    await expect.poll(async () => (await get<{ events: Array<{ kind: string; actor: string }> }>("/api/activity?doc=plan.md")).events
      .find((e) => e.kind === "refused")?.actor).toBe("Reader");
  });

  it("forgets a reconnect blip instead of logging someone leaving and rejoining", () => {
    const log = new ActivityLog();
    log.record({ kind: "joined", path: "a.md", actor: "Ann", actorKind: "human", via: "browser", at: 1000 });
    log.record({ kind: "left", path: "a.md", actor: "Ann", actorKind: "human", via: "browser", at: 5000 });
    log.record({ kind: "joined", path: "a.md", actor: "Ann", actorKind: "human", via: "browser", at: 6000 });
    expect(log.list().map((e) => e.kind)).toEqual(["joined"]);
  });

  it("keeps history across a restart when persistence is on", async () => {
    await post("/api/tasks", { path: "plan.md", line: 3, source: "- [ ] Draft the API @Arun", done: true, actor: { id: "u_arun1", name: "Arun" } });
    await server.close();
    server = await QuireServer.start({ root: dir, port: 0, git: false });
    base = `http://127.0.0.1:${server.port}`;
    const { events } = await get<{ events: Array<{ kind: string }> }>("/api/activity");
    expect(events.some((e) => e.kind === "task")).toBe(true);
  });

  it("limits a scoped link to its own document's history", async () => {
    await post("/api/tasks", { path: "plan.md", line: 3, source: "- [ ] Draft the API @Arun", done: true, actor: { id: "u_arun1", name: "Arun" } });
    const scoped = await share("view", "notes.md");
    expect((await get<{ events: unknown[] }>(`/api/activity?share=${scoped}`)).events).toEqual([]);
    expect((await fetch(`${base}/api/activity?doc=plan.md&share=${scoped}`)).status).toBe(403);
  });
});


describe("presence colours", () => {
  it("never passes a sender's CSS through to other people", async () => {
    const ann = await peer("plan.md", { id: "u_ann001", name: "Ann" });
    ann.awareness.setLocalStateField("user", { id: "u_ann001", name: "Ann", kind: "human", color: "url(https://example.invalid/track)" });
    await expect.poll(async () => (await get<{ presence: Record<string, Array<{ color: string }>> }>("/api/presence")).presence["plan.md"]?.[0]?.color)
      .toBe("#888888");
  });
});

describe("heartbeat", () => {
  it("drops someone whose connection died without closing", async () => {
    await server.close();
    server = await QuireServer.start({ root: dir, port: 0, git: false, heartbeatMs: 500 });
    base = `http://127.0.0.1:${server.port}`;
    const { connect } = await import("node:net");
    const here = await peer("plan.md", { id: "u_here01", name: "Here" });
    // A raw socket that completes the handshake and then never answers anything again.
    const dead = connect(server.port, "127.0.0.1");
    dead.on("error", () => {});
    dead.write(`GET /sync?doc=plan.md HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    const room = () => server.rooms.get("plan.md")!;
    await expect.poll(() => room().size).toBe(2);
    await expect.poll(() => room().size, { timeout: 5000 }).toBe(1);
    // Two more beats, which someone still answering has to outlast.
    await new Promise((r) => setTimeout(r, 1100));
    expect(room().people().map((p) => p.name)).toEqual(["Here"]);
    here.close();
    dead.destroy();
  }, 15_000);
});
