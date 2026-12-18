import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import WebSocket from "ws";
import { readSyncMessage, writeSyncStep1, writeUpdate } from "y-protocols/sync";
import * as Y from "yjs";
import { SignoffStore } from "@quire/bridge";
import { QuireServer } from "../src/index.js";

/** Only a person can approve, any person with at least comment access may, and it is logged. */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let dir: string;
let server: QuireServer;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-signoff-"));
  await writeFile(join(dir, "plan.md"), "# Plan\n\nShip on Friday.\n");
  server = await QuireServer.start({ root: dir, port: 0, git: false });
});
afterEach(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

async function signOff(options: { share?: string; agent?: boolean }): Promise<string[]> {
  const doc = new Y.Doc();
  const url = new URL(`ws://127.0.0.1:${server.port}/sync?doc=plan.md`);
  if (options.share) url.searchParams.set("share", options.share);
  if (options.agent) url.searchParams.set("kind", "agent");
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
  new SignoffStore(doc).approve(doc.getText("content"), { id: "u_x", name: options.agent ? "Claude" : "Arun" });
  await sleep(300);
  ws.close();
  return notices;
}

const approvals = () => {
  const handle = server.vault.getDoc("plan.md");
  return new SignoffStore(handle.doc).list(handle.text).map((s) => s.name);
};

it("lets a reviewer with a comment link approve", async () => {
  const share = server.shares.create({ role: "comment", path: "plan.md" });
  expect(await signOff({ share: share.token })).toEqual([]);
  expect(approvals()).toEqual(["Arun"]);
  expect(server.activity.list()[0]).toMatchObject({ kind: "signoff", actor: "", detail: "approved", path: "plan.md" });
});

it("refuses an agent's approval, and a view link's", async () => {
  expect(await signOff({ agent: true })).toEqual(["Only a person can sign off a document."]);
  const view = server.shares.create({ role: "view", path: "plan.md" });
  expect(await signOff({ share: view.token })).toEqual(["This share link is read-only."]);
  expect(approvals()).toEqual([]);
});
