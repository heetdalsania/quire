import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createQuireMcpServer } from "@quire/mcp";
import { QuireServer } from "@quire/server";

/** Getting someone in, checking what an agent did, and getting back what went missing. */

const contexts: BrowserContext[] = [];
let dir: string;
let root: string;
let server: QuireServer;
let base: string;
test.beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-hand-"));
  root = join(dir, "vault");
  await mkdir(root);
  await mkdir(join(dir, "usb"));
  await writeFile(join(root, "plan.md"), "# Plan\n\nAlpha one two.\n");
  await writeFile(join(root, "spec.md"), "# Spec\n\nBeta one two.\n");
  server = await QuireServer.start({ root, port: 0, git: false, webRoot: resolve("packages/web/dist"), backupDir: join(dir, "usb") });
  base = `http://127.0.0.1:${server.port}`;
});
test.afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close().catch(() => {});
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

const live = (page: Page) => expect(page.locator(".status-text")).toHaveText("live");
const named = (page: Page, name: string) => page.addInitScript((who) => {
  if (!localStorage.getItem("quire:identity")) localStorage.setItem("quire:identity", JSON.stringify({ id: `u_${who.toLowerCase()}01`, name: who, color: "#2f9e44", kind: "human", chosen: true }));
}, name);
const agentCalls = async (name = "Claude") => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await (await createQuireMcpServer({ serverUrl: base, agentName: name, agentColor: "#ea9d34", polite: false })).connect(a);
  const agent = new Client({ name: "t", version: "1" });
  await agent.connect(b);
  return { call: (tool: string, args: object) => agent.callTool({ name: tool, arguments: args as never }), close: () => agent.close() };
};

test("one message is all a teammate needs, and revoking it puts them out", async ({ page, browser }) => {
  await named(page, "Heet");
  await page.goto(`${base}/?doc=plan.md`);
  await live(page);
  await page.locator("#share-btn").click();
  await page.getByRole("button", { name: "Invite someone" }).click();
  const dialog = page.getByRole("dialog", { name: "Invite someone" });
  await expect(dialog.getByText("only work on this computer")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("invite-form.png") });
  await dialog.getByLabel("Who is it for?").fill("Arun");
  await dialog.getByLabel("Message").fill("Please check the plan.");
  await dialog.getByRole("button", { name: "Create and copy invite" }).click();
  const message = await dialog.getByLabel("Invitation to send").inputValue();
  expect(message).toContain("Hi Arun, Heet invited you to read and edit our documents in Quire.");
  await page.screenshot({ path: test.info().outputPath("invite.png") });

  const context = await browser.newContext();
  contexts.push(context);
  const guest = await context.newPage();
  await guest.goto(/http\S+/.exec(message)![0]);
  const welcome = guest.getByRole("dialog", { name: "Heet invited you" });
  await expect(welcome).toContainText("Please check the plan.");
  await expect(welcome).toContainText("You can read and edit 2 documents until");
  await guest.screenshot({ path: test.info().outputPath("welcome.png") });
  await welcome.getByLabel("Your name").fill("Arun Kumar");
  await welcome.getByRole("button", { name: "Join and connect my AI agent" }).click();
  await expect(guest.locator("#agent-setup textarea").first()).toHaveValue(/--name "Arun's Claude Code" --share \S+/);
  await guest.keyboard.press("Escape");
  await expect(guest.locator("#me-btn")).toHaveText("You: Arun Kumar");
  expect(new URL(guest.url()).searchParams.has("invite")).toBe(false);
  await live(guest);
  await guest.locator(".cm-content").click();
  await guest.keyboard.type("Arun was here. ");
  await expect(page.locator(".cm-content")).toContainText("Arun was here.");

  await dialog.getByRole("button", { name: "Revoke the link for Arun" }).click();
  await expect(dialog.getByText("Links that work now")).toHaveCount(0);
  await expect(guest.locator("#connection-banner")).toContainText("expired or was revoked");
  await guest.reload();
  await expect(guest.locator("#docpath")).toContainText("expired or was revoked");
});

