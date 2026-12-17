import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CommentStore, readPolicy, writePolicy } from "@quire/bridge";
import { Backups } from "../src/backup.js";
import { QuireServer } from "../src/index.js";

let dir: string;
let vault: string;
let target: string;
let server: QuireServer;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-bak-"));
  vault = join(dir, "vault");
  target = join(dir, "usb");
  await mkdir(join(vault, "docs"), { recursive: true });
  await mkdir(target);
  await writeFile(join(vault, "docs/plan.md"), "# Plan\n");
  server = await QuireServer.start({ root: vault, port: 0, git: false, backupDir: target });
  await server.backups!.run();
});
afterEach(async () => { vi.restoreAllMocks(); await server.close(); await rm(dir, { recursive: true, force: true }); });
const folder = () => server.backups!.status().folder;
const stamps = async () => (await readdir(folder())).filter((n) => /^\d{4}-/.test(n)).sort();

it("can be opened as a vault of its own, comments and limits included", async () => {
  const handle = server.vault.getDoc("docs/plan.md");
  handle.text.insert(handle.text.length, "Written by hand.\n");
  new CommentStore(handle.doc).add({ text: handle.text, from: 0, to: 6, body: "Keep me", authorId: "u_a", authorName: "Ann" });
  writePolicy(handle.doc, { mode: "read-only" });
  server.versions!.save("docs/plan.md", "An old draft", "saved");
  await server.close();
  const newest = join(folder(), (await stamps()).at(-1)!);
  expect(await readFile(join(folder(), "version-history/docs/plan.md", (await readdir(join(folder(), "version-history/docs/plan.md")))[0]!), "utf8")).toBe("An old draft");
  // The computer is gone; all that is left is the backup.
  await rm(vault, { recursive: true });
  server = await QuireServer.start({ root: newest, port: 0, git: false });
  expect(server.vault.list()).toEqual(["docs/plan.md"]);
  const back = server.vault.getDoc("docs/plan.md");
  expect(back.getContent()).toBe("# Plan\nWritten by hand.\n");
  expect(new CommentStore(back.doc).list()[0]!.body).toBe("Keep me");
  expect(readPolicy(back.doc).mode).toBe("read-only");
});

it("adds a backup only when something changed, or when the old ones are gone", async () => {
  await server.backups!.run();
  expect(await stamps()).toHaveLength(1);
  server.vault.getDoc("docs/plan.md").text.insert(0, "New. ");
  await server.backups!.run();
  expect(await stamps()).toHaveLength(2);
  await rm(folder(), { recursive: true });
  await server.backups!.run();
  expect(await stamps()).toHaveLength(1);
});

it("says so when the drive is unplugged, writes nothing elsewhere, and carries on later", async () => {
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  await rename(target, join(dir, "unplugged"));
  server.vault.getDoc("docs/plan.md").text.insert(0, "New. ");
  expect((await server.backups!.run()).error).toContain("not there");
  expect(await readdir(dir)).not.toContain("usb");
  await server.backups!.run();
  expect(quiet).toHaveBeenCalledTimes(1);
  const status = await (await fetch(`http://127.0.0.1:${server.port}/api/backup`)).json();
  expect(status).toMatchObject({ enabled: true, error: expect.stringContaining("not there") });
  await rename(join(dir, "unplugged"), target);
  expect(await server.backups!.run()).toMatchObject({ error: null });
  expect(await stamps()).toHaveLength(2);
});

it("never replaces good backups with the absence of everything", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await rm(join(vault, "docs"), { recursive: true });
  await expect.poll(() => server.vault.list()).toEqual([]);
  expect((await server.backups!.run()).error).toContain("no documents");
  expect(await stamps()).toHaveLength(1);
  await rm(join(vault, ".quire/versions"), { recursive: true, force: true });
  await writeFile(join(vault, "new.md"), "x");
  await expect.poll(() => server.vault.list()).toEqual(["new.md"]);
  await server.backups!.run();
  expect(await readdir(join(folder(), "version-history/docs"))).toEqual(["plan.md"]);
}, 30_000);

it("keeps recent backups and then one a day for a month", async () => {
  let now = Date.parse("2026-01-01T00:00:00Z");
  const backups = await Backups.open(server.vault, target, { now: () => now });
  await rm(folder(), { recursive: true });
  for (let i = 0; i < 45 * 4; i++) {
    now += 6 * 3_600_000;
    server.vault.getDoc("docs/plan.md").text.insert(0, "x");
    expect((await backups.run()).error).toBeNull();
  }
  const kept = await stamps();
  expect(kept.length).toBeGreaterThan(40);
  expect(kept.length).toBeLessThan(56);
  expect(now - Date.parse(`${kept[0]!.slice(0, 10)}T00:00:00Z`)).toBeLessThan(31 * 86_400_000);
}, 60_000);

it("refuses a folder inside the vault or one that does not exist", async () => {
  await expect(Backups.open(server.vault, join(vault, "docs"))).rejects.toThrow("outside");
  await expect(Backups.open(server.vault, vault)).rejects.toThrow("outside");
  await expect(QuireServer.start({ root: vault, port: 0, git: false, backupDir: join(dir, "nope") })).rejects.toThrow("not there");
});

it("is the owner's business only", async () => {
  const { token } = server.shares.create({ role: "edit" });
  expect((await fetch(`http://127.0.0.1:${server.port}/api/backup?share=${token}`)).status).toBe(403);
});
