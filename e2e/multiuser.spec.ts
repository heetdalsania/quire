import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { QuireServer } from "@quire/server";

/**
 * Several people in one vault at once, through real browsers.
 *
 * These are the failures a team actually meets: a refusal that silently cuts one person
 * off from everyone else, collaborators blinking out after a network hiccup, and words
 * typed during a host restart that never come back.
 */

const contexts: BrowserContext[] = [];
let root: string;
let server: QuireServer;
let port = 0;
const base = (): string => `http://127.0.0.1:${port}`;

async function start(): Promise<void> {
  server = await QuireServer.start({
    root, port, git: false, webRoot: resolve("packages/web/dist"), appendOnlyLogs: ["progress.md"],
  });
  port = server.port;
}

test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "quire-multi-ui-"));
  await writeFile(join(root, "plan.md"), "# Plan\n\nIntro.\n");
  await writeFile(join(root, "progress.md"), "# Board\n\nTasks.\n\n## Iteration log\n\n- one\n");
  port = 0;
  await start();
});
test.afterEach(async () => {
  // Close every extra browser even when a test fails, so no page from this test keeps
  // reconnecting to a later test that happens to reuse the port.
  for (const context of contexts.splice(0)) await context.close().catch(() => {});
  await server?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

async function openDoc(page: Page, path: string): Promise<void> {
  // Keep a handle on sockets so a test can drop one the way a flaky network would.
  await page.addInitScript(() => {
    const sockets: WebSocket[] = [];
    (window as unknown as { __sockets: WebSocket[] }).__sockets = sockets;
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        sockets.push(this);
      }
    } as typeof WebSocket;
  });
  await page.goto(`${base()}/?doc=${path}`);
  await expect(page.locator(".status-text")).toHaveText("live");
}

/** Edit through the editor, exactly as typing would. */
async function insertAt(page: Page, find: string, text: string, after = false): Promise<void> {
  await page.evaluate(({ find, text, after }) => {
    const view = (window as unknown as { __quireView: { state: { doc: { toString(): string } }; dispatch(t: unknown): void } }).__quireView;
    const index = view.state.doc.toString().indexOf(find);
    if (index === -1) throw new Error(`not found: ${find}`);
    view.dispatch({ changes: { from: after ? index + find.length : index, insert: text } });
  }, { find, text, after });
}

const editorText = (page: Page): Promise<string> =>
  page.evaluate(() => (window as unknown as { __quireView: { state: { doc: { toString(): string } } } }).__quireView.state.doc.toString());

test("a refused edit tells the editor and does not cut them off from the team", async ({ page, browser }) => {
  await openDoc(page, "progress.md");
  const context = await browser.newContext();
  contexts.push(context);
  const teammate = await context.newPage();
  await openDoc(teammate, "progress.md");

  await insertAt(page, "- one", " (rewritten)", true);
  await expect(page.locator(".toast")).toContainText("append-only");
  // The refused text must not linger as if it were saved.
  await expect.poll(() => editorText(page)).not.toContain("(rewritten)");

  await insertAt(page, "Tasks.", "\nNew task from the first editor.", true);
  await expect.poll(() => editorText(teammate), { timeout: 8000 }).toContain("New task from the first editor.");
  await expect.poll(() => readFile(join(root, "progress.md"), "utf8"), { timeout: 8000 })
    .toContain("New task from the first editor.");
  await context.close();
});

test("a view link reconnecting is not mistaken for a refused edit", async ({ page }) => {
  const share = (await (await fetch(`${base()}/api/share?role=view`, { method: "POST" })).json()) as { token: string };
  await page.goto(`${base()}/?doc=plan.md&share=${share.token}`);
  await expect(page.locator(".cm-content")).toContainText("Intro.");
  await page.waitForTimeout(1500);
  await expect(page.locator(".toast")).toHaveCount(0);
});

test("collaborators reappear promptly after a dropped connection", async ({ page, browser }) => {
  await openDoc(page, "plan.md");
  const context = await browser.newContext();
  contexts.push(context);
  const teammate = await context.newPage();
  await openDoc(teammate, "plan.md");
  await expect(page.locator("#presence .avatar")).toHaveCount(2);

  await teammate.evaluate(() => (window as unknown as { __sockets: WebSocket[] }).__sockets.at(-1)!.close());
  await expect(page.locator("#presence .avatar")).toHaveCount(1);
  // Waiting for the periodic presence renewal leaves people invisible for fifteen seconds.
  await expect(page.locator("#presence .avatar")).toHaveCount(2, { timeout: 4000 });
  await context.close();
});

test("words typed while the host restarts survive the restart", async ({ page, browser }) => {
  await openDoc(page, "plan.md");
  await server.close();
  await expect(page.locator(".status-text")).toHaveText("offline");
  await insertAt(page, "Intro.", "\nTyped during the outage.", true);
  await start();

  await expect.poll(() => readFile(join(root, "plan.md"), "utf8"), { timeout: 15_000 })
    .toContain("Typed during the outage.");
  const saved = await readFile(join(root, "plan.md"), "utf8");
  // Merging the old document into the new host would double it.
  expect(saved.split("# Plan").length).toBe(2);
  expect(saved.split("Typed during the outage.").length).toBe(2);

  const context = await browser.newContext();
  contexts.push(context);
  const teammate = await context.newPage();
  await openDoc(teammate, "plan.md");
  await expect.poll(() => editorText(teammate)).toContain("Typed during the outage.");
  await context.close();
});

test("the host shuts down promptly while teammates are reconnecting", async ({ page, browser }) => {
  await openDoc(page, "plan.md");
  const context = await browser.newContext();
  contexts.push(context);
  const teammate = await context.newPage();
  await openDoc(teammate, "plan.md");
  // A restart makes every tab reconnect its socket and event stream at once.
  await server.close();
  await start();
  await expect(page.locator(".status-text")).toHaveText("live", { timeout: 15_000 });
  await expect(teammate.locator(".status-text")).toHaveText("live", { timeout: 15_000 });
  for (let i = 0; i < 3; i++) {
    const started = Date.now();
    await server.close();
    // Ctrl+C used to wait half a minute here for connections that arrived mid-shutdown.
    expect(Date.now() - started).toBeLessThan(3000);
    await start();
    await expect(page.locator(".status-text")).toHaveText("live", { timeout: 15_000 });
  }
});
