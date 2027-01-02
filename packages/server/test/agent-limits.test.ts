import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import WebSocket from "ws";
import { readSyncMessage, writeSyncStep1, writeUpdate } from "y-protocols/sync";
import * as Y from "yjs";
import { acceptSuggestion, CommentStore, committedText, insertAttributed, pendingSuggestions, proposeDelete, readPolicy, writePolicy, type Author } from "@quire/bridge";
import { QuireServer } from "../src/index.js";

/** Limits on agents hold for any client, because the host checks them and not the client. */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let dir: string;
let server: QuireServer;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-limits-"));
  await writeFile(join(dir, "plan.md"), "# Plan\n\nShip on Friday. The team is small.\n");
  server = await QuireServer.start({ root: dir, port: 0, git: false });
});
afterEach(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

/** A raw connection, so nothing but the host stands between it and the document. */
async function connect(agent: boolean, options: { id?: string; path?: string; doc?: Y.Doc } = {}) {
  const doc = options.doc ?? new Y.Doc();
  const url = new URL(`ws://127.0.0.1:${server.port}/sync?doc=${options.path ?? "plan.md"}`);
  if (agent) url.searchParams.set("kind", "agent");
  if (options.id !== undefined) url.searchParams.set("agent", options.id);
  const ws = new WebSocket(url.toString(), { headers: { Origin: `http://127.0.0.1:${server.port}` } });
  const notices: string[] = [];
  await new Promise((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });
  ws.on("message", (data: Buffer) => {
    const dec = decoding.createDecoder(new Uint8Array(data));
    const type = decoding.readVarUint(dec);
    if (type === 3) { notices.push(decoding.readVarString(dec)); return; }
    if (type !== 0) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    readSyncMessage(dec, enc, doc, "peer");
    if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
  });
  const step1 = encoding.createEncoder();
  encoding.writeVarUint(step1, 0);
  writeSyncStep1(step1, doc);
  ws.send(encoding.toUint8Array(step1));
  await sleep(300);
  const send = (update: Uint8Array) => {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    writeUpdate(enc, update);
    ws.send(encoding.toUint8Array(enc));
  };
  doc.on("update", (update: Uint8Array, origin: unknown) => { if (origin !== "peer") send(update); });
  return { doc, notices, send, comments: new CommentStore(doc), text: doc.getText("content"), close: () => ws.close() };
}
const hostPolicy = () => readPolicy(server.vault.getDoc("plan.md").doc);
const hostComments = () => new CommentStore(server.vault.getDoc("plan.md").doc).list();

it("lets an agent tighten its limits but never relax them", async () => {
  writePolicy(server.vault.getDoc("plan.md").doc, { mode: "propose" });
  const agent = await connect(true);
  writePolicy(agent.doc, { maxDeletes: 50_000, mode: "edit" });
  await sleep(300);
  expect(agent.notices).toEqual(["An agent cannot relax its own limits (mode, delete budget). A person can change them in the Insight panel."]);
  expect(hostPolicy()).toMatchObject({ mode: "propose", maxDeletes: 2_000 });
  agent.close();

  const again = await connect(true);
  writePolicy(again.doc, { maxDeletes: 100, maxOpenComments: 3 });
  await sleep(300);
  expect(again.notices).toEqual([]);
  expect(hostPolicy()).toMatchObject({ mode: "propose", maxDeletes: 100, maxOpenComments: 3 });
  writePolicy(again.doc, { maxOpenComments: 0 });
  await sleep(300);
  expect(again.notices).toEqual(["An agent cannot relax its own limits (open comment limit). A person can change them in the Insight panel."]);
  again.close();

  // A person can relax them.
  const person = await connect(false);
  writePolicy(person.doc, { mode: "edit", maxOpenComments: 0 });
  await sleep(300);
  expect(person.notices).toEqual([]);
  expect(hostPolicy()).toMatchObject({ mode: "edit", maxOpenComments: 0 });
  person.close();
});

it("does not let an agent loosen a limit by writing something meaningless", async () => {
  writePolicy(server.vault.getDoc("plan.md").doc, { mode: "propose", maxInserts: 10, lockedSections: ["Rules"] });
  for (const [key, value] of [["maxInserts", "lots"], ["maxInserts", Number.NaN], ["lockedSections", "Rules"]] as const) {
    const agent = await connect(true);
    agent.doc.getMap("agentPolicy").set(key, value);
    await sleep(200);
    expect(agent.notices).toEqual([expect.stringContaining("An agent cannot relax its own limits")]);
    agent.close();
  }
  const agent = await connect(true);
  agent.doc.getMap("agentPolicy").set("mode", "nonsense");
  await sleep(200);
  agent.close();
  expect(hostPolicy()).toMatchObject({ mode: "read-only", maxInserts: 10, lockedSections: ["Rules"] });
});

it("stops an agent at the open comment limit, and lets it carry on once some are answered", async () => {
  writePolicy(server.vault.getDoc("plan.md").doc, { maxOpenComments: 2 });
  const agent = await connect(true);
  const add = (body: string) => agent.comments.add({ text: agent.text, from: 0, to: 6, body, authorId: "agent-claude", authorName: "Claude" });
  add("One");
  add("Two");
  await sleep(300);
  const third = add("Three");
  await sleep(300);
  expect(agent.notices).toEqual(["You already have 2 open comments on this document, the most it allows. Wait for people to answer them, or resolve the ones that are done, before adding more."]);
  expect(hostComments().map((c) => c.body)).toEqual(["One", "Two"]);
  agent.close();
  void third;

  // Replies are answers, not new comments, and a person's comments never count.
  const fresh = await connect(true);
  const first = new CommentStore(fresh.doc).list()[0]!;
  new CommentStore(fresh.doc).reply(first.id, "Still open", "agent-claude", "Claude");
  await sleep(300);
  expect(fresh.notices).toEqual([]);
  new CommentStore(fresh.doc).setResolved(first.id, true);
  await sleep(300);
  new CommentStore(fresh.doc).add({ text: fresh.text, from: 0, to: 6, body: "Four", authorId: "agent-claude", authorName: "Claude" });
  await sleep(300);
  expect(fresh.notices).toEqual([]);
  expect(hostComments().filter((c) => !c.resolved).map((c) => c.body)).toEqual(["Two", "Four"]);
  fresh.close();

  const person = await connect(false);
  for (const body of ["A", "B", "C"]) new CommentStore(person.doc).add({ text: person.text, from: 0, to: 6, body, authorId: "u_heet", authorName: "Heet" });
  await sleep(300);
  expect(person.notices).toEqual([]);
  expect(hostComments().filter((c) => !c.resolved)).toHaveLength(5);
  person.close();
});

const claude: Author = { id: "agent-claude", name: "Claude", color: "#fff", kind: "agent" };
const heet: Author = { id: "u_heet", name: "Heet", color: "#000", kind: "human" };
const TEXT = "# Plan\n\nShip on Friday. The team is small.\n";
const host = () => server.vault.getDoc("plan.md");
const onlyPropose = "Agents can only propose changes to this document. Send the edit as a suggestion for a person to accept.";
const lockedOut = "\"Rules\" is locked against agent edits in this document.";

/** Do something as an agent on its own connection, and report what the host said. */
async function asAgent(act: (agent: Awaited<ReturnType<typeof connect>>) => void): Promise<string[]> {
  const agent = await connect(true);
  act(agent);
  await sleep(250);
  agent.close();
  return agent.notices;
}

it("takes no edit, suggestion or comment from an agent in read-only mode", async () => {
  writePolicy(host().doc, { mode: "read-only" });
  const readOnly = "This document is read-only for agents.";
  for (const act of [
    (a) => insertAttributed(a.text, 0, "RAW ", claude),
    (a) => insertAttributed(a.text, 0, "RAW ", claude, { suggestion: "s_0" }),
    (a) => { a.comments.add({ text: a.text, from: 0, to: 6, body: "Hm", authorId: claude.id, authorName: claude.name }); },
  ] satisfies Array<(a: Awaited<ReturnType<typeof connect>>) => void>) {
    expect(new Set(await asAgent(act))).toEqual(new Set([readOnly]));
  }
  expect(host().text.toString()).toBe(TEXT);
  expect(hostComments()).toEqual([]);
});

it("takes only suggestions in propose mode, whatever client sent the edit", async () => {
  writePolicy(host().doc, { mode: "propose" });
  expect(await asAgent((a) => insertAttributed(a.text, 0, "RAW ", claude))).toEqual([onlyPropose]);
  expect(await asAgent((a) => a.text.delete(0, 6))).toEqual([onlyPropose]);
  // Hiding a person's words by marking them as a suggestion would take them off disk too.
  expect(await asAgent((a) => a.text.format(8, 4, { si: "s_hide" }))).toEqual([onlyPropose]);
  expect(host().getContent()).toBe(TEXT);

  // Refused once, the agent can come back and do it properly.
  expect(await asAgent((a) => a.doc.transact(() => {
    proposeDelete(a.text, 16, 22, claude, "s_1");
    insertAttributed(a.text, 22, "Monday", claude, { suggestion: "s_1" });
  }))).toEqual([]);
  expect(pendingSuggestions(host().text)).toEqual(["s_1"]);
  expect(host().getContent()).toBe(TEXT);

  // Accepting is the person's part.
  expect(await asAgent((a) => acceptSuggestion(a.text, "s_1"))).toEqual([onlyPropose]);
  const person = await connect(false);
  acceptSuggestion(person.text, "s_1");
  insertAttributed(person.text, person.text.length, "Typed by a person.\n", heet);
  await sleep(250);
  expect(person.notices).toEqual([]);
  expect(host().getContent()).toBe(TEXT.replace("Friday", "Monday") + "Typed by a person.\n");
  person.close();
});

it("keeps agents out of locked sections, and people free to edit them", async () => {
  const start = "# Plan\n\nIntro.\n\n# Rules\n\nDo not touch.\n\n# Notes\n\nOpen.\n";
  host().doc.transact(() => { host().text.delete(0, host().text.length); host().text.insert(0, start); });
  writePolicy(host().doc, { lockedSections: ["Rules"] });
  const at = (words: string) => start.indexOf(words);

  const refused: Array<[string, (a: Awaited<ReturnType<typeof connect>>) => void]> = [
    ["typing inside", (a) => insertAttributed(a.text, at("not touch"), "RAW ", claude)],
    ["suggesting inside", (a) => insertAttributed(a.text, at("not touch"), "RAW ", claude, { suggestion: "s_2" })],
    ["proposing a deletion inside", (a) => proposeDelete(a.text, at("Do not"), at("Do not") + 6, claude, "s_3")],
    ["adding to its end", (a) => insertAttributed(a.text, at("# Notes"), "More.\n\n", claude)],
    ["renaming its heading", (a) => insertAttributed(a.text, at("Rules"), "Old ", claude)],
    ["joining its heading to the line before", (a) => a.text.delete(at("# Rules") - 2, 2)],
    ["removing the heading that ends it", (a) => a.text.delete(at("# Notes"), 2)],
    ["removing it", (a) => a.text.delete(at("# Rules"), at("# Notes") - at("# Rules"))],
  ];
  for (const [what, act] of refused) expect([what, await asAgent(act)]).toEqual([what, [lockedOut]]);
  expect(host().text.toString()).toBe(start);
  expect(pendingSuggestions(host().text)).toEqual([]);

  // Everywhere else is open, including right beside the section.
  expect(await asAgent((a) => insertAttributed(a.text, at("# Rules"), "Before.\n\n", claude))).toEqual([]);
  expect(await asAgent((a) => insertAttributed(a.text, a.text.length, "After.\n", claude))).toEqual([]);
  const person = await connect(false);
  insertAttributed(person.text, person.text.toString().indexOf("Do not"), "Please. ", heet);
  await sleep(250);
  expect(person.notices).toEqual([]);
  expect(host().getContent()).toBe(start.replace("# Rules", "Before.\n\n# Rules").replace("Do not", "Please. Do not") + "After.\n");
  person.close();
}, 30_000);

/** A harmless suggestion, then a direct edit that Yjs cannot place without it. */
function dependentUpdates(): [Uint8Array, Uint8Array] {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(host().doc));
  const updates: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array) => updates.push(update));
  insertAttributed(doc.getText("content"), 0, "Maybe. ", claude, { suggestion: "s_4" });
  insertAttributed(doc.getText("content"), 3, "RAW ", claude);
  return updates as [Uint8Array, Uint8Array];
}

