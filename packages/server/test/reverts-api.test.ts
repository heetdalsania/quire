import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DocStore, insertAttributed, registerAuthor } from "@quire/bridge";
import { QuireServer } from "../src/index.js";

const agent = { id: "agent-1", name: "Claude", color: "#448899", kind: "agent" as const };
let dir: string;
let server: QuireServer;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-reverts-"));
  await writeFile(join(dir, "doc.md"), "Base\n");
  await writeFile(join(dir, "progress.md"), "# Progress\n\n## Iteration log\nold entry\n");
  server = await QuireServer.start({ root: dir, port: 0, git: false, appendOnlyLogs: ["progress.md"], agentActivityLog: "progress.md" });
  const handle = server.vault.getDoc("doc.md");
  registerAuthor(handle.doc, agent);
  insertAttributed(handle.text, handle.text.length, "Agent line\n", agent);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  await rm(dir, { recursive: true, force: true });
});

async function request(action: "revert" | "restore", actor: string, field: Record<string, string>, token?: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${server.port}/api/reverts${token ? `?share=${token}` : ""}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, actor, doc: "doc.md", ...field }),
  });
}

describe("reversible applied agent edits", () => {
  it("requires edit permission and records self-reported actor in the append-only log", async () => {
    const view = server.shares.create({ role: "view", path: "doc.md" });
    expect((await request("revert", "Heet", { agentId: agent.id }, view.token)).status).toBe(403);
    const edit = server.shares.create({ role: "edit", path: "doc.md" });
    const response = await request("revert", "Heet", { agentId: agent.id }, edit.token);
    expect(response.status).toBe(200);
    const { record } = await response.json() as { record: { id: string; revertedBy: string } };
    expect(record.revertedBy).toBe("Heet");
    expect(server.vault.getDoc("doc.md").getContent()).toBe("Base\n");
    expect(await readFile(join(dir, "doc.md"), "utf8")).toBe("Base\n");
    expect(server.vault.getDoc("progress.md").getContent()).toContain("Heet | REVERT");
    expect(await readFile(join(dir, "progress.md"), "utf8")).toContain("Heet | REVERT");
    expect(server.vault.getDoc("progress.md").getContent()).toContain("old entry\n");
    expect(await new DocStore({ root: dir }).load("doc.md")).not.toBeNull();
    const restore = await request("restore", "Arun", { id: record.id }, edit.token);
    expect(restore.status).toBe(200);
    expect(server.vault.getDoc("doc.md").getContent()).toContain("Agent line");
    expect(await readFile(join(dir, "doc.md"), "utf8")).toContain("Agent line");
    expect(server.vault.getDoc("progress.md").getContent()).toContain("Arun | RESTORE");
    expect((await request("restore", "Arun", { id: record.id }, edit.token)).status).toBe(400);
  });

  it("keeps restoration history after a server restart", async () => {
    const response = await request("revert", "Heet", { agentId: agent.id });
    expect(response.status).toBe(200);
    const { record } = await response.json() as { record: { id: string } };
    await server.close();
    server = await QuireServer.start({ root: dir, port: 0, git: false, appendOnlyLogs: ["progress.md"], agentActivityLog: "progress.md" });
    const history = await fetch(`http://127.0.0.1:${server.port}/api/reverts?doc=doc.md`);
    expect((await history.json() as { reverts: Array<{ id: string }> }).reverts[0]?.id).toBe(record.id);
    expect((await request("restore", "Heet", { id: record.id })).status).toBe(200);
    expect(server.vault.getDoc("doc.md").getContent()).toContain("Agent line");
  });

  /** What a person's page asks for, with an id that lets the host recognise it if asked again. */
  const history = async () => ((await (await fetch(`http://127.0.0.1:${server.port}/api/reverts?doc=doc.md`)).json()) as { reverts: Array<{ id: string; restoredBy: string | null }> }).reverts;
  const logged = () => server.vault.getDoc("progress.md").getContent().match(/Heet \| (REVERT|RESTORE)/g);
  const events = () => server.activity.list().filter((e) => e.kind === "revert" || e.kind === "restore").length;
  const text = () => server.vault.getDoc("doc.md").getContent();
  const saved = async () => {
    const doc = new Y.Doc();
    Y.applyUpdateV2(doc, (await new DocStore({ root: dir }).load("doc.md"))!);
    return doc;
  };
  /** The disk refuses once: while saving collaboration state, or while writing the file. */
  const failOnce = {
    "the collaboration state": () => vi.spyOn(DocStore.prototype, "save").mockRejectedValueOnce(new Error("disk unavailable")),
    "the document": () => vi.spyOn(server.vault, "persistDocumentNow").mockRejectedValueOnce(new Error("disk unavailable")),
  };

  it.each(Object.keys(failOnce) as Array<keyof typeof failOnce>)("says a revert and a restore applied when saving %s fails, and finishes the job when asked again", async (what) => {
    failOnce[what]();
    const revert = { agentId: agent.id, request: "request-revert-1" };
    const response = await request("revert", "Heet", revert);
    expect(response.status).toBe(500);
    const failed = await response.json() as { record: { id: string } };
    expect(failed).toEqual({ applied: true, saved: false, record: expect.objectContaining({ agentId: agent.id, chars: 11 }), error: expect.stringContaining("could not be saved") });
    expect(text()).toBe("Base\n");

    // The agent carries on. Asking again must not take that too.
    const handle = server.vault.getDoc("doc.md");
    insertAttributed(handle.text, handle.text.length, "Newer line\n", agent);
    const again = await request("revert", "Heet", revert);
    expect([again.status, await again.json()]).toEqual([200, { applied: true, saved: true, record: failed.record }]);
    expect(text()).toBe("Base\nNewer line\n");
    expect(await readFile(join(dir, "doc.md"), "utf8")).toBe("Base\nNewer line\n");
    expect((await saved()).getMap("agentReverts").has(failed.record.id)).toBe(true);
    expect([await history(), logged(), events()]).toEqual([[expect.objectContaining({ id: failed.record.id })], ["Heet | REVERT"], 1]);

    failOnce[what]();
    const restore = { id: failed.record.id, request: "request-restore-1" };
    expect(await (await request("restore", "Heet", restore)).json()).toMatchObject({ applied: true, saved: false, record: { id: failed.record.id, restoredBy: "Heet" } });
    expect((await request("restore", "Heet", restore)).status).toBe(200);
    expect(text().match(/Agent line/g)).toHaveLength(1);
    expect((await readFile(join(dir, "doc.md"), "utf8")).match(/Agent line/g)).toHaveLength(1);
    expect([logged(), events()]).toEqual([["Heet | REVERT", "Heet | RESTORE"], 2]);
    // Anyone else asking to restore it is still told it is done.
    expect((await request("restore", "Arun", { id: failed.record.id, request: "request-restore-2" })).status).toBe(400);
  });

  it("still saves a revert when Quire stops, if nobody asked again", async () => {
    vi.spyOn(DocStore.prototype, "save").mockRejectedValueOnce(new Error("disk unavailable"));
    const { record } = await (await request("revert", "Heet", { agentId: agent.id, request: "request-stopped" })).json() as { record: { id: string } };
    await server.close();
    expect((await saved()).getMap("agentReverts").has(record.id)).toBe(true);
    expect(await readFile(join(dir, "doc.md"), "utf8")).toBe("Base\n");
  });

  it("can be asked twice at once without doing it twice", async () => {
    const both = await Promise.all([1, 2].map(() => request("revert", "Heet", { agentId: agent.id, request: "request-double" })));
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect([(await history()).length, logged()]).toEqual([1, ["Heet | REVERT"]]);
  });

  it("changes nothing for a request it cannot accept", async () => {
    for (const bad of ["short", "x".repeat(65), "has space in it"]) {
      expect((await request("revert", "Heet", { agentId: agent.id, request: bad })).status).toBe(400);
    }
    expect((await request("revert", "Heet", { agentId: "nobody", request: "request-nobody" })).status).toBe(400);
    expect(text()).toBe("Base\nAgent line\n");
  });
});
