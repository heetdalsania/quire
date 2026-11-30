import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { QuireServer } from "@quire/server";

/**
 * Working as a team: knowing who is who, where everyone is, what needs doing and what
 * happened, and why the connection is down when it is.
 */

const contexts: BrowserContext[] = [];
let root: string;
let server: QuireServer;
let base: string;

test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "quire-team-ui-"));
  await writeFile(join(root, "plan.md"), "# Plan\n\n- [ ] Draft the API @Arun\n- [ ] Pick a launch date @Heet\n\nIntro.\n");
  await writeFile(join(root, "notes.md"), `# Notes\n\n${"Filler line.\n".repeat(120)}\nThe end.\n`);
  server = await QuireServer.start({ root, port: 0, git: false, webRoot: resolve("packages/web/dist") });
  base = `http://127.0.0.1:${server.port}`;
});
test.afterEach(async () => {
  // Close every extra browser even when a test fails, so no page from this test keeps
  // reconnecting to a later test that happens to reuse the port.
  for (const context of contexts.splice(0)) await context.close().catch(() => {});
  await server?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

async function person(browser: Browser, name: string, path = "plan.md"): Promise<Page> {
  const context = await browser.newContext();
  contexts.push(context);
  await context.addInitScript((who) => {
    // A returning visitor who has already chosen a name.
    if (!localStorage.getItem("quire:identity")) {
      localStorage.setItem("quire:identity", JSON.stringify({ id: `u_${who.toLowerCase()}01`, name: who, color: "#2f9e44", kind: "human", chosen: true }));
    }
  }, name);
  const page = await context.newPage();
  await page.goto(`${base}/?doc=${path}`);
  await expect(page.locator(".status-text")).toHaveText("live");
  return page;
}

const editorText = (page: Page): Promise<string> =>
  page.evaluate(() => (window as unknown as { __quireView: { state: { doc: { toString(): string } } } }).__quireView.state.doc.toString());

test("a chosen name is shown to teammates and survives a reload", async ({ page, browser }) => {
  await page.goto(`${base}/?doc=plan.md`);
  await expect(page.locator("#me-btn")).toHaveText("Set your name");
  await page.locator("#me-btn").click();
  await page.getByRole("textbox", { name: "Your name" }).fill("Priya");
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect(page.locator("#me-btn")).toHaveText("You: Priya");

  const teammate = await person(browser, "Arun");
  await expect(teammate.getByRole("button", { name: "Follow Priya" })).toBeVisible();

  await page.reload();
  await expect(page.locator("#me-btn")).toHaveText("You: Priya");
  await expect(teammate.getByRole("button", { name: "Follow Priya" })).toBeVisible();
  // One identity across the reload, not a second Priya.
  await expect(teammate.locator("#presence .avatar")).toHaveCount(2);
  await teammate.context().close();
});

test("the file list shows which documents teammates are in", async ({ browser }) => {
  const me = await person(browser, "Heet", "plan.md");
  const arun = await person(browser, "Arun", "notes.md");
  const notes = me.locator('#files button[data-path="notes.md"] .file-presence');
  await expect(notes).toHaveAttribute("title", "Arun");
  // Nobody needs a dot telling them where they are themselves.
  await expect(me.locator('#files button[data-path="plan.md"] .file-presence')).toHaveCount(0);
  await arun.context().close();
  await expect(notes).toHaveCount(0);
  await me.context().close();
});

test("following a teammate goes where they go, and stops when you act", async ({ browser }) => {
  const me = await person(browser, "Heet", "plan.md");
  const arun = await person(browser, "Arun", "plan.md");
  await me.getByRole("button", { name: "Follow Arun" }).click();
  await expect(me.locator("#follow-bar")).toContainText("Following Arun");

  await arun.locator('#files button[data-path="notes.md"]').click();
  await expect.poll(() => editorText(me)).toContain("The end.");

  // Arun goes to the bottom of a long document; the follower is taken there too.
  await arun.evaluate(() => {
    const view = (window as unknown as { __quireView: { state: { doc: { length: number } }; dispatch(t: unknown): void; focus(): void } }).__quireView;
    view.focus();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
  });
  await expect(me.locator(".cm-content")).toContainText("The end.");
  await expect(me.locator(".cm-line", { hasText: "The end." })).toBeInViewport();

  await me.locator(".cm-content").click();
  await expect(me.locator("#follow-bar")).toBeHidden();
  await me.context().close();
  await arun.context().close();
});

test("tasks are Markdown checkboxes anyone with edit access can tick", async ({ browser }) => {
  const arun = await person(browser, "Arun");
  const heet = await person(browser, "Heet");
  await expect(arun.locator("#tasks .task-row")).toHaveCount(2);
  await arun.locator("#task-filter").getByRole("button", { name: "@Arun" }).click();
  await expect(arun.locator("#tasks .task-row")).toHaveCount(1);
  // Click rather than check(): a completed task leaves the open list, so there is no
  // checked box left to confirm. The file and the teammate's view are the evidence.
  await arun.getByRole("checkbox", { name: "Complete: Draft the API @Arun" }).click();

  await expect.poll(() => readFile(join(root, "plan.md"), "utf8")).toContain("- [x] Draft the API @Arun");
  await expect.poll(() => editorText(heet)).toContain("- [x] Draft the API @Arun");
  await expect(heet.locator("#tasks .task-row")).toHaveCount(1);
  await expect(heet.locator("#activity")).toContainText("Arun updated a task in plan.md - Completed: Draft the API @Arun");
  await arun.context().close();
  await heet.context().close();
});

test("activity shows who changed what, with names marked as self-reported", async ({ browser }) => {
  const arun = await person(browser, "Arun");
  const heet = await person(browser, "Heet");
  await arun.locator(".cm-content").click();
  await arun.keyboard.press("Control+End");
  await arun.keyboard.type(" Arun wrote this.");
  await expect(heet.locator("#activity .activity-row", { hasText: "Arun edited plan.md" })).toBeVisible({ timeout: 8000 });
  await expect(heet.locator("#activity .activity-row").first()).toHaveAttribute("title", /self-reported/);
  await arun.context().close();
  await heet.context().close();
});

test("an expired link says so instead of just going offline", async ({ page }) => {
  const { token } = (await (await fetch(`${base}/api/share?role=edit`, { method: "POST" })).json()) as { token: string };
  await page.goto(`${base}/?doc=plan.md&share=${token}`);
  await expect(page.locator(".status-text")).toHaveText("live");
  await fetch(`${base}/api/share?token=${token}`, { method: "DELETE" });
  await page.evaluate(() => (window as unknown as { __quireView?: unknown }) && fetch("/api/files"));
  // Drop the live connection the way a revocation would be discovered.
  for (const room of server.rooms.values()) for (const ws of (room as unknown as { sockets: Set<{ terminate(): void }> }).sockets) ws.terminate();
  await expect(page.locator("#connection-banner")).toContainText("expired or was revoked", { timeout: 8000 });
});

test("an unreachable host says so, and the banner clears on reconnect", async ({ page }) => {
  await page.goto(`${base}/?doc=plan.md`);
  await expect(page.locator(".status-text")).toHaveText("live");
  const port = server.port;
  await server.close();
  await expect(page.locator("#connection-banner")).toContainText("Can't reach the Quire host", { timeout: 8000 });
  server = await QuireServer.start({ root, port, git: false, webRoot: resolve("packages/web/dist") });
  await expect(page.locator(".status-text")).toHaveText("live", { timeout: 15_000 });
  await expect(page.locator("#connection-banner")).toBeHidden();
});

test("a view link opens without a single refused write", async ({ page }) => {
  const { token } = (await (await fetch(`${base}/api/share?role=view`, { method: "POST" })).json()) as { token: string };
  await page.goto(`${base}/?doc=plan.md&share=${token}`);
  await expect(page.locator(".cm-content")).toContainText("Intro.");
  await page.waitForTimeout(2500);
  const { events } = (await (await fetch(`${base}/api/activity`)).json()) as { events: Array<{ kind: string }> };
  expect(events.filter((e) => e.kind === "refused")).toEqual([]);
  await expect(page.locator(".toast")).toHaveCount(0);
  await expect(page.getByRole("checkbox").first()).toBeDisabled();
});
