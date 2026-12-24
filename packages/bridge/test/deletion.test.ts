import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommentStore, DocStore, Vault } from "../src/index.js";

let dir: string;
let vault: Vault;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-del-"));
  await writeFile(join(dir, "plan.md"), "# Plan\n\nOriginal.\n");
  vault = await Vault.open({ root: dir, renameGraceMs: 600 });
});
afterEach(async () => { await vault.close(); await rm(dir, { recursive: true, force: true }); });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const gone = () => new Promise<{ path: string; content: string }>((resolve) => vault.once("doc:delete", resolve));

describe("files that go away", () => {
  it("does not treat a file replaced slowly with new text as deleted", async () => {
    const changed = new Promise((resolve) => vault.once("doc:change", resolve));
    await rm(join(dir, "plan.md"));
    await pause(250);
    await writeFile(join(dir, "plan.md"), "# Plan\n\nReplaced.\n");
    await changed;
    await pause(1200);
    expect(vault.list()).toEqual(["plan.md"]);
    const handle = vault.getDoc("plan.md");
    handle.text.insert(handle.text.length, "Typed afterwards.\n");
    await vault.flush();
    expect(await readFile(join(dir, "plan.md"), "utf8")).toBe("# Plan\n\nReplaced.\nTyped afterwards.\n");
  });

  it("says what a deleted file said, and can bring it back with what was typed since", async () => {
    const deleted = gone();
    await rm(join(dir, "plan.md"));
    expect(await deleted).toEqual({ path: "plan.md", content: "# Plan\n\nOriginal.\n" });
    const handle = vault.getDoc("plan.md");
    handle.text.insert(handle.text.length, "Typed into a tab that was still open.\n");
    await vault.flush();
    await expect(readFile(join(dir, "plan.md"))).rejects.toThrow();

    expect(vault.undelete("plan.md")).toBe(handle);
    await vault.persistDocumentNow("plan.md");
    expect(vault.list()).toEqual(["plan.md"]);
    expect(await readFile(join(dir, "plan.md"), "utf8")).toContain("still open.\n");
  });

  it("reports documents whose files were deleted while Quire was stopped", async () => {
    vault.getDoc("plan.md").text.insert(0, "Intro. ");
    await vault.persistDocumentNow("plan.md");
    await vault.close();
    await rm(join(dir, "plan.md"));
    vault = await Vault.open({ root: dir });
    expect(vault.lostWhileStopped).toEqual([{ path: "plan.md", content: "Intro. # Plan\n\nOriginal.\n" }]);
  });

  it("keeps comments on a document that was renamed, even if nobody edits it again", async () => {
    const handle = vault.getDoc("plan.md");
    new CommentStore(handle.doc).add({ text: handle.text, from: 0, to: 6, body: "Keep me", authorId: "u_a", authorName: "Ann" });
    await vault.persistDocumentNow("plan.md");
    const renamed = new Promise((resolve) => vault.once("doc:rename", resolve));
    await rename(join(dir, "plan.md"), join(dir, "final.md"));
    expect(await renamed).toEqual({ from: "plan.md", to: "final.md" });
    await vault.close();
    vault = await Vault.open({ root: dir });
    expect(new CommentStore(vault.getDoc("final.md").doc).list().map((c) => c.body)).toEqual(["Keep me"]);
    expect(vault.lostWhileStopped).toEqual([]);
  });

  it("finishes moving a renamed document's state before it closes", async () => {
    // A slow disk, or a busy test runner: the move had not finished when the vault closed.
    const move = DocStore.prototype.rename;
    const slow = vi.spyOn(DocStore.prototype, "rename").mockImplementation(async function (this: DocStore, from, to) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return move.call(this, from, to);
    });
    try {
      const handle = vault.getDoc("plan.md");
      new CommentStore(handle.doc).add({ text: handle.text, from: 0, to: 6, body: "Keep me", authorId: "u_a", authorName: "Ann" });
      await vault.persistDocumentNow("plan.md");
      const renamed = new Promise((resolve) => vault.once("doc:rename", resolve));
      await rename(join(dir, "plan.md"), join(dir, "final.md"));
      await renamed;
      await vault.close();
    } finally {
      slow.mockRestore();
    }
    vault = await Vault.open({ root: dir });
    expect(vault.lostWhileStopped).toEqual([]);
    expect(new CommentStore(vault.getDoc("final.md").doc).list().map((c) => c.body)).toEqual(["Keep me"]);
  });
});
