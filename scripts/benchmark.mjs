/**
 * Measures how long Quire takes, on this machine, over the local network interface.
 *
 *   npm run benchmark                    about a minute; prints a summary and saves the raw numbers
 *   npm run benchmark -- --out runs/a.json
 *
 * It uses temporary vaults and removes them. The host runs in a process of its own, as it does in
 * use, so its memory can be read apart from the clients'. Nothing here fails on a slow result:
 * timings depend on the machine, and a test that fails on a busy one teaches people to ignore it.
 */
import { execFileSync, fork } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { cpus, loadavg, release, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { WebSocket } from "ws";
import { readSyncMessage, writeSyncStep1, writeUpdate } from "y-protocols/sync";
import * as Y from "yjs";

const self = fileURLToPath(import.meta.url);
const root = resolve(dirname(self), "..");
const load = (name) => import(join(root, "packages", name, "dist/src/index.js"));

// ---------------------------------------------------------------- the host, in its own process

async function host(dir) {
  const { QuireServer } = await load("server");
  const started = performance.now();
  const server = await QuireServer.start({ root: dir, port: 0, git: false, webRoot: join(root, "packages/web/dist") });
  const startMs = performance.now() - started;
  process.on("message", async (message) => {
    if (message === "memory") {
      // Twice: the first collection releases objects whose memory only the second can free.
      globalThis.gc();
      await new Promise((done) => setTimeout(done, 200));
      globalThis.gc();
      const { rss, heapUsed, external } = process.memoryUsage();
      process.send({ memory: { rss, heapUsed, external } });
    } else if (message === "stop") {
      await server.close();
      process.exit(0);
    }
  });
  process.on("disconnect", () => process.exit(0));
  process.send({ ready: { port: server.port, startMs } });
}

// ---------------------------------------------------------------- helpers

/** Text shaped like a document: a heading about every kilobyte, and ordinary paragraphs. */
function markdown(bytes) {
  const sentence = "The team agreed to review the plan on Friday and to keep the notes in one place. ";
  let out = "# Benchmark\n\n";
  for (let i = 1; out.length < bytes; i++) out += `## Section ${i}\n\n${sentence.repeat(6).trim()}\n\n${sentence.repeat(6).trim()}\n\n`;
  return `${out.slice(0, bytes - 1).trimEnd()}\n`;
}

/** Start a host on a new vault holding these files, use it, and leave nothing behind. */
async function withHost(files, use) {
  const dir = await mkdtemp(join(tmpdir(), "quire-benchmark-"));
  let child;
  try {
    await Promise.all(Object.entries(files).map(([path, text]) => writeFile(join(dir, path), text)));
    child = fork(self, ["--host", dir], { execArgv: ["--expose-gc"], stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exited = new Promise((done) => child.once("exit", done));
    const answer = (key) => new Promise((done, fail) => {
      const listen = (message) => { if (key in message) { child.off("message", listen); done(message[key]); } };
      child.on("message", listen);
      void exited.then(() => fail(new Error("The host stopped")));
    });
    const { port, startMs } = await answer("ready");
    const result = await use({ port, startMs, memory: () => { const reply = answer("memory"); child.send("memory"); return reply; } });
    child.send("stop");
    await exited;
    return result;
  } finally {
    child?.kill();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** A client that speaks the sync protocol and nothing else. Resolves when it has the document. */
async function connect(port, path, agent) {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  const url = new URL(`ws://127.0.0.1:${port}/sync`);
  url.searchParams.set("doc", path);
  if (agent) { url.searchParams.set("kind", "agent"); url.searchParams.set("agent", agent); }
  const started = performance.now();
  const ws = new WebSocket(url, { headers: { Origin: `http://127.0.0.1:${port}` } });
  const client = { doc, text, notices: [], openMs: 0, close: () => ws.terminate() };
  const send = (write) => {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    write(enc);
    ws.send(encoding.toUint8Array(enc));
  };
  await new Promise((done, fail) => {
    ws.on("error", fail);
    ws.on("open", () => send((enc) => writeSyncStep1(enc, doc)));
    ws.on("message", (data) => {
      const dec = decoding.createDecoder(new Uint8Array(data));
      const type = decoding.readVarUint(dec);
      if (type === 3) client.notices.push(decoding.readVarString(dec));
      if (type !== 0) return;
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, 0);
      const kind = readSyncMessage(dec, enc, doc, "host");
      if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
      if (kind === 1) { client.openMs ||= performance.now() - started; done(); }
    });
  });
  doc.on("update", (update, origin) => { if (origin !== "host") send((enc) => writeUpdate(enc, update)); });
  return client;
}

/** Time from `edit` until each of the others has the change. */
async function untilSeen(others, edit) {
  const seen = others.map((other) => new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error("An edit never arrived")), 10_000);
    other.doc.once("update", () => { clearTimeout(timer); done(performance.now()); });
  }));
  const started = performance.now();
  edit();
  return (await Promise.all(seen)).map((at) => at - started);
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const at = (values, q) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]; };
const median = (values) => at(values, 0.5);
const round = (value) => Math.round(value * 1000) / 1000;
const ms = (value) => `${value < 10 ? value.toFixed(2) : value.toFixed(0)} ms`;
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(0)} MB`;
/** The middle result of the repeats, and how far apart they were. */
const spread = (repeats, show = ms) => `${show(median(repeats))} (${show(Math.min(...repeats))} to ${show(Math.max(...repeats))})`;

// ---------------------------------------------------------------- measurements

const REPEATS = 5;
const SIZES = { "10 KB": 10_000, "100 KB": 100_000, "1 MB": 1_000_000 };

/** One client types; how long until each of the others has it. */
async function measureEdits() {
  const rows = [];
  for (const clients of [2, 10, 25]) {
    const repeats = [];
    for (let r = 0; r < REPEATS; r++) {
      repeats.push(await withHost({ "doc.md": markdown(10_000) }, async ({ port }) => {
        const all = await Promise.all(Array.from({ length: clients }, () => connect(port, "doc.md")));
        const samples = [];
        for (let i = 0; i < 90; i++) {
          const writer = all[i % clients];
          const times = await untilSeen(all.filter((c) => c !== writer), () => writer.text.insert(100, "word "));
          if (i >= 15) samples.push(...times.map(round)); // The first few warm the code up.
          await pause(8);
        }
        all.forEach((c) => c.close());
        return samples;
      }));
    }
    rows.push({ clients, repeats });
  }
  return rows;
}

/** How long a new client takes to have the whole document, and a browser to show it. */
async function measureOpening(browser) {
  const rows = [];
  for (const [size, bytes] of Object.entries(SIZES)) {
    rows.push(await withHost({ "doc.md": markdown(bytes) }, async ({ port }) => {
      const sync = [];
      const page = [];
      for (let r = 0; r < REPEATS * 3; r++) {
        const client = await connect(port, "doc.md");
        if (client.text.length < bytes * 0.9) throw new Error("The document arrived incomplete");
        sync.push(round(client.openMs));
        client.close();
      }
      for (let r = 0; browser && r < REPEATS; r++) {
        const context = await browser.newContext(); // Nothing cached, as on a first visit.
        const tab = await context.newPage();
        const started = performance.now();
        await tab.goto(`http://127.0.0.1:${port}/?doc=doc.md`, { waitUntil: "commit" });
        await tab.waitForFunction(() => document.querySelector(".status-text")?.textContent === "live"
          && document.querySelector(".cm-content")?.textContent?.includes("Benchmark"), undefined, { polling: "raf" });
        page.push(round(performance.now() - started));
        await context.close();
      }
      return { size, sync, page };
    }));
  }
  return rows;
}

