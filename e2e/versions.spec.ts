import { expect, test } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createQuireMcpServer } from "@quire/mcp";
import { QuireServer } from "@quire/server";

let root: string;
let server: QuireServer;
test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "quire-ver-ui-"));
  await writeFile(join(root, "plan.md"), "# Plan\n\nThe section Heet spent an hour on.\n\nThe end.\n");
  server = await QuireServer.start({ root, port: 0, git: false, webRoot: resolve("packages/web/dist") });
});
test.afterEach(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });

test("text an agent deleted can be seen and brought back", async ({ page }) => {
  const base = `http://127.0.0.1:${server.port}`;
  const mcp = await createQuireMcpServer({ serverUrl: base, agentName: "Claude", agentColor: "#ea9d34", polite: false });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(a);
  const agent = new Client({ name: "t", version: "1" });
  await agent.connect(b);

  await page.goto(`${base}/?doc=plan.md`);
  await expect(page.locator(".status-text")).toHaveText("live");
  await agent.callTool({ name: "edit_document", arguments: { path: "plan.md", old_text: "The section Heet spent an hour on.\n\n", new_text: "" } });
  await expect(page.locator(".cm-content")).not.toContainText("spent an hour");

  await page.locator("#insight-btn").click();
  await page.getByRole("button", { name: "Version history" }).click();
  const dialog = page.getByRole("dialog", { name: "Version history" });
  await expect(dialog.locator(".diff-added").first()).toContainText("The section Heet spent an hour on.");
  await page.screenshot({ path: test.info().outputPath("versions.png") });
  await dialog.getByRole("button", { name: "Restore this version" }).click();
  const name = page.getByRole("dialog", { name: "Your name" }).or(page.locator("#name-dialog"));
  await name.getByRole("textbox").fill("Heet");
  await name.getByRole("button", { name: "Save" }).click();

  await expect(page.locator(".cm-content")).toContainText("The section Heet spent an hour on.");
  await expect.poll(() => readFile(join(root, "plan.md"), "utf8")).toBe("# Plan\n\nThe section Heet spent an hour on.\n\nThe end.\n");
  await expect(page.locator("#activity")).toContainText("Heet used version history in plan.md - Restored an earlier version");
  await agent.close();
});

test("a view link is not offered the history", async ({ page }) => {
  const base = `http://127.0.0.1:${server.port}`;
  const { token } = (await (await fetch(`${base}/api/share?role=view`, { method: "POST" })).json()) as { token: string };
  await page.goto(`${base}/?doc=plan.md&share=${token}`);
  await expect(page.locator(".status-text")).toHaveText("live");
  await page.locator("#insight-btn").click();
  await expect(page.getByText("Provenance", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Version history" })).toHaveCount(0);
});