it("cannot be got round by sending edits out of order", async () => {
  writePolicy(host().doc, { mode: "propose" });
  const [first, second] = dependentUpdates();
  const notices = await asAgent((a) => { a.send(second); a.send(first); });
  expect(notices).toEqual(["This edit builds on one the document does not have. Read the document again before retrying."]);
  expect(host().getContent()).toBe(TEXT);
  expect(host().text.toString()).toBe(`Maybe. ${TEXT}`);
});

it("judges an edit that was waiting since before the limit was set", async () => {
  const [first, second] = dependentUpdates();
  expect(await asAgent((a) => a.send(second))).toEqual([]);
  writePolicy(host().doc, { mode: "propose" });
  expect(await asAgent((a) => a.send(first))).toEqual([onlyPropose]);
  expect(host().getContent()).toBe(TEXT);
});

it("refuses an edit it cannot read", async () => {
  writePolicy(host().doc, { mode: "propose" });
  expect(await asAgent((a) => a.send(new Uint8Array([9, 9, 9, 9, 9])))).toHaveLength(1);
  expect(committedText(host().text)).toBe(TEXT);
});

describe("budgets", () => {
  const spentOut = "Insertion budget exhausted (10 characters). A person can raise or reset it in the Insight panel.";
  /** Connect, type some text, leave, and report whether the host took it. */
  async function type(words: string, id?: string, path = "plan.md"): Promise<boolean> {
    const agent = await connect(true, { path, ...(id === undefined ? {} : { id }) });
    insertAttributed(agent.text, 0, words, claude);
    await sleep(200);
    agent.close();
    if (agent.notices.length) expect(agent.notices).toEqual([spentOut]);
    return agent.notices.length === 0;
  }
  beforeEach(() => { writePolicy(host().doc, { maxInserts: 10 }); });

  it("are not renewed by reconnecting", async () => {
    expect(await type("12345678", "agent-a")).toBe(true);
    expect(await type("abcdefgh", "agent-a")).toBe(false);
    expect(await type("ABCDEFGH", "agent-a")).toBe(false);
    // An empty room is released after a while, and the budget must not go with it.
    server.rooms.get("plan.md")!.destroy();
    server.rooms.delete("plan.md");
    expect(await type("ABCDEFGH", "agent-a")).toBe(false);
    // What was refused is not charged, so the rest of the budget is still there.
    expect(await type("12", "agent-a")).toBe(true);
  });

  it("belong to one agent on one document", async () => {
    await writeFile(join(dir, "other.md"), "# Other\n");
    await expect.poll(() => server.vault.list()).toContain("other.md");
    writePolicy(server.vault.getDoc("other.md").doc, { maxInserts: 10 });
    expect(await type("12345678", "agent-a")).toBe(true);
    expect(await type("12345678", "agent-b")).toBe(true);
    expect(await type("12345678", "agent-a", "other.md")).toBe(true);
    expect(await type("12345678", "agent-a", "other.md")).toBe(false);
  });

  it("are shared by agents that do not say who they are", async () => {
    expect(await type("12345678")).toBe(true);
    expect(await type("12345678", "")).toBe(false);
    expect(await type("12345678", "x".repeat(200))).toBe(false);
  });

  it("do not charge a returning client again for deletions it already made", async () => {
    writePolicy(host().doc, { maxDeletes: 10 });
    const first = await connect(true, { id: "agent-a" });
    first.text.delete(0, 7);
    await sleep(200);
    first.close();
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(first.doc));
    const second = await connect(true, { id: "agent-a", doc });
    second.text.delete(0, 3);
    await sleep(200);
    expect(second.notices).toEqual([]);
    expect(host().getContent()).toBe(TEXT.slice(10));
    second.close();
  });
});

