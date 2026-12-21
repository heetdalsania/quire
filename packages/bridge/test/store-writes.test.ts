import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { DocStore } from "../src/store.js";

it("saves of the same document at once do not take each other's temporary file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quire-store-"));
  try {
    const store = new DocStore({ root: dir });
    const docs = Array.from({ length: 12 }, (_, i) => {
      const doc = new Y.Doc();
      doc.getText("content").insert(0, `version ${i}`);
      return doc;
    });
    // A fixed temporary name made the slower of two saves fail: its file had been moved away.
    await Promise.all([...docs.map((doc) => store.save("a.md", doc)), store.rename("a.md", "b.md"), store.save("b.md", docs[0]!)]);
    const saved = new Y.Doc();
    Y.applyUpdateV2(saved, (await store.load("a.md"))!);
    expect(saved.getText("content").toString()).toMatch(/^version \d+$/);
    expect((await readdir(join(dir, ".quire", "state"))).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("clears temporary files that an interrupted save left behind", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quire-store-"));
  try {
    await mkdir(join(dir, ".quire", "state"), { recursive: true });
    await writeFile(join(dir, ".quire", "state", "YS5tZA.bin.123.4.tmp"), "half");
    await new DocStore({ root: dir }).prune(new Set());
    expect(await readdir(join(dir, ".quire", "state"))).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
