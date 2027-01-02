import { expect, test } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createQuireMcpServer } from "@quire/mcp";
import { QuireServer } from "@quire/server";

const START = "# Plan\n\nIntro.\n\n## Rules\n\nKeep this.\n\n### Detail\n\nAnd this.\n\n## Notes\n\nOpen.\n";
let root: string;
let server: QuireServer;
let base: string;
let agent: Client;
test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "quire-limits-ui-"));
  await writeFile(join(root, "plan.md"), START);
  server = await QuireServer.start({ root, port: 0, git: false, webRoot: resolve("packages/web/dist") });
  base = `http://127.0.0.1:${server.port}`;
  const mcp = await createQuireMcpServer({ serverUrl: base, agentName: "Claude", agentColor: "#ea9d34", polite: false });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(a);
  agent = new Client({ name: "t", version: "1" });
  await agent.connect(b);
});
test.afterEach(async () => { await agent.close(); await server.close(); await rm(root, { recursive: true, force: true }); });

const say = async (name: string, args: object): Promise<string> =>
  ((await agent.callTool({ name, arguments: { path: "plan.md", ...args } })).content as Array<{ text: string }>)[0]!.text;

test("a person sets a budget and a lock, and agents are held to them", async ({ page }) => {
  await page.goto(`${base}/?doc=plan.md`);
  await expect(page.locator(".status-text")).toHaveText("live");
  await page.locator("#insight-btn").click();
  const adds = page.getByLabel("Characters to add");
  await expect(adds).toHaveValue("20000");
  await adds.fill("12");
  await adds.press("Enter");
  await expect(page.locator(".toast")).toContainText("Budget saved.");
  await page.getByRole("checkbox", { name: "Rules" }).check();
  await expect(page.locator(".toast")).toContainText("Section locked.");
  // What is under it is locked with it, and says so.
  await expect(page.getByRole("checkbox", { name: "Detail" })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Detail" })).toBeDisabled();
  await page.screenshot({ path: test.info().outputPath("limits.png") });

  await page.reload();
  await expect(page.locator(".status-text")).toHaveText("live");
  expect(await say("edit_document", { old_text: "And this.", new_text: "Changed." })).toBe('"Rules" is locked against agent edits in this document.');
  expect(await say("append_document", { text: "Ten chars." })).toContain("Appended");
  expect(await say("append_document", { text: "Ten chars." })).toContain("A person can raise or reset it in the Insight panel.");
  await page.locator("#insight-btn").click();
  await expect(page.getByLabel("Characters to add")).toHaveValue("12");
  await expect(page.getByRole("checkbox", { name: "Rules" })).toBeChecked();
  await expect(page.locator(".agent-usage")).toHaveText("Claude: 10 added, 0 deleted");
  await page.getByRole("button", { name: "Reset what agents have used" }).click();
  await expect(page.locator(".agent-usage")).toHaveText("No agent has used any of its budget.");
  expect(await say("append_document", { text: "Ten chars." })).toContain("Appended");
  await page.getByRole("checkbox", { name: "Rules" }).uncheck();
  await expect(page.locator(".toast")).toContainText("Section unlocked.");
  expect(await say("edit_document", { old_text: "Keep", new_text: "" })).toContain("Applied");
  await expect.poll(() => readFile(join(root, "plan.md"), "utf8")).toBe(`${START.replace("Keep", "")}Ten chars.Ten chars.`);
});

test("a person says what agents may change and must keep", async ({ page }) => {
  await page.goto(`${base}/?doc=plan.md`);
  await expect(page.locator(".status-text")).toHaveText("live");
  await page.locator("#insight-btn").click();
  await page.getByRole("checkbox", { name: "Code" }).check();
  await expect(page.locator(".toast")).toContainText("Agents have to leave these as they are.");
  await page.getByText("Let agents change only some sections").click();
  const allowed = page.getByRole("group", { name: "With none ticked" });
  await allowed.getByRole("checkbox", { name: "Notes" }).check();
  await expect(page.locator(".toast")).toContainText("Agents may now change only the ticked sections.");
  await page.screenshot({ path: test.info().outputPath("contract.png") });
  expect(await say("edit_document", { old_text: "Keep this.", new_text: "Changed." })).toBe('Agents may only change "Notes" in this document.');
  expect(await say("edit_document", { old_text: "Open.", new_text: "Run `npm i` 3 times." })).toContain("Applied");
  expect(await say("edit_document", { old_text: "npm i", new_text: "npm ci" })).toContain("Agents must keep the code");

  await page.reload();
  await expect(page.locator(".status-text")).toHaveText("live");
  await page.locator("#insight-btn").click();
  await expect(page.getByRole("checkbox", { name: "Code" })).toBeChecked();
  await expect(allowed.getByRole("checkbox", { name: "Notes" })).toBeChecked();
  await page.getByRole("checkbox", { name: "Code" }).uncheck();
  await expect(page.locator(".toast")).toContainText("Agents may change these again.");
  expect(await say("edit_document", { old_text: "3 times", new_text: "4 times" })).toContain("Applied");
  expect(await say("list_activity", {})).toContain("changed or removed: 3");
  await allowed.getByRole("checkbox", { name: "Notes" }).uncheck();
  await expect(page.locator(".toast")).toContainText("Section removed");
  expect(await say("edit_document", { old_text: "Keep this.", new_text: "Changed." })).toContain("Applied");
});

test("a person sees what an agent is working on, and can end it", async ({ page }) => {
  expect(await say("claim_section", { heading: "Rules", note: "Rewording" })).toContain("is yours");
  const blocked = async () => (await fetch(`${base}/api/claims`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: "plan.md", heading: "Rules", action: "claim", agentId: "agent-codex", name: "Codex" }) })).status;
  expect(await blocked()).toBe(409);
  await page.goto(`${base}/?doc=plan.md`);
  await expect(page.locator(".status-text")).toHaveText("live");
  await page.locator("#insight-btn").click();
  await expect(page.locator(".held-sections li")).toContainText("Claude: Rules (Rewording), 15 min left");
  await page.screenshot({ path: test.info().outputPath("claims.png") });
  await page.getByRole("button", { name: "Release Rules" }).click();
  await expect(page.locator(".toast")).toContainText("Other agents may edit that section again.");
  await expect(page.locator(".held-sections")).toHaveCount(0);
  expect(await blocked()).toBe(200);
});

