import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createQuireMcpServer } from "@quire/mcp";
import { CommentStore } from "@quire/bridge";
import { QuireServer } from "@quire/server";

/** Seeing what changed, approving a version, and handing feedback to an agent. */

const contexts: BrowserContext[] = [];
let root: string;
let server: QuireServer;
let base: string;
test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "quire-feedback-"));
  await writeFile(join(root, "plan.md"), "# Plan\n\nWe ship on Friday.\n\nThe team is small.\n");
  await writeFile(join(root, "notes.md"), "# Notes\n");
  server = await QuireServer.start({ root, port: 0, git: false, webRoot: resolve("packages/web/dist") });
  base = `http://127.0.0.1:${server.port}`;
});
test.afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close().catch(() => {});
  await server.close();
  await rm(root, { recursive: true, force: true });
});

const live = (page: Page) => expect(page.locator(".status-text")).toHaveText("live");
const named = (page: Page, name: string) => page.addInitScript((who) => {
  if (!localStorage.getItem("quire:identity")) localStorage.setItem("quire:identity", JSON.stringify({ id: `u_${who.toLowerCase()}01`, name: who, color: "#2f9e44", kind: "human", chosen: true }));
}, name);
const agentCalls = async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await (await createQuireMcpServer({ serverUrl: base, agentName: "Claude", agentColor: "#ea9d34", polite: false })).connect(a);
  const agent = new Client({ name: "t", version: "1" });
  await agent.connect(b);
  return {
    call: async (tool: string, args: object) => ((await agent.callTool({ name: tool, arguments: args as never })).content as Array<{ text: string }>)[0]!.text,
    close: () => agent.close(),
  };
};
const openDoc = async (page: Page, path: string) => {
  await page.locator(`#files button[data-path="${path}"]`).click();
  await expect(page.locator("#docpath")).toHaveText(path);
  await live(page);
};

test("coming back says what changed while you were away, in sentences", async ({ page }) => {
  await named(page, "Heet");
  await page.goto(`${base}/?doc=plan.md`);
  await live(page);
  await expect(page.locator("#since-banner")).toBeHidden();
  await openDoc(page, "notes.md");

  const agent = await agentCalls();
  await agent.call("edit_document", { path: "plan.md", old_text: "Friday", new_text: "Monday, after the demo" });
  await agent.close();

  await openDoc(page, "plan.md");
  await expect(page.locator("#since-text")).toHaveText("Since you were last here, just now: 4 words added, 1 removed, by Claude.");
  await page.screenshot({ path: test.info().outputPath("since.png") });
  // Not looked at yet, so it is still there next time.
  await page.reload();
  await expect(page.locator("#since-banner")).toBeVisible();

  await page.getByRole("button", { name: "See what changed" }).click();
  const dialog = page.getByRole("dialog", { name: "What changed" });
  await expect(dialog.locator(".redline p")).toHaveCount(1);
  await expect(dialog.locator("del")).toHaveText("Friday");
  await expect(dialog.locator("ins")).toHaveText("Monday, after the demo");
  await page.screenshot({ path: test.info().outputPath("what-changed.png") });
  await dialog.getByRole("button", { name: "Mark as seen" }).click();
  await expect(page.locator("#since-banner")).toBeHidden();
  await page.reload();
  await live(page);
  await expect(page.locator("#since-banner")).toBeHidden();
});

test("an approval shows when the text has moved on, and what moved", async ({ page, browser }) => {
  const reviewer = server.shares.create({ role: "comment", path: "plan.md" });
  const context = await browser.newContext();
  contexts.push(context);
  const guest = await context.newPage();
  await named(guest, "Arun");
  await guest.goto(`${base}/?doc=plan.md&share=${reviewer.token}`);
  await live(guest);
  // A reviewer's link is for commenting, so commenting and replying have to work through it.
  await guest.locator(".cm-line", { hasText: "The team is small." }).click();
  await guest.locator(".cm-content").press("Home");
  await guest.locator(".cm-content").press("Shift+End");
  await guest.getByRole("button", { name: "Comment on selection" }).click();
  await guest.getByPlaceholder("What needs saying?").fill("How small?");
  await guest.locator(".composer").getByRole("button", { name: "Comment", exact: true }).click();
  await guest.locator("#comments .card").getByLabel("Reply to this comment").fill("Three people.");
  await guest.locator("#comments .card").getByRole("button", { name: "Reply", exact: true }).click();
  await expect.poll(() => new CommentStore(server.vault.getDoc("plan.md").doc).list().map((t) => [t.body, t.replies.map((r) => r.body)]))
    .toEqual([["How small?", ["Three people."]]]);
  await expect(guest.locator("#connection-banner")).toBeHidden();
  await guest.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(guest.locator(".signoff.current")).toHaveText(/Arun approved this version/);
  await expect(guest.getByRole("button", { name: "Approved by you" })).toBeDisabled();

  await named(page, "Heet");
  await page.goto(`${base}/?doc=plan.md`);
  await live(page);
  await expect(page.locator(".signoff.current")).toHaveText(/Arun approved this version/);

  const agent = await agentCalls();
  expect(await agent.call("check_signoff", { path: "plan.md" })).toContain("signed off by 1 of 1");
  // An agent cannot change approved text; its edit waits for a person.
  expect(await agent.call("edit_document", { path: "plan.md", old_text: "small", new_text: "growing" })).toContain("signed off by Arun, so this went in as suggestion");
  expect(await agent.call("check_signoff", { path: "plan.md" })).toContain("signed off by 1 of 1");
  await expect(page.locator(".signoff.current")).toHaveText(/Arun approved this version/);
  await page.locator(".card").filter({ hasText: "growing" }).getByRole("button", { name: "Accept" }).click();
  expect(await agent.call("check_signoff", { path: "plan.md" })).toContain("approved an earlier version");
  await agent.close();

  await expect(guest.locator(".signoff.stale")).toHaveText(/Arun approved an earlier version/);
  await expect(page.locator(".signoff.stale")).toHaveText(/Arun approved an earlier version/);
  await page.locator("#signoff-section").screenshot({ path: test.info().outputPath("signoff.png") });
  await page.locator(".signoff.stale").getByRole("button", { name: "What changed" }).click();
  const dialog = page.getByRole("dialog", { name: "Changed since Arun approved" });
  await expect(dialog.locator("ins")).toHaveText("growing");
  await dialog.getByRole("button", { name: "Close" }).click();

  await guest.getByRole("button", { name: "Approve this version" }).click();
  await expect(page.locator(".signoff.current")).toHaveText(/Arun approved this version/);
  await expect.poll(() => server.activity.list().filter((e) => e.kind === "signoff").map((e) => [e.actor, e.detail])).toEqual([["Arun", "approved"], ["Arun", "approved"]]);
});

