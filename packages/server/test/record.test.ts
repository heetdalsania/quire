import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acceptSuggestion, insertAttributed, registerAuthor, registerRun, SignoffStore, type Author } from "@quire/bridge";
import { agentTrace, checkRecord, QuireServer, type SignedRecord } from "../src/index.js";

/** A record someone else can check, and one that other tools can read. */

const exec = promisify(execFile);
const heet: Author = { id: "u_heet", name: "Heet", color: "#3b5bdb", kind: "human" };
const claude: Author = { id: "agent-claude", name: "Claude", color: "#ea9d34", kind: "agent" };
let dir: string;
let server: QuireServer;
const start = (options = {}) => QuireServer.start({ root: dir, port: 0, git: false, ...options });
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-record-"));
  await writeFile(join(dir, "plan.md"), "");
  server = await start();
  const { doc, text } = server.vault.getDoc("plan.md");
  registerAuthor(doc, heet);
  registerAuthor(doc, claude);
  registerRun(doc, { id: "r1", authorId: claude.id, model: "anthropic/claude-opus-5-6", prompt: "secret prompt", tool: "edit_document" });
  insertAttributed(text, 0, "# Plan\n\nWritten by a person.\n\n", heet);
  insertAttributed(text, text.length, "Written by an agent.\nTwo lines of it.\n\n", claude, { run: "r1" });
  insertAttributed(text, text.length, "Begun by a person, ", heet);
  insertAttributed(text, text.length, "ended by an agent.\n", claude, { run: "r1" });
});
afterEach(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});
const get = async (path: string) => fetch(`http://127.0.0.1:${server.port}${path}`);
const record = async () => (await (await get("/api/record?doc=plan.md")).json()) as SignedRecord;
const content = () => server.vault.getDoc("plan.md").getContent();

describe("a signed record", () => {
  it("can be checked against the document, by anyone, without Quire's host", async () => {
    const { doc, text } = server.vault.getDoc("plan.md");
    new SignoffStore(doc).approve(text, heet, "Checked the dates");
    const signed = await record();
    expect(signed.record).toMatchObject({
      format: "quire-record/1", document: { path: "plan.md", characters: content().length },
      signoffs: [{ name: "Heet", covers: "this text", note: "Checked the dates" }], names: expect.stringContaining("not verified"),
    });
    expect(JSON.stringify(signed)).not.toContain("secret prompt");
    expect(checkRecord(signed, content())).toMatchObject({ signature: "valid", document: "same" });
    expect(checkRecord(signed, `${content()}x`)).toMatchObject({ signature: "valid", document: "different" });
    expect(checkRecord(signed)).toMatchObject({ signature: "valid", document: "not given" });
  });

  it("shows any change to it", async () => {
    const signed = await record();
    const changed = structuredClone(signed);
    (changed.record.authorship as { agentShare: number }).agentShare = 0;
    expect(checkRecord(changed, content()).signature).toBe("invalid");
    expect(checkRecord({ ...signed, signature: { ...signed.signature, value: "AAAA" } }).signature).toBe("invalid");
    // Written out in another order or layout, it says the same thing.
    const reordered = JSON.parse(JSON.stringify({ signature: signed.signature, record: Object.fromEntries(Object.entries(signed.record).reverse()) }, null, 7)) as SignedRecord;
    expect(checkRecord(reordered, content()).signature).toBe("valid");
    for (const junk of [null, {}, { record: {}, signature: {} }, { record: signed.record, signature: { algorithm: "none", publicKey: "", value: "" } }]) {
      expect(checkRecord(junk as never).signature).toBe("invalid");
    }
  });

  it("says when an approval was for earlier text", async () => {
    const { doc, text } = server.vault.getDoc("plan.md");
    new SignoffStore(doc).approve(text, heet);
    text.insert(text.length, "More.\n");
    expect((await record()).record.signoffs).toMatchObject([{ covers: "earlier text" }]);
  });

  it("is signed with one private key that stays on the host", async () => {
    const first = await record();
    await server.close();
    const file = join(dir, ".quire", "keys", "signing-key.pem");
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(first)).not.toContain((await readFile(file, "utf8")).split("\n")[1]);
    // Some teams commit .quire/state. The key must not go with it.
    await exec("git", ["init", "-q"], { cwd: dir });
    await exec("git", ["add", "-A"], { cwd: dir });
    expect((await exec("git", ["ls-files"], { cwd: dir })).stdout).not.toContain("signing-key");
    server = await start();
    expect((await record()).signature.publicKey).toBe(first.signature.publicKey);
    await server.close();
    // A damaged key is reported, not quietly replaced with a new identity.
    await writeFile(file, "not a key");
    server = await start();
    expect((await get("/api/record?doc=plan.md")).status).toBe(500);
    expect(await readFile(file, "utf8")).toBe("not a key");
  });

  it("is not offered when nothing is kept, or outside what a link covers", async () => {
    await writeFile(join(dir, "other.md"), "x");
    const share = server.shares.create({ role: "view", path: "other.md" });
    expect((await get(`/api/record?doc=plan.md&share=${share.token}`)).status).toBe(403);
    expect((await get(`/api/trace?doc=plan.md&share=${share.token}`)).status).toBe(403);
    expect((await get("/api/record?doc=missing.md")).status).toBe(404);
    await server.close();
    server = await start({ persist: false });
    expect((await get("/api/record?doc=plan.md")).status).toBe(409);
  });
});

