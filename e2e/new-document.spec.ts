import { expect, test, type Page } from "@playwright/test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { QuireServer } from "@quire/server";

/** Starting a document from the browser, from a built-in template or the team's own. */

let root: string;
let server: QuireServer;
let base: string;
test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "quire-new-"));
  await mkdir(join(root, "templates"));
  await mkdir(join(root, "notes"));
  await writeFile(join(root, "notes/existing.md"), "# Existing\n");
  await writeFile(join(root, "templates/weekly_review.md"), "# {{title}}\n\nWeek of {{date}}\n\n## Shipped\n");
  server = await QuireServer.start({ root, port: 0, git: false, webRoot: resolve("packages/web/dist") });
  base = `http://127.0.0.1:${server.port}`;
});
test.afterEach(async () => {
  await server.close();
  await rm(root, { recursive: true, force: true });
});

const live = (page: Page) => expect(page.locator(".status-text")).toHaveText("live");
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

test("a new document starts from a template, in the folder you were in", async ({ page }) => {
  await page.goto(`${base}/?doc=notes/existing.md`);
  await live(page);
  await page.getByRole("button", { name: "New document" }).click();
  const dialog = page.getByRole("dialog", { name: "New document" });
  const name = dialog.getByLabel("Name");
  await expect(name).toHaveValue("notes/");
  await name.fill("notes/existing");
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("notes/existing.md already exists.");
  await name.fill("../outside");
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Give it a name");

  await name.fill("notes/Launch plan");
  await dialog.getByRole("radio", { name: "Plan" }).click();
  await expect(dialog.getByRole("radio", { name: "Plan" })).toHaveAttribute("aria-checked", "true");
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(page.locator("#docpath")).toHaveText("notes/Launch plan.md");
  await expect.poll(() => readFile(join(root, "notes/Launch plan.md"), "utf8").catch(() => ""), { timeout: 10_000 }).toMatch(/^# Launch plan\n\n## Goal\n/);
  await expect(page.locator(`#files button[data-path="notes/Launch plan.md"]`)).toBeAttached();
  // The template text is the person's own edit, so one undo takes it back.
  await page.locator(".cm-content").click();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
  await expect.poll(() => readFile(join(root, "notes/Launch plan.md"), "utf8"), { timeout: 10_000 }).toBe("");
});

test("the team's own templates are offered and filled in", async ({ page }) => {
  await page.goto(`${base}/?doc=notes/existing.md`);
  await live(page);
  await page.getByRole("button", { name: "New document" }).click();
  const dialog = page.getByRole("dialog", { name: "New document" });
  await dialog.getByLabel("Name").fill("Week 52");
  await dialog.getByRole("radio", { name: /weekly review/ }).click();
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(page.locator("#docpath")).toHaveText("Week 52.md");
  await expect.poll(() => readFile(join(root, "Week 52.md"), "utf8").catch(() => ""), { timeout: 10_000 }).toBe(`# Week 52\n\nWeek of ${today()}\n\n## Shipped\n`);
});

test("only links that may start documents offer to", async ({ page }) => {
  const cases: Array<[string, boolean]> = [
    [server.shares.create({ role: "edit" }).token, true],
    [server.shares.create({ role: "edit", path: "notes/existing.md" }).token, false],
    [server.shares.create({ role: "comment" }).token, false],
    [server.shares.create({ role: "view" }).token, false],
  ];
  for (const [token, offered] of cases) {
    await page.goto(`${base}/?doc=notes/existing.md&share=${token}`);
    await live(page);
    await expect(page.getByRole("button", { name: "New document" })).toBeVisible({ visible: offered });
  }
});
