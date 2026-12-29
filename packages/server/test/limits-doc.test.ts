import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/** docs/agent-limits.md says which test proves each rule. A renamed test must not leave it lying. */
it("names a real test for every agent limit it documents", async () => {
  const root = new URL("../../../", import.meta.url);
  const read = (path: string) => readFile(fileURLToPath(new URL(path, root)), "utf8");
  const rows = (await read("docs/agent-limits.md")).split(/\r?\n/).filter((line) => /^\| (?!Rule|-)/.test(line));
  expect(rows.length).toBeGreaterThan(10);
  for (const row of rows) {
    const [, path, name] = /`(packages\/[\w/.-]+)`: "(.+)" \|$/.exec(row) ?? [];
    expect(path, row).toBeDefined();
    expect(await read(path!), row).toContain(`it("${name}"`);
  }
});
