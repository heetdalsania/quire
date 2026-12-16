import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { QuireServer } from "@quire/server";

/**
 * Connections that fail the way real ones do: silently.
 *
 * A laptop that slept or a tunnel that died does not close its socket. Nothing arrives and
 * nothing says so, which makes it the case where a person types the most before noticing.
 */

const contexts: BrowserContext[] = [];
let root: string;
let server: QuireServer;
let port = 0;
let proxy: Server;
let proxyPort = 0;
let silent = false;
const pairs = new Set<[Socket, Socket]>();

async function start(persist = true): Promise<void> {
  server = await QuireServer.start({
    root, port, git: false, webRoot: resolve("packages/web/dist"), appendOnlyLogs: ["progress.md"], persist,
  });
  port = server.port;
}

/** Cut existing connections for good, as the network does once it gives up on them. */
function dropConnections(): void {
  for (const [a, b] of pairs) { a.destroy(); b.destroy(); }
  pairs.clear();
}

test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "quire-conn-"));
  await writeFile(join(root, "plan.md"), "# Plan\n\nIntro.\n");
  await writeFile(join(root, "progress.md"), "# Board\n\nTasks.\n\n## Iteration log\n\n- one\n");
  port = 0;
  silent = false;
  await start();
  proxy = createServer((client) => {
    const upstream = connect(port, "127.0.0.1");
    const pair: [Socket, Socket] = [client, upstream];
    pairs.add(pair);
    client.on("data", (chunk) => { if (!silent) upstream.write(chunk); });
    upstream.on("data", (chunk) => { if (!silent) client.write(chunk); });
    for (const [a, b] of [[client, upstream], [upstream, client]] as const) {
      a.on("error", () => {});
      a.on("close", () => { if (!silent) b.destroy(); });
    }
  });
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
  proxyPort = (proxy.address() as { port: number }).port;
});
test.afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close().catch(() => {});
  silent = false;
  dropConnections();
  await new Promise((done) => proxy.close(done));
  await server?.close();
  await rm(root, { recursive: true, force: true });
});

async function openDoc(page: Page, path: string, via = proxyPort): Promise<void> {
  await page.goto(`http://127.0.0.1:${via}/?doc=${path}`);
  await expect(page.locator(".status-text")).toHaveText("live");
  await expect.poll(() => editorText(page)).toContain("#");
}

const editorText = (page: Page): Promise<string> =>
  page.evaluate(() => (window as unknown as { __quireView: { state: { doc: { toString(): string } } } }).__quireView.state.doc.toString());

async function insertAfter(page: Page, find: string, text: string): Promise<void> {
  await page.evaluate(({ find, text }) => {
    const view = (window as unknown as { __quireView: { state: { doc: { toString(): string } }; dispatch(t: unknown): void } }).__quireView;
    const index = view.state.doc.toString().indexOf(find);
    if (index === -1) throw new Error(`not found: ${find}`);
    view.dispatch({ changes: { from: index + find.length, insert: text } });
  }, { find, text });
}

test("a connection that goes silent is noticed, and what was typed still arrives", async ({ page }) => {
  await openDoc(page, "plan.md");
  silent = true;
  await insertAfter(page, "Intro.", " Typed into a dead connection.");
  await expect(page.locator(".status-text")).toHaveText("offline", { timeout: 20_000 });

  silent = false;
  dropConnections();
  await expect(page.locator(".status-text")).toHaveText("live", { timeout: 20_000 });
  await expect.poll(() => readFile(join(root, "plan.md"), "utf8"), { timeout: 10_000 }).toContain("Typed into a dead connection.");
});

test("words typed into a dead connection survive the host restarting", async ({ page }) => {
  test.setTimeout(60_000);
  await openDoc(page, "plan.md");
  // Someone else's edit the host does have: it must not be merged in twice.
  await fetch(`http://127.0.0.1:${port}/api/files`);
  server.vault.getDoc("plan.md").text.insert(0, "From a teammate.\n");
  await expect.poll(() => editorText(page)).toContain("From a teammate.");

  silent = true;
  await insertAfter(page, "Intro.", " Typed before anyone noticed.");
  await page.waitForTimeout(500);
  await server.close();
  await start();
  silent = false;
  dropConnections();

  await expect.poll(() => readFile(join(root, "plan.md"), "utf8"), { timeout: 30_000 }).toContain("Typed before anyone noticed.");
  const saved = await readFile(join(root, "plan.md"), "utf8");
  for (const once of ["# Plan", "Intro.", "From a teammate.", "Typed before anyone noticed."]) {
    expect(saved.split(once).length, once).toBe(2);
  }
});

test("repeated refusals never leave someone typing to themselves", async ({ page, browser }) => {
  test.setTimeout(60_000);
  await openDoc(page, "progress.md");
  const context = await browser.newContext();
  contexts.push(context);
  const teammate = await context.newPage();
  await openDoc(teammate, "progress.md");

  for (let i = 0; i < 5; i++) {
    await insertAfter(page, "- one", ` (try ${i})`);
    await page.waitForTimeout(700);
  }
  await expect.poll(() => editorText(page), { timeout: 20_000 }).not.toContain("(try");
  await insertAfter(page, "Tasks.", "\nStill heard by everyone.");
  await expect.poll(() => editorText(teammate), { timeout: 10_000 }).toContain("Still heard by everyone.");
});

test("a restart keeps an offline suggestion a suggestion, without reloading the page", async ({ page }) => {
  test.setTimeout(60_000);
  await openDoc(page, "plan.md");
  await page.evaluate(() => { (window as unknown as { stillHere: boolean }).stillHere = true; });
  await server.close();
  await expect(page.locator(".status-text")).toHaveText("offline");
  await page.locator("#suggest-btn").click();
  await insertAfter(page, "Intro.", " Only a proposal.");
  await expect(page.locator("#sug-count")).toHaveText("1");
  await start();
  await expect(page.locator(".status-text")).toHaveText("live", { timeout: 20_000 });

  await expect.poll(() => server.vault.getDoc("plan.md").getFullText()).toContain("Only a proposal.");
  // Nobody accepted it, so it must not have become part of the document.
  expect(server.vault.getDoc("plan.md").getContent()).not.toContain("Only a proposal.");
  expect(await readFile(join(root, "plan.md"), "utf8")).not.toContain("Only a proposal.");
  await expect(page.locator("#sug-count")).toHaveText("1");
  expect(await page.evaluate(() => (window as unknown as { stillHere?: boolean }).stillHere)).toBe(true);
});

test("a host that kept no history still gets the words, once", async ({ page }) => {
  test.setTimeout(60_000);
  await server.close();
  await start(false);
  await openDoc(page, "plan.md");
  await insertAfter(page, "Intro.", " Saved before.");
  await expect.poll(() => readFile(join(root, "plan.md"), "utf8")).toContain("Saved before.");
  await page.waitForTimeout(1000);
  await server.close();
  await expect(page.locator(".status-text")).toHaveText("offline");
  await insertAfter(page, "Saved before.", " Typed during.");
  await start(false);
  await expect.poll(() => readFile(join(root, "plan.md"), "utf8"), { timeout: 30_000 }).toContain("Typed during.");
  const saved = await readFile(join(root, "plan.md"), "utf8");
  for (const once of ["# Plan", "Saved before.", "Typed during."]) expect(saved.split(once).length, once).toBe(2);
});