async function measureMemory() {
  const rows = [];
  for (const documents of [1, 100, 1000]) {
    const files = Object.fromEntries(Array.from({ length: documents }, (_, i) => [`doc-${i}.md`, markdown(4_000)]));
    const repeats = [];
    for (let r = 0; r < 3; r++) repeats.push(await withHost(files, async ({ memory, startMs }) => ({ startMs: round(startMs), ...(await memory()) })));
    rows.push({ documents, repeats });
  }
  return rows;
}

/**
 * An agent's edit, until a person's client has it. With nothing locked and direct edits allowed the
 * host skips the check on a copy of the document; the other two rows include it.
 */
async function measureLimits({ insertAttributed }) {
  const agent = { id: "benchmark-agent", name: "Agent", color: "#2f9e44", kind: "agent" };
  const limits = {
    "none": "mode=edit",
    "one locked section": `mode=edit&lock=${encodeURIComponent("Section 2")}`,
    "propose-only": "mode=propose",
  };
  const rows = [];
  for (const [size, bytes] of Object.entries(SIZES)) {
    for (const [limit, query] of Object.entries(limits)) {
      rows.push(await withHost({ "doc.md": markdown(bytes) }, async ({ port }) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/policy?doc=doc.md&inserts=1000000&${query}`, { method: "POST" });
        if (!response.ok) throw new Error(`Could not set the limits: ${await response.text()}`);
        const person = await connect(port, "doc.md");
        const writer = await connect(port, "doc.md", agent.id);
        const repeats = [];
        for (let r = -1; r < REPEATS; r++) {
          const samples = [];
          for (let i = 0; i < 12; i++) {
            const [time] = await untilSeen([person], () => writer.doc.transact(() => {
              insertAttributed(writer.text, 13, "word ", agent);
              if (limit === "propose-only") writer.text.format(13, 5, { si: agent.id });
            }));
            samples.push(round(time));
            await pause(8);
          }
          if (r >= 0) repeats.push(samples); // The first round warms the code up.
        }
        if (writer.notices.length) throw new Error(`The host refused an edit: ${writer.notices[0]}`);
        person.close();
        writer.close();
        return { size, limit, repeats };
      }));
    }
  }
  return rows;
}

// ---------------------------------------------------------------- the run

async function main() {
  const flag = process.argv.indexOf("--out");
  const git = (...args) => { try { return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim(); } catch { return ""; } };
  const about = {
    date: new Date().toISOString(),
    commit: git("rev-parse", "HEAD") || "unknown",
    uncommittedChanges: git("status", "--porcelain", "--untracked-files=no") !== "",
    node: process.version,
    machine: { processor: cpus()[0]?.model ?? "unknown", cores: cpus().length, memory: mb(totalmem()), system: `${process.platform} ${process.arch} ${release()}` },
    loadBefore: loadavg().map((n) => Math.round(n * 100) / 100),
  };
  const out = resolve(flag > 0 && process.argv[flag + 1] ? process.argv[flag + 1] : join(root, "benchmark-results", `${about.date.replace(/[:.]/g, "-")}.json`));
  console.log(`Quire ${about.commit.slice(0, 7)}${about.uncommittedChanges ? " with uncommitted changes" : ""}, Node ${about.node}`);
  console.log(`${about.machine.processor}, ${about.machine.cores} cores, ${about.machine.memory}, ${about.machine.system}`);
  if (about.loadBefore[0] > about.machine.cores / 2) console.log("This computer is busy, so expect slower and less steady numbers.");
  const started = performance.now();

  // Browsers come with the end-to-end tests. Without them the rest is still worth measuring.
  const browser = await import("@playwright/test").then(({ chromium }) => chromium.launch()).catch(() => null);
  let edits, opening, memory, limits;
  try {
    edits = await measureEdits();
    console.log("\nOne client's edit until another has it (10 KB document)");
    for (const { clients, repeats } of edits) {
      const all = repeats.flat();
      console.log(`  ${String(clients).padStart(2)} clients   median ${spread(repeats.map(median))}   95th percentile ${ms(at(all, 0.95))}`);
    }

    opening = await measureOpening(browser);
    console.log(`\nOpening a document${browser ? "" : " (no browser: run `npx playwright install chromium` to include one)"}`);
    for (const { size, sync, page } of opening) console.log(`  ${size.padEnd(6)}   content received ${spread(sync)}${page.length ? `   shown in Chromium ${spread(page)}` : ""}`);
  } finally {
    await browser?.close();
  }

  memory = await measureMemory();
  console.log("\nHost with documents of 4 KB, nobody connected");
  for (const { documents, repeats } of memory) {
    const of = (key) => repeats.map((r) => r[key]);
    console.log(`  ${String(documents).padStart(4)} document${documents === 1 ? " " : "s"}   process ${spread(of("rss"), mb)}   JavaScript heap ${spread(of("heapUsed"), mb)}   started in ${spread(of("startMs"))}`);
  }

  limits = await measureLimits(await load("bridge"));
  console.log("\nAn agent's edit until a person has it, by the limits set");
  for (const { size, limit, repeats } of limits) console.log(`  ${size.padEnd(6)}   ${limit.padEnd(18)}   median ${spread(repeats.map(median))}   95th percentile ${ms(at(repeats.flat(), 0.95))}`);

  const seconds = Math.round((performance.now() - started) / 1000);
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, `${JSON.stringify({ ...about, seconds, unit: "ms, or bytes for memory", edits, opening, memory, limits })}\n`);
  console.log(`\nIn brackets: the lowest and highest repeat. ${seconds} s. Raw numbers: ${out}`);
}

if (process.argv[2] === "--host") await host(process.argv[3]);
else await main();