test("the invitation warns about a key in a document before anyone is let in", async ({ page }) => {
  await writeFile(join(root, "setup.md"), `# Setup\n\nkey: AKIA${"ABCDEFGH12345678"}\n`);
  await expect.poll(() => server.vault.list()).toContain("setup.md");
  await named(page, "Heet");
  await page.goto(`${base}/?doc=plan.md`);
  await live(page);
  await page.locator("#share-btn").click();
  await page.getByRole("button", { name: "Invite someone" }).click();
  const dialog = page.getByRole("dialog", { name: "Invite someone" });
  await expect(dialog.getByText("One line looks like a password or key")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Create invite anyway" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("secret.png") });
  await dialog.getByRole("button", { name: "Only this one" }).click();
  await expect(dialog.getByRole("button", { name: "Create and copy invite" })).toBeVisible();
  await dialog.getByRole("button", { name: "All" }).click();
  await dialog.getByRole("button", { name: "setup.md:3" }).click();
  await expect(page.locator("#docpath")).toHaveText("setup.md");
});

test("an agent's suggestions across documents are decided in one place", async ({ page }) => {
  const agent = await agentCalls();
  for (const [path, word] of [["plan.md", "one"], ["plan.md", "two"], ["spec.md", "one"]] as const) {
    await agent.call("edit_document", { path, old_text: word, new_text: word.toUpperCase(), suggest: true, reason: `Shout ${word}` });
  }
  await named(page, "Heet");
  await page.goto(`${base}/?doc=plan.md`);
  await page.getByRole("button", { name: "Review all 3 suggestions" }).click();
  const dialog = page.getByRole("dialog", { name: "Review suggestions" });
  await expect(dialog.getByText("3 suggestions in 2 documents")).toBeVisible();
  await expect(dialog.getByText("Shout two")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("review.png") });
  await dialog.getByLabel(/on line 3 of plan.md/).nth(1).uncheck();
  await dialog.getByRole("button", { name: "Accept 2" }).click();
  await expect(dialog.getByText("1 suggestion in 1 document")).toBeVisible();
  await expect.poll(() => readFile(join(root, "spec.md"), "utf8")).toBe("# Spec\n\nBeta ONE two.\n");
  expect(await readFile(join(root, "plan.md"), "utf8")).toBe("# Plan\n\nAlpha ONE two.\n");
  // What was left for later stays left until someone picks it.
  await expect(dialog.getByRole("button", { name: "Reject 0" })).toBeDisabled();
  await dialog.getByLabel(/on line 3 of plan.md/).check();
  await dialog.getByRole("button", { name: "Reject 1" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("#review-all")).toBeHidden();
  await expect(page.locator(".cm-content")).toContainText("Alpha ONE two.");
  await agent.close();
});

test("following an agent shows where it is working", async ({ page }) => {
  const lines = Array.from({ length: 300 }, (_, n) => `Line ${n + 1}.`).join("\n\n");
  await writeFile(join(root, "long.md"), `${lines}\n`);
  await expect.poll(() => server.vault.list()).toContain("long.md");
  const agent = await agentCalls();
  await agent.call("read_document", { path: "long.md" });
  await named(page, "Heet");
  await page.goto(`${base}/?doc=long.md`);
  await live(page);
  await page.getByRole("button", { name: "Follow Claude" }).click();
  await expect(page.locator("#follow-bar")).toContainText("Following Claude");
  await expect(page.locator(".cm-line", { hasText: "Line 290" })).toHaveCount(0);
  await agent.call("edit_document", { path: "long.md", old_text: "Line 290.", new_text: "Line 290, checked." });
  await expect(page.locator(".cm-line", { hasText: "Line 290, checked." })).toBeInViewport();
  await agent.close();
});

test("a deleted document says so and comes back with what was typed since", async ({ page }) => {
  await named(page, "Heet");
  await page.goto(`${base}/?doc=plan.md`);
  await live(page);
  await rm(join(root, "plan.md"));
  await expect(page.locator("#deleted-banner")).toBeVisible();
  await page.locator(".cm-content").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("Still typing.");
  await page.screenshot({ path: test.info().outputPath("deleted.png") });
  await expect.poll(() => server.vault.getDoc("plan.md").getContent()).toContain("Still typing.");
  await page.getByRole("button", { name: "Put it back" }).click();
  await expect.poll(() => readFile(join(root, "plan.md"), "utf8").catch(() => "")).toBe("# Plan\n\nAlpha one two.\nStill typing.");
  await expect(page.locator("#deleted-banner")).toBeHidden();

  // And one that nobody had open.
  await rm(join(root, "spec.md"));
  await page.getByRole("button", { name: "Deleted documents (1)" }).click();
  const dialog = page.getByRole("dialog", { name: "Deleted documents" });
  await expect(dialog.locator(".deleted-preview")).toContainText("Beta one two.");
  await page.screenshot({ path: test.info().outputPath("deleted-list.png") });
  await dialog.getByRole("button", { name: "Put it back" }).click();
  await expect(page.locator("#docpath")).toHaveText("spec.md");
  expect(await readFile(join(root, "spec.md"), "utf8")).toBe("# Spec\n\nBeta one two.\n");
});

test("a renamed document stays open under its new name", async ({ page }) => {
  await named(page, "Heet");
  await page.goto(`${base}/?doc=plan.md`);
  await live(page);
  await rename(join(root, "plan.md"), join(root, "final.md"));
  await expect(page.locator("#docpath")).toHaveText("final.md");
  await live(page);
  await page.locator(".cm-content").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("Typed after.");
  await expect.poll(() => readFile(join(root, "final.md"), "utf8")).toBe("# Plan\n\nAlpha one two.\nTyped after.");
  await expect(page.locator("#deleted-banner")).toBeHidden();
  expect((await readdir(root)).filter((n) => n.endsWith(".md")).sort()).toEqual(["final.md", "spec.md"]);
});

test("a task gets a date, goes to its reviewer and is finished by them", async ({ page, browser }) => {
  await writeFile(join(root, "tasks.md"), "- [ ] Draft the API @Arun review:@Heet\n- [ ] Old thing due:2020-01-01\n");
  await expect.poll(() => server.vault.list()).toContain("tasks.md");
  const open = async (who: string, existing?: Page) => {
    let target = existing;
    if (!target) { const context = await browser.newContext(); contexts.push(context); target = await context.newPage(); }
    await named(target, who);
    await target.goto(`${base}/?doc=tasks.md`);
    await live(target);
    return target;
  };
  const heet = await open("Heet", page);
  const arun = await open("Arun");
  await expect(arun.locator(".task-row").first()).toContainText(/Old thing.*Overdue/);
  await arun.getByRole("button", { name: "Due date and review: Draft the API @Arun" }).click();
  await arun.getByLabel("Due date", { exact: true }).fill("2099-03-04");
  await arun.getByRole("button", { name: "Set", exact: true }).click();
  await expect(arun.locator(".task-row").nth(1)).toContainText("2099");
  await arun.getByRole("checkbox", { name: "Complete: Draft the API @Arun" }).click();
  await expect(arun.locator(".toast")).toContainText("Sent to @Heet to check");
  await expect.poll(() => readFile(join(root, "tasks.md"), "utf8")).toContain("- [ ] Draft the API @Arun review:@Heet due:2099-03-04 #needs-review\n");

  await heet.locator("#task-filter").getByRole("button", { name: "To review" }).click();
  await expect(heet.locator(".task-row")).toHaveCount(1);
  await expect(heet.locator(".task-row")).toContainText("Waiting for @Heet");
  await heet.locator("#tasks-section").screenshot({ path: test.info().outputPath("tasks.png") });
  await heet.getByRole("checkbox", { name: "Approve and complete: Draft the API @Arun" }).click();
  await expect.poll(() => readFile(join(root, "tasks.md"), "utf8")).toContain("- [x] Draft the API @Arun review:@Heet due:2099-03-04\n");
});

test("the owner can back up now and is told when backups stop working", async ({ page }) => {
  await named(page, "Heet");
  await page.goto(`${base}/?doc=plan.md`);
  await live(page);
  await page.locator("#insight-btn").click();
  await page.getByRole("button", { name: "Back up now" }).click();
  await expect(page.locator(".toast")).toHaveText("Backed up.");
  await rename(join(dir, "usb"), join(dir, "gone"));
  await page.locator("#insight-btn").click();
  await page.getByRole("button", { name: "Back up now" }).click();
  await expect(page.locator(".toast")).toContainText("Backup failed. The backup folder is not there");
  await page.locator("#insight-btn").click();
  await expect(page.locator(".popover")).toContainText("Not working");
  await page.waitForTimeout(300);
  await page.screenshot({ path: test.info().outputPath("backup.png") });
});
