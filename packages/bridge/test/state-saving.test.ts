import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CommentStore, Vault, insertAttributed, pendingSuggestions, readPolicy, writePolicy } from "../src/index.js";

/**
 * Work that never touches the Markdown still has to survive a restart.
 *
 * State used to be saved only after the file was written, so a comment, a proposal or an
 * agent rule lasted only if somebody happened to edit the prose afterwards.
 */
let dir: string;
let vault: Vault;
const claude = { id: "agent-claude", name: "Claude", color: "#ea9d34", kind: "agent" as const };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-state-"));
  await writeFile(join(dir, "a.md"), "# A\n\nText.\n", "utf8");
  vault = await Vault.open({ root: dir });
});
afterEach(async () => {
  await vault.close();
  await rm(dir, { recursive: true, force: true });
});
async function restart(): Promise<void> {
  await vault.close();
  vault = await Vault.open({ root: dir });
}

it("keeps a comment when nobody edits the text afterwards", async () => {
  const { doc, text } = vault.getDoc("a.md");
  new CommentStore(doc).add({ text, from: 0, to: 3, body: "Rename this?", authorId: "u_1", authorName: "Ann" });
  await restart();
  expect(JSON.stringify(vault.getDoc("a.md").doc.getArray("comments").toJSON())).toContain("Rename this?");
});

it("keeps a pending suggestion, and keeps it pending", async () => {
  insertAttributed(vault.getDoc("a.md").text, 5, "proposed ", claude, { suggestion: "s1" });
  await restart();
  expect(pendingSuggestions(vault.getDoc("a.md").text)).toEqual(["s1"]);
  expect(await readFile(join(dir, "a.md"), "utf8")).toBe("# A\n\nText.\n");
});

it("keeps the limits set on agents", async () => {
  writePolicy(vault.getDoc("a.md").doc, { mode: "read-only" });
  await restart();
  expect(readPolicy(vault.getDoc("a.md").doc).mode).toBe("read-only");
});
