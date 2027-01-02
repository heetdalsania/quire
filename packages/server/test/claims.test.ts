import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SectionClaims, QuireServer } from "../src/index.js";

/** An agent can say which section it is working on, and others keep out of it for a while. */

const DOC = "# Plan\n\nIntro.\n\n## Rules\n\nKeep.\n\n### Detail\n\nMore.\n\n## Notes\n\nOpen.\n";
let dir: string;
let server: QuireServer;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-claims-"));
  await writeFile(join(dir, "plan.md"), DOC);
  await writeFile(join(dir, "other.md"), DOC);
  server = await QuireServer.start({ root: dir, port: 0, git: false });
});
afterEach(async () => {
  vi.useRealTimers();
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

const ask = async (body: object, share?: string) => {
  const response = await fetch(`http://127.0.0.1:${server.port}/api/claims${share ? `?share=${share}` : ""}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: "plan.md", action: "claim", ...body }),
  });
  return { status: response.status, ...(await response.json() as { error?: string; claims?: Array<{ heading: string; name: string; note: string | null }> }) };
};
const claude = { agentId: "agent-claude", name: "Claude" };
const codex = { agentId: "agent-codex", name: "Codex" };

it("gives a section to the first agent to ask, with everything under it", async () => {
  expect(await ask({ ...claude, heading: "rules", note: "Rewriting" })).toMatchObject({ status: 200, claims: [{ heading: "Rules", name: "Claude", note: "Rewriting" }] });
  for (const heading of ["Rules", "Detail", "Plan"]) {
    expect(await ask({ ...codex, heading })).toMatchObject({ status: 409, error: expect.stringContaining('Claude is working on "Rules" for up to 15 more minutes') });
  }
  expect((await ask({ ...codex, heading: "Notes" })).status).toBe(200);
  // Asking again renews it rather than holding it twice.
  expect((await ask({ ...claude, heading: "Rules", minutes: 30 })).claims).toHaveLength(2);
});

it("is released by the agent that holds it, or by the person running Quire", async () => {
  await ask({ ...claude, heading: "Rules" });
  expect(await ask({ ...codex, heading: "Rules", action: "release" })).toMatchObject({ status: 409, error: expect.stringContaining("Claude holds it") });
  expect(await ask({ ...claude, heading: "Rules", action: "release" })).toMatchObject({ status: 200, claims: [] });
  await ask({ ...claude, heading: "Rules" });
  expect(await ask({ heading: "Rules", action: "release" })).toMatchObject({ status: 200, claims: [] });
});

it("needs edit access to the document, a real heading and a name", async () => {
  const view = server.shares.create({ role: "view", path: null });
  const one = server.shares.create({ role: "edit", path: "other.md" });
  const edit = server.shares.create({ role: "edit", path: "plan.md" });
  expect((await ask({ ...claude, heading: "Rules" }, view.token)).status).toBe(403);
  expect((await ask({ ...claude, heading: "Rules" }, one.token)).status).toBe(403);
  expect((await ask({ ...claude, heading: "Rules" }, edit.token)).status).toBe(200);
  // A guest cannot act for the owner by leaving the name out.
  expect((await ask({ heading: "Rules", action: "release" }, edit.token)).status).toBe(400);
  for (const bad of [{ heading: "Missing" }, { heading: 3 }, { minutes: 0 }, { minutes: 1.5 }, { minutes: 121 }, { name: "" }, { agentId: "" }, { action: "steal" }, { note: "x".repeat(201) }]) {
    expect((await ask({ ...codex, heading: "Notes", ...bad })).status, JSON.stringify(bad)).toBe(400);
  }
  expect((await ask({ ...codex, heading: "Notes", path: "missing.md" })).status).toBe(404);
});

it("ends by itself", () => {
  vi.useFakeTimers();
  const claims = new SectionClaims();
  claims.claim(DOC, { ...claude, heading: "Rules", note: null, minutes: 15 });
  vi.advanceTimersByTime(14 * 60_000);
  expect(claims.heldByOthers("agent-codex")).toHaveLength(1);
  expect(claims.heldByOthers("agent-claude")).toHaveLength(0);
  expect(claims.heldByOthers(null)).toHaveLength(1);
  vi.advanceTimersByTime(61_000);
  expect(claims.heldByOthers("agent-codex")).toHaveLength(0);
});

it("does not let one agent hold a whole document piece by piece", () => {
  const claims = new SectionClaims();
  const markdown = Array.from({ length: 30 }, (_, i) => `# S${i}\n`).join("");
  for (let i = 0; i < 5; i++) claims.claim(markdown, { ...claude, heading: `S${i}`, note: null, minutes: 15 });
  expect(() => claims.claim(markdown, { ...claude, heading: "S5", note: null, minutes: 15 })).toThrow("Release one first");
});