test("a message does not take clicks meant for what it covers", async ({ page }) => {
  await page.goto(`${base}/?doc=plan.md`);
  await expect(page.locator(".status-text")).toHaveText("live");
  await page.locator("#insight-btn").click();
  await page.getByLabel("Characters to add").fill("12");
  await page.getByLabel("Characters to add").press("Enter");
  await expect(page.locator(".toast")).toContainText("Budget saved.");
  const rules = page.getByRole("checkbox", { name: "Rules" });
  const box = (await rules.boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  // It covers this box by itself at some window sizes. Here it always does, wherever the panel is.
  await page.locator(".toast").evaluate((el, at) => Object.assign(el.style, { animation: "none", left: `${at.x}px`, top: `${at.y}px`, bottom: "auto", transform: "translate(-50%, -50%)" }), { x, y });
  await page.mouse.click(x, y);
  await expect(page.locator(".toast")).toContainText("Section locked.");
  await expect(rules).toBeChecked();
});

test("the limits work from the keyboard on a phone-sized screen", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto(`${base}/?doc=plan.md`);
  await expect(page.locator("#insight-btn")).toBeVisible();
  await page.locator("#insight-btn").focus();
  await page.keyboard.press("Enter");
  const deletes = page.getByLabel("Characters to delete");
  await expect(deletes).toBeVisible();
  // Safari moves between every kind of control only with Option held.
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  const reach = async (target: typeof deletes): Promise<void> => {
    for (let i = 0; i < 25 && !(await target.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press(tab);
    await expect(target).toBeFocused();
  };
  await reach(deletes);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("1.5");
  await page.keyboard.press("Enter");
  await expect(page.locator(".toast")).toContainText("Enter a whole number");
  await expect(deletes).toHaveValue("2000");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("50");
  await page.keyboard.press("Enter");
  await expect(page.locator(".toast")).toContainText("Budget saved.");
  const notes = page.getByRole("checkbox", { name: "Notes" });
  await reach(notes);
  await page.keyboard.press("Space");
  await expect(page.locator(".toast")).toContainText("Section locked.");
  await expect(notes).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.screenshot({ path: test.info().outputPath("limits-phone.png") });
  await page.keyboard.press("Escape");
  await expect(page.locator(".popover")).toHaveCount(0);
  await expect(page.locator("#insight-btn")).toBeFocused();
});

test("someone with a link sees the limits but no controls", async ({ page }) => {
  const share = server.shares.create({ role: "edit", path: "plan.md" });
  await page.goto(`${base}/?doc=plan.md&share=${share.token}`);
  await expect(page.locator(".status-text")).toHaveText("live");
  await page.locator("#insight-btn").click();
  await expect(page.locator(".popover")).toContainText("20000 characters added and 2000 deleted per agent");
  await expect(page.getByLabel("Characters to add")).toHaveCount(0);
  await expect(page.getByRole("checkbox")).toHaveCount(0);
});