describe("an Agent Trace record", () => {
  it("says line by line whether a person or an agent wrote it", async () => {
    const trace = agentTrace(server.vault.getDoc("plan.md"), "1.2.3");
    expect(trace).toMatchObject({ version: expect.stringMatching(/^0\.1/), tool: { name: "quire", version: "1.2.3" }, files: [{ path: "plan.md" }] });
    expect(trace.id).toMatch(/^[0-9a-f-]{36}$/);
    const said = trace.files[0]!.conversations.map((c) => [c.contributor.type, c.contributor.model_id, c.ranges.map((r) => [r.start_line, r.end_line])]);
    expect(said).toEqual([
      ["human", undefined, [[1, 3]]],
      ["ai", "anthropic/claude-opus-5-6", [[5, 6]]],
      ["mixed", "anthropic/claude-opus-5-6", [[8, 8]]],
    ]);
    expect(JSON.stringify(trace)).not.toMatch(/secret prompt|Heet/);
  });

  it("leaves out suggestions until they are accepted, and owns up to what it cannot know", async () => {
    await writeFile(join(dir, "old.md"), "From before Quire.\n");
    await expect.poll(() => server.vault.list()).toContain("old.md");
    const { doc, text } = server.vault.getDoc("old.md");
    registerAuthor(doc, claude);
    insertAttributed(text, text.length, "Proposed.\n", claude, { suggestion: "s1" });
    const lines = () => agentTrace(server.vault.getDoc("old.md"), "1").files[0]!.conversations.map((c) => [c.contributor.type, c.ranges[0]!.start_line]);
    expect(lines()).toEqual([["unknown", 1]]);
    acceptSuggestion(text, "s1");
    expect(lines()).toEqual([["unknown", 1], ["ai", 2]]);
  });

  it("names a commit only when the document is exactly what was committed", async () => {
    await server.vault.flush();
    const git = (...args: string[]) => exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false", ...args], { cwd: dir });
    const trace = async () => (await (await get("/api/trace?doc=plan.md")).json()) as { vcs?: { revision: string } };
    expect((await trace()).vcs).toBeUndefined();
    await git("init", "-q");
    await git("add", "plan.md");
    await git("commit", "-qm", "x");
    const { stdout } = await git("rev-parse", "HEAD");
    expect((await trace()).vcs).toEqual({ type: "git", revision: stdout.trim() });
    // Settings in a folder someone else made must not run anything.
    const ran = join(dir, "ran.txt");
    await writeFile(join(dir, ".gitattributes"), "*.md diff=x\n");
    await git("config", "diff.x.textconv", `echo > '${ran}'; cat`);
    expect((await trace()).vcs).toEqual({ type: "git", revision: stdout.trim() });
    await expect(stat(ran)).rejects.toThrow();
    server.vault.getDoc("plan.md").text.insert(0, "New ");
    expect((await trace()).vcs).toBeUndefined();
  });
});
