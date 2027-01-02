import { expect, test } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkRecord, QuireServer } from "@quire/server";

test("a document's signed record and line-by-line trace can be downloaded", async ({ page }) => {
  const root = await mkdtemp(join(tmpdir(), "quire-records-ui-"));
  await writeFile(join(root, "plan.md"), "# Plan\n\nText.\n");
  const server = await QuireServer.start({ root, port: 0, git: false, webRoot: resolve("packages/web/dist") });
  try {
    await page.goto(`http://127.0.0.1:${server.port}/?doc=plan.md`);
    await expect(page.locator(".status-text")).toHaveText("live");
    const save = async (name: string): Promise<[string, string]> => {
      await page.locator("#export-btn").click();
      const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name }).click()]);
      return [download.suggestedFilename(), await readFile((await download.path())!, "utf8")];
    };
    const [recordName, record] = await save("Signed record");
    expect(recordName).toBe("plan-record.json");
    expect(checkRecord(JSON.parse(record), await readFile(join(root, "plan.md"), "utf8"))).toMatchObject({ signature: "valid", document: "same" });
    const [traceName, trace] = await save("Agent Trace");
    expect(traceName).toBe("plan-trace.json");
    expect(JSON.parse(trace)).toMatchObject({ files: [{ path: "plan.md", conversations: [{ contributor: { type: "unknown" } }] }] });
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
