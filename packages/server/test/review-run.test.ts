import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertAttributed, pendingSuggestions, proposeDelete, registerAuthor, registerRun } from "@quire/bridge";
import { QuireServer } from "../src/index.js";

const claude = { id: "agent-claude", name: "Claude", color: "#ea9d34", kind: "agent" as const };
let dir: string;
let server: QuireServer;
let base: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-run-"));
  await writeFile(join(dir, "a.md"), "Alpha one two.\n");
  await writeFile(join(dir, "b.md"), "Beta one two.\n");
  await writeFile(join(dir, "log.md"), "Top\n\n## Iteration log\n\n- first\n");
  server = await QuireServer.start({ root: dir, port: 0, git: false, appendOnlyLogs: ["log.md"] });
  base = `http://127.0.0.1:${server.port}`;
  propose("a.md", "one", "ONE", "s_a1");
  propose("a.md", "two", "TWO", "s_a2");
  propose("b.md", "one", "ONE", "s_b1");
});
afterEach(async () => { await server.close(); await rm(dir, { recursive: true, force: true }); });

function propose(path: string, from: string, to: string, id: string): void {
  const { doc, text } = server.vault.getDoc(path);
  registerAuthor(doc, claude);
  registerRun(doc, { id: `r_${id}`, authorId: claude.id, model: null, prompt: `Because ${id}`, tool: "edit_document" });
  const at = text.toString().indexOf(from);
  if (from) proposeDelete(text, at, at + from.length, claude, id);
  insertAttributed(text, at + from.length, to, claude, { suggestion: id, run: `r_${id}` });
}
type Item = { path: string; id: string; digest: string; reason: string; removed: string; inserted: string; authorName: string; kind: string };
const list = async (query = "") => ((await (await fetch(`${base}/api/review${query}`)).json()) as { suggestions: Item[] }).suggestions;
const decide = (action: string, items: object[], query = "") => fetch(`${base}/api/review${query}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, actor: "Heet", items }),
});
const file = (name: string) => readFile(join(dir, name), "utf8");

describe("reviewing everything an agent proposed", () => {
  it("accepts a whole run across documents and puts it on disk", async () => {
    const items = await list();
    expect(items.map((i) => [i.path, i.removed, i.inserted, i.authorName, i.kind, i.reason])).toEqual([
      ["a.md", "one", "ONE", "Claude", "agent", "Because s_a1"],
      ["a.md", "two", "TWO", "Claude", "agent", "Because s_a2"],
      ["b.md", "one", "ONE", "Claude", "agent", "Because s_b1"],
    ]);
    expect(await (await decide("accept", items)).json()).toEqual({ done: 3, skipped: [] });
    expect([await file("a.md"), await file("b.md")]).toEqual(["Alpha ONE TWO.\n", "Beta ONE two.\n"]);
    expect(server.versions!.read("a.md", server.versions!.list("a.md")[0]!.id)).toBe("Alpha one two.\n");
    expect(server.activity.list({ path: "a.md" })[0]!.detail).toBe("Accepted 2 suggestions by Claude");
  });

  it("rejects a run and leaves the original exactly as it was", async () => {
    expect(await (await decide("reject", await list())).json()).toMatchObject({ done: 3 });
    expect(await list()).toEqual([]);
    expect(server.vault.getDoc("a.md").text.toString()).toBe("Alpha one two.\n");
  });

  it("does not decide on anything that arrived or changed after the list was read", async () => {
    const items = await list();
    propose("b.md", "two", "SNEAKY", "s_late");
    const { text } = server.vault.getDoc("a.md");
    insertAttributed(text, text.toString().indexOf("TWO") + 3, " and more", claude, { suggestion: "s_a2" });
    const result = (await (await decide("accept", items)).json()) as { done: number; skipped: object[] };
    expect(result).toEqual({ done: 2, skipped: [{ path: "a.md", id: "s_a2", why: "changed since you looked at it" }] });
    expect(pendingSuggestions(server.vault.getDoc("b.md").text)).toEqual(["s_late"]);
  });

  it("applies a decision once, however often it is sent", async () => {
    const items = await list();
    await decide("accept", [...items, ...items]);
    expect(await (await decide("accept", items)).json()).toMatchObject({ done: 0, skipped: [{}, {}, {}] });
    expect(await file("a.md")).toBe("Alpha ONE TWO.\n");
  });

  it("will not remove entries from an append-only log", async () => {
    propose("log.md", "- first\n", "", "s_log");
    const items = (await list()).filter((i) => i.path === "log.md");
    expect(await (await decide("accept", items)).json()).toMatchObject({ done: 0, skipped: [{ why: expect.stringContaining("append-only") }] });
    expect(await file("log.md")).toContain("- first");
  });

  it("limits links to their document and to edit access", async () => {
    const items = await list();
    const comment = server.shares.create({ role: "comment" }).token;
    expect((await decide("accept", items, `?share=${comment}`)).status).toBe(403);
    const scoped = server.shares.create({ role: "edit", path: "b.md" }).token;
    expect((await list(`?share=${scoped}`)).map((i) => i.id)).toEqual(["s_b1"]);
    expect((await decide("accept", items, `?share=${scoped}`)).status).toBe(403);
    expect((await list()).length).toBe(3);
    expect((await decide("accept", items.slice(2), `?share=${scoped}`)).status).toBe(200);
  });
});
