import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertAttributed, pendingSuggestions } from "@quire/bridge";
import { QuireServer } from "../src/index.js";
import { VersionStore } from "../src/versions.js";

let dir: string;
let server: QuireServer;
let base: string;
const claude = { id: "agent-claude", name: "Claude", color: "#ea9d34", kind: "agent" as const };
const MINUTE = 60_000;

async function start(extra: object = {}): Promise<void> {
  server = await QuireServer.start({ root: dir, port: 0, git: false, ...extra });
  base = `http://127.0.0.1:${server.port}`;
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-ver-"));
  await writeFile(join(dir, "plan.md"), "# Plan\n\nOriginal.\n", "utf8");
  await writeFile(join(dir, "log.md"), "# Log\n\n## Iteration log\n\n- one\n", "utf8");
  await start({ appendOnlyLogs: ["log.md"] });
});
afterEach(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

const post = (body: object, query = "") => fetch(`${base}/api/versions${query}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actor: "Ann", ...body }) });
const list = async (doc = "plan.md") => ((await (await fetch(`${base}/api/versions?doc=${doc}`)).json()) as { versions: Array<{ id: string; reason: string }> }).versions;
const share = async (role: string, path?: string) => ((await (await fetch(`${base}/api/share?role=${role}${path ? `&path=${path}` : ""}`, { method: "POST" })).json()) as { token: string }).token;

describe("what is kept", () => {
  it("keeps the text an agent is about to change, but not every step it takes", () => {
    let now = Date.parse("2026-12-16T12:00:00Z");
    const store = new VersionStore(dir, () => now);
    store.beforeAgent("a.md", "human text", "human text 1");
    now += 1000; store.beforeAgent("a.md", "human text 1", "human text 1 2");
    expect(store.list("a.md")).toHaveLength(1);
    expect(store.read("a.md", store.list("a.md")[0]!.id)).toBe("human text");
    // A person wrote in between and the agent removes some of it: worth a copy at once.
    now += 1000; store.beforeAgent("a.md", "human text 1 2 and more", "human text 1 2");
    expect(store.read("a.md", store.list("a.md")[0]!.id)).toBe("human text 1 2 and more");
  });

  it("thins old copies, but never the ones someone asked for", () => {
    let now = Date.parse("2026-12-01T00:00:00Z");
    const store = new VersionStore(dir, () => now);
    store.save("a.md", "keep me", "saved");
    for (let i = 0; i < 400; i++) { now += 30 * MINUTE; store.save("a.md", `text ${i}`, "auto"); }
    const kept = store.list("a.md");
    expect(kept.length).toBeLessThan(45);
    expect(store.read("a.md", kept.at(-1)!.id)).toBe("keep me");
    // A busy hour does not push out last week.
    for (let i = 0; i < 300; i++) { now += 1000; store.save("a.md", `burst ${i}`, "agent"); }
    expect(store.list("a.md").some((v) => now - v.at > 5 * 24 * 60 * MINUTE && v.reason === "auto")).toBe(true);
    expect(store.list("a.md").length).toBeLessThan(160);
  });

  it("keeps a version on request even when an automatic copy already matches", () => {
    const store = new VersionStore(dir);
    store.save("a.md", "same", "auto");
    store.save("a.md", "same", "auto");
    expect(store.save("a.md", "same", "saved")!.reason).toBe("saved");
    expect(store.list("a.md")).toHaveLength(2);
  });

  it("keeps what another program overwrote, privately and out of git", async () => {
    await writeFile(join(dir, "plan.md"), "overwritten\n", "utf8");
    await expect.poll(async () => (await list())[0]?.reason, { timeout: 5000 }).toBe("disk");
    const files = await readdir(join(dir, ".quire/versions/plan.md"));
    expect(await readFile(join(dir, ".quire/versions/plan.md", files[0]!), "utf8")).toBe("# Plan\n\nOriginal.\n");
    expect(await readFile(join(dir, ".quire/versions/.gitignore"), "utf8")).toBe("*\n");
    if (process.platform !== "win32") expect((await stat(join(dir, ".quire/versions/plan.md", files[0]!))).mode & 0o777).toBe(0o600);
    expect(server.vault.list()).toEqual(["log.md", "plan.md"]);
  });
});

describe("restoring", () => {
  it("brings text back, leaves suggestions pending, and can itself be undone", async () => {
    await post({ doc: "plan.md", action: "save" });
    const [saved] = await list();
    const { text } = server.vault.getDoc("plan.md");
    text.delete(8, 10);
    insertAttributed(text, text.length, "Proposed.\n", claude, { suggestion: "s1" });
    expect((await post({ doc: "plan.md", action: "restore", id: saved!.id })).status).toBe(200);
    expect(await readFile(join(dir, "plan.md"), "utf8")).toBe("# Plan\n\nOriginal.\n");
    expect(pendingSuggestions(text)).toEqual(["s1"]);
    const [before] = await list();
    expect(before!.reason).toBe("restore");
    await post({ doc: "plan.md", action: "restore", id: before!.id });
    expect(await readFile(join(dir, "plan.md"), "utf8")).not.toContain("Original.");
  });

  it("will not roll back an append-only log", async () => {
    await post({ doc: "log.md", action: "save" });
    const [saved] = await list("log.md");
    const { text } = server.vault.getDoc("log.md");
    text.insert(text.length, "- two\n");
    expect((await post({ doc: "log.md", action: "restore", id: saved!.id })).status).toBe(409);
    expect(text.toString()).toContain("- two");
  });
});

describe("who may see earlier versions", () => {
  it("needs edit access to that document, and a real version id", async () => {
    await post({ doc: "plan.md", action: "save" });
    const [saved] = await list();
    for (const role of ["view", "comment"]) {
      const token = await share(role);
      expect((await fetch(`${base}/api/versions?doc=plan.md&share=${token}`)).status).toBe(403);
      expect((await post({ doc: "plan.md", action: "restore", id: saved!.id }, `?share=${token}`)).status).toBe(403);
    }
    const other = await share("edit", "log.md");
    expect((await fetch(`${base}/api/versions?doc=plan.md&id=${saved!.id}&share=${other}`)).status).toBe(403);
    for (const id of ["../../../plan", "..%2F..%2Fplan", "x", `${saved!.id}/..`]) {
      expect((await fetch(`${base}/api/versions?doc=plan.md&id=${encodeURIComponent(id)}`)).status).toBe(404);
    }
    expect((await fetch(`${base}/api/versions?doc=${encodeURIComponent("../x.md")}`)).status).toBe(400);
    expect((await post({ doc: "plan.md", action: "save", actor: "" })).status).toBe(400);
  });

  it("keeps nothing when asked to persist nothing", async () => {
    await server.close();
    await start({ persist: false });
    expect((await fetch(`${base}/api/versions?doc=plan.md`)).status).toBe(409);
    server.vault.getDoc("plan.md").text.insert(0, "x");
    await new Promise((r) => setTimeout(r, 500));
    await expect(stat(join(dir, ".quire/versions"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