test("approving in a scrolled panel leaves it still, and a new suggestion does not push the reader away", async ({ page }) => {
  test.setTimeout(60_000);
  const { doc, text } = server.vault.getDoc("plan.md");
  const store = new CommentStore(doc);
  for (let i = 0; i < 12; i++) store.add({ text, from: 2, to: 6, body: `Comment ${i}`, authorId: "u_heet01", authorName: "Heet" });
  await named(page, "Arun");
  await page.goto(`${base}/?doc=plan.md`);
  await live(page);
  await expect(page.locator("#comments .card")).toHaveCount(12);
  // WebKit could move the panel a pixel up and down for good, depending on where it was scrolled to.
  const moving = await page.evaluate(async () => {
    const rail = document.querySelector("#rail")!;
    const frames = async (n: number) => { for (let i = 0; i < n; i++) await new Promise((done) => requestAnimationFrame(done)); };
    const press = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("#signoffs button")].find((b) => b.textContent === name)!.click();
    const found: string[] = [];
    for (let from = 20; from <= 130; from += 7) {
      rail.scrollTop = from;
      await frames(2);
      press("Approve");
      await frames(2);
      const seen = [rail.scrollTop];
      for (let i = 0; i < 4; i++) { await frames(1); seen.push(rail.scrollTop); }
      if (seen.filter((at, i) => i > 0 && at !== seen[i - 1]).length > 2) found.push(`from ${from}: ${seen.join(", ")}`);
      press("Withdraw");
    }
    return found;
  });
  expect(moving).toEqual([]);

  const last = page.locator("#comments .card").last();
  await page.locator("#rail").evaluate((rail) => { rail.scrollTop = 500; });
  const before = (await last.boundingBox())!.y;
  const agent = await agentCalls();
  await agent.call("edit_document", { path: "plan.md", old_text: "Friday", new_text: "Monday", suggest: true });
  await agent.close();
  await expect(page.locator("#suggestions .card")).toHaveCount(1);
  await expect.poll(async () => Math.abs((await last.boundingBox())!.y - before)).toBeLessThan(3);
});

test("comments go to an agent with one click, and its answers come back to the thread", async ({ page }) => {
  await named(page, "Heet");
  await page.goto(`${base}/?doc=plan.md`);
  await live(page);
  const editor = page.locator(".cm-content");
  await page.locator(".cm-line", { hasText: "We ship on Friday." }).click();
  await editor.press("Home");
  await editor.press("Shift+End");
  await page.getByRole("button", { name: "Comment on selection" }).click();
  await page.getByPlaceholder("What needs saying?").fill("Which Friday?");
  await page.locator(".composer").getByRole("button", { name: "Comment", exact: true }).click();
  const card = page.locator("#comments .card").first();
  await card.getByLabel("Reply to this comment").fill("The 20th, I think.");
  await card.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(card.locator(".reply")).toHaveText("Heet: The 20th, I think.");

  await page.getByRole("button", { name: "Hand to an agent" }).click();
  await expect(page.locator(".toast")).toContainText("Handed 1 comment to any agent.");
  await expect(card.locator(".chip")).toHaveText("for any agent");
  await expect(page.getByRole("button", { name: "Hand to an agent" })).toBeHidden();

  const agent = await agentCalls();
  const todo = await agent.call("list_assignments", {});
  expect(todo).toContain("Which Friday?");
  expect(todo).toContain("reply from Heet: The 20th, I think.");
  const id = /c_[a-z0-9_]+/.exec(todo)![0];
  await agent.call("reply_to_comment", { path: "plan.md", thread_id: id, body: "Confirmed: 20 December.", resolve: true });
  await expect(card).toHaveClass(/resolved/);
  await expect(card.locator(".reply").nth(1)).toHaveText("Claude: Confirmed: 20 December.");
  await expect(card.locator(".chip")).toHaveText("for Claude");
  await page.locator("#rail").screenshot({ path: test.info().outputPath("handed.png") });

  // A specific agent can be picked too, from the ones that have been here.
  await card.getByRole("button", { name: "Reopen" }).click();
  await card.getByRole("button", { name: "Unassign" }).click();
  await card.getByRole("button", { name: "Assign" }).click();
  await page.locator(".popover").getByRole("button", { name: "Claude" }).click();
  await expect(card.locator(".chip")).toHaveText("for Claude");
  expect(await agent.call("list_assignments", {})).toContain(id);
  await agent.close();
});
