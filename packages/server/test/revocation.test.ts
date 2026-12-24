import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import WebSocket from "ws";
import { QuireServer } from "../src/index.js";

let dir: string;
let server: QuireServer;
let base: string;
const start = async (heartbeatMs?: number): Promise<void> => {
  server = await QuireServer.start({ root: dir, port: 0, git: false, ...(heartbeatMs ? { heartbeatMs } : {}) });
  base = `http://127.0.0.1:${server.port}`;
};
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-revoke-"));
  await writeFile(join(dir, "plan.md"), "# Plan\n");
});
afterEach(async () => { await server.close(); await rm(dir, { recursive: true, force: true }); });

const connect = async (token: string): Promise<{ closed: () => boolean }> => {
  const ws = new WebSocket(`${base.replace("http", "ws")}/sync?doc=plan.md&share=${token}`);
  let closed = false;
  ws.on("close", () => { closed = true; });
  await new Promise((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });
  return { closed: () => closed };
};
const events = async (token: string): Promise<{ ended: () => boolean }> => {
  const res = await fetch(`${base}/api/events?share=${token}`);
  let ended = false;
  void (async () => { try { for await (const _ of res.body!) { /* drain */ } } catch { /* cut off */ } ended = true; })();
  return { ended: () => ended };
};

it("disconnects the people using a link when it is revoked, and nobody else", async () => {
  // The usual 30 second heartbeat, so only revoking can disconnect anyone, and does so at once.
  await start();
  const mine = server.shares.create({ role: "edit" });
  const theirs = server.shares.create({ role: "edit" });
  const [a, b, stream] = [await connect(mine.token), await connect(theirs.token), await events(mine.token)];
  await fetch(`${base}/api/share?token=${mine.token}`, { method: "DELETE" });
  await expect.poll(a.closed).toBe(true);
  await expect.poll(stream.ended).toBe(true);
  await new Promise((r) => setTimeout(r, 150));
  expect(b.closed()).toBe(false);
});

it("disconnects the people using a link when it expires", async () => {
  await start(500);
  const share = server.shares.create({ role: "edit", ttlMs: 1500 });
  const [a, stream] = [await connect(share.token), await events(share.token)];
  expect(a.closed()).toBe(false);
  await expect.poll(a.closed, { timeout: 6000 }).toBe(true);
  await expect.poll(stream.ended).toBe(true);
}, 15_000);
