import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import WebSocket from "ws";
import { QuireServer } from "../src/index.js";

/** Stop the whole process for a while, as a sleeping laptop or an overloaded machine does. */
const pause = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

it("does not drop people because the host itself was paused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quire-pause-"));
  await writeFile(join(dir, "plan.md"), "# Plan\n");
  const server = await QuireServer.start({ root: dir, port: 0, git: false, heartbeatMs: 400 });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/sync?doc=plan.md`, { headers: { Origin: `http://127.0.0.1:${server.port}` } });
    let closed = false;
    let pings = 0;
    ws.on("close", () => { closed = true; });
    // The answer to the first ping is on its way when the host stops, so it is read late.
    ws.on("ping", () => { if (++pings === 1) pause(1000); });
    await new Promise((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });
    await expect.poll(() => closed || pings >= 3, { timeout: 5000 }).toBe(true);
    expect(closed).toBe(false);
    ws.close();
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 10_000);
