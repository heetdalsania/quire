import { expect, test, type Page } from "@playwright/test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { QuireServer } from "@quire/server";

/** Finding your way in a long document, keeping agent instructions in one place, and sharing everything as one page. */

let root: string;
let server: QuireServer;
let base: string;
test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "quire-nav-"));
  await mkdir(join(root, "docs"));
  const filler = (n: number) => Array.from({ length: n }, (_, i) => `Line ${i + 1} of the section.`).join("\n\n");
  await writeFile(join(root, "guide.md"), `# Guide\n\n${filler(40)}\n\n## Setup\n\n${filler(40)}\n\n### Ports\n\n\`\`\`sh\n# not a heading\n\`\`\`\n\n## Release\n\n${filler(40)}\n\nSee [[docs/faq]] and [the FAQ](docs/faq.md).\n`);
  await writeFile(join(root, "docs/faq.md"), "# FAQ\n\nAsk in the channel.\n");
  await writeFile(join(root, "AGENTS.md"), "# Rules\n\n- Run the tests before every commit\n- Never push to main directly\n");
  await writeFile(join(root, "CLAUDE.md"), "# Claude\n\n- Prefer small pull requests\n");
  server = await QuireServer.start({ root, port: 0, git: false, webRoot: resolve("packages/web/dist") });
  base = `http://127.0.0.1:${server.port}`;
});
test.afterEach(async () => {
  await server.close();
  await rm(root, { recursive: true, force: true });
});

const live = (page: Page) => expect(page.locator(".status-text")).toHaveText("live");

test("a long document lists its headings and jumps to them", async ({ page }) => {
  await page.goto(`${base}/?doc=guide.md`);
  await live(page);
  const outline = page.getByRole("navigation", { name: "Headings in this document" });
  await expect(outline.getByRole("button")).toHaveText(["Guide", "Setup", "Ports", "Release"]);
  await outline.getByRole("button", { name: "Release" }).click();
  await expect(outline.getByRole("button", { name: "Release" })).toHaveAttribute("aria-current", "location");
  await expect(page.locator(".cm-content .cm-line", { hasText: "## Release" })).toBeInViewport();
  // Typing a heading adds it.
  await page.evaluate(() => {
    const view = (window as unknown as { __quireView: { state: { doc: { length: number } }; dispatch: (t: object) => void } }).__quireView;
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\n## Appendix\n" } });
  });
  await expect(outline.getByRole("button")).toHaveText(["Guide", "Setup", "Ports", "Release", "Appendix"]);
  // A short document needs no outline.
  await page.goto(`${base}/?doc=docs/faq.md`);
  await live(page);
  await expect(page.locator("#docpath")).toHaveText("docs/faq.md");
  await expect(page.locator("#outline-panel")).toBeHidden();
});

test("AGENTS.md and CLAUDE.md say when they disagree, and one click fixes the import", async ({ page }) => {
  await page.goto(`${base}/?doc=AGENTS.md`);
  await live(page);
  const banner = page.locator("#instructions-banner");
  await expect(banner).toContainText("does not import AGENTS.md");
  await expect(banner).toContainText("2 rules are only in AGENTS.md and 1 only in CLAUDE.md");
  await expect(banner.locator("li")).toHaveText(["Only in AGENTS.md: Run the tests before every commit", "Only in AGENTS.md: Never push to main directly", "Only in CLAUDE.md: Prefer small pull requests"]);
  await page.getByRole("button", { name: "Add @AGENTS.md to CLAUDE.md" }).click();
  await expect(page.locator("#docpath")).toHaveText("CLAUDE.md");
  await expect.poll(() => readFile(join(root, "CLAUDE.md"), "utf8"), { timeout: 10_000 }).toMatch(/^@AGENTS\.md\n/);
  await expect(banner).toBeHidden({ timeout: 10_000 });
  // Other documents never show it.
  await page.locator('#files button[data-path="guide.md"]').click();
  await live(page);
  await expect(banner).toBeHidden();
});

test("the whole vault downloads as one page that works offline, with links inside it", async ({ page }) => {
  await page.goto(`${base}/?doc=guide.md`);
  await live(page);
  await page.locator("#export-btn").click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: /Whole vault/ }).click();
  const file = await (await download).path();
  const html = await readFile(file!, "utf8");
  expect(html).toContain("4 documents, exported from Quire");
  expect(html).not.toMatch(/<script|src="http/);
  const offline = await page.context().newPage();
  await offline.setContent(html);
  await expect(offline.getByRole("navigation", { name: "Documents" }).getByRole("link")).toHaveCount(4);
  const section = offline.locator("section", { hasText: "Ask in the channel." });
  const id = await section.getAttribute("id");
  for (const name of ["docs/faq", "the FAQ"]) {
    await expect(offline.locator("section", { hasText: "Line 40 of the section." }).first().getByRole("link", { name, exact: true })).toHaveAttribute("href", `#${id}`);
  }
});
