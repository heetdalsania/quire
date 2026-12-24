import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import WebSocket from "ws";
import { readSyncMessage, writeSyncStep1, writeUpdate } from "y-protocols/sync";
import * as Y from "yjs";
import { CommentStore, readPolicy, writePolicy } from "@quire/bridge";
import { QuireServer } from "../src/index.js";

/** Agents cannot relax their own leash, and cannot bury a document in comments. */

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
async function connect(agent: boolean) {
  const doc = new Y.Doc();
  const url = new URL(`ws://127.0.0.1:${server.port}/sync?doc=plan.md`);
  if (agent) url.searchParams.set("kind", "agent");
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
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin === "peer") return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    writeUpdate(enc, update);
    ws.send(encoding.toUint8Array(enc));
  });
  return { doc, notices, comments: new CommentStore(doc), text: doc.getText("content"), close: () => ws.close() };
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
