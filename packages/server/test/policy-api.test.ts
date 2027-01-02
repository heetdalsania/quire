import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readPolicy, registerAuthor } from "@quire/bridge";
import { QuireServer } from "../src/index.js";

/** Where a person sets what agents may do. */

let dir: string;
let server: QuireServer;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-policy-"));
  await writeFile(join(dir, "plan.md"), "# Plan\n\n## This | that\n");
  server = await QuireServer.start({ root: dir, port: 0, git: false });
});
afterEach(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

const base = () => `http://127.0.0.1:${server.port}`;
const doc = () => server.vault.getDoc("plan.md").doc;
async function set(params: Record<string, string>) {
  const response = await fetch(`${base()}/api/policy?${new URLSearchParams({ doc: "plan.md", ...params })}`, { method: "POST" });
  return { status: response.status, body: await response.json() as { error?: string; policy?: object; usage?: object[] } };
}

it("sets the mode, both budgets and locks, one at a time or together", async () => {
  expect((await set({ inserts: "500", deletes: "0" })).body.policy).toMatchObject({ mode: "edit", maxInserts: 500, maxDeletes: 0 });
  expect((await set({ mode: "propose", lock: "This | that" })).body.policy).toMatchObject({ mode: "propose", maxInserts: 500, lockedSections: ["This | that"] });
  // The same heading, however it is written, is one lock.
  expect((await set({ lock: "**this | that**" })).body.policy).toMatchObject({ lockedSections: ["This | that"] });
  expect((await set({ lock: "Plan" })).body.policy).toMatchObject({ lockedSections: ["This | that", "Plan"] });
  expect((await set({ unlock: "THIS | THAT" })).body.policy).toMatchObject({ lockedSections: ["Plan"] });
  expect((await set({ locked: "A|B" })).body.policy).toMatchObject({ lockedSections: ["A", "B"] });
  expect((await set({ locked: "" })).body.policy).toMatchObject({ lockedSections: [] });
  expect(readPolicy(doc())).toMatchObject({ mode: "propose", maxInserts: 500, maxDeletes: 0 });
});

it("sets what agents may change and must keep, one at a time", async () => {
  expect((await set({ allow: "Plan" })).body.policy).toMatchObject({ onlySections: ["Plan"], keep: [], lockedSections: [] });
  expect((await set({ allow: "*plan*", keep: "links" })).body.policy).toMatchObject({ onlySections: ["Plan"], keep: ["links"] });
  expect((await set({ allow: "This | that", keep: "numbers" })).body.policy).toMatchObject({ onlySections: ["Plan", "This | that"], keep: ["numbers", "links"] });
  expect((await set({ disallow: "PLAN", unkeep: "links" })).body.policy).toMatchObject({ onlySections: ["This | that"], keep: ["numbers"] });
  expect((await set({ mode: "propose" })).body.policy).toMatchObject({ onlySections: ["This | that"], keep: ["numbers"] });
});

it.each([
  { allow: " " }, { allow: "x".repeat(501) }, { keep: "nonsense" }, { unkeep: "" }, { keep: "toString" },
  { mode: "nonsense" }, { mode: "" }, { mode: "toString" }, { inserts: "-1" }, { inserts: "1.5" }, { inserts: "" }, { inserts: "1000001" },
  { deletes: "many" }, { deletes: "1e3" }, { lock: " " }, { lock: "x".repeat(501) }, { comments: "x" }, { inserts: "5", mode: "nonsense" },
])("refuses %o and changes nothing", async (params) => {
  const before = readPolicy(doc());
  const { status, body } = await set(params as Record<string, string>);
  expect([status, typeof body.error]).toEqual([400, "string"]);
  expect(readPolicy(doc())).toEqual(before);
});

it("does not create a document, or answer for one that is not there", async () => {
  expect((await set({ doc: "missing.md", mode: "propose" })).status).toBe(404);
  expect(server.vault.list()).toEqual(["plan.md"]);
});

it("is for the owner, not for someone with a link", async () => {
  const share = server.shares.create({ role: "edit", path: "plan.md" });
  expect((await set({ inserts: "5", share: share.token })).status).toBe(403);
  expect((await set({ reset: "1", share: share.token })).status).toBe(403);
  expect(readPolicy(doc()).maxInserts).toBe(20_000);
});

it("says what each agent has used, and resets it when asked", async () => {
  registerAuthor(doc(), { id: "agent-claude", name: "Claude", color: "#fff", kind: "agent" });
  const ledger = (server as unknown as { budgets(path: string): { budgetFor(id: string | null): { admit(shape: object): object } } }).budgets("plan.md");
  ledger.budgetFor("agent-claude").admit({ inserted: 40, deleted: 2 });
  ledger.budgetFor("agent-unknown").admit({ inserted: 1, deleted: 0 });
  ledger.budgetFor(null).admit({ inserted: 3, deleted: 0 });
  const usage = async () => ((await (await fetch(`${base()}/api/provenance?doc=plan.md`)).json()) as { usage: object[] }).usage;
  expect(await usage()).toEqual([
    { name: "Claude", inserted: 40, deleted: 2 }, { name: "agent-unknown", inserted: 1, deleted: 0 }, { name: null, inserted: 3, deleted: 0 },
  ]);
  expect((await set({ inserts: "100" })).body.usage).toHaveLength(3);
  expect((await set({ reset: "1" })).body.usage).toEqual([]);
  expect(await usage()).toEqual([]);
});