describe("a contract for agents", () => {
  const START = "# Plan\n\nShip on Friday. The team is small.\n\n## Notes\n\nCosts rose 25% to 40.\n";
  const edit = async (peer: Awaited<ReturnType<typeof connect>>, from: string, to: string) => {
    const at = peer.text.toString().indexOf(from);
    peer.doc.transact(() => { peer.text.delete(at, from.length); peer.text.insert(at, to); });
    await sleep(250);
  };
  beforeEach(() => { const { text } = server.vault.getDoc("plan.md"); text.delete(0, text.length); text.insert(0, START); });
  const now = () => server.vault.getDoc("plan.md").text.toString();

  it("keeps everything outside the sections agents may change", async () => {
    writePolicy(server.vault.getDoc("plan.md").doc, { onlySections: ["Notes"] });
    const agent = await connect(true);
    await edit(agent, "Friday", "Monday");
    expect(agent.notices).toEqual(['Agents may only change "Notes" in this document.']);
    agent.close();
    const again = await connect(true);
    await edit(again, "Costs rose", "Spending grew");
    expect(again.notices).toEqual([]);
    again.close();
    const person = await connect(false);
    await edit(person, "Friday", "Monday");
    expect(person.notices).toEqual([]);
    expect(now()).toBe(START.replace("Friday", "Monday").replace("Costs rose", "Spending grew"));
    person.close();
  });

  it("does not let an agent lose what it must keep", async () => {
    writePolicy(server.vault.getDoc("plan.md").doc, { keep: ["numbers"] });
    const agent = await connect(true);
    await edit(agent, "Costs rose 25% to 40.", "Costs rose 52% to 40.");
    expect(agent.notices).toEqual([expect.stringContaining('This edit loses or moves "25%".')]);
    agent.close();
    const again = await connect(true);
    await edit(again, "Costs rose 25% to 40.", "Costs went up by 25%, to 40.");
    expect(again.notices).toEqual([]);
    again.close();
    const person = await connect(false);
    await edit(person, "25%", "26%");
    expect(now()).toBe(START.replace("rose 25% to 40", "went up by 26%, to 40"));
    person.close();
  });

  it("cannot be relaxed by an agent, or broken with something unreadable", async () => {
    writePolicy(server.vault.getDoc("plan.md").doc, { onlySections: ["Notes"], keep: ["numbers"] });
    for (const change of [{ onlySections: [] }, { onlySections: ["Notes", "Plan"] }, { keep: [] }]) {
      const agent = await connect(true);
      writePolicy(agent.doc, change);
      await sleep(200);
      expect(agent.notices).toEqual([expect.stringContaining("An agent cannot relax its own limits")]);
      agent.close();
    }
    const agent = await connect(true);
    agent.doc.getMap("agentPolicy").set("keep", "nonsense");
    await sleep(200);
    agent.close();
    expect(hostPolicy()).toMatchObject({ mode: "edit", onlySections: ["Notes"], keep: ["numbers"] });
  });

  it("says in Activity which facts an allowed edit changed, and not when a person did it", async () => {
    const lost = async () => ((await (await fetch(`http://127.0.0.1:${server.port}/api/activity?doc=plan.md`)).json()) as { events: Array<{ kind: string; actorKind: string; lost?: string[] }> })
      .events.filter((e) => e.kind === "edit").map((e) => e.lost ?? null);
    const person = await connect(false);
    await edit(person, "40", "41");
    expect(await lost()).toEqual([null]);
    person.close();
    const agent = await connect(true);
    await edit(agent, "Ship on", "Release on");
    expect((await lost())[0]).toBeNull();
    await edit(agent, "25% to 41", "52% to 41");
    expect((await lost())[0]).toEqual(["25%"]);
    agent.close();
  });
});
