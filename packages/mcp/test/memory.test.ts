import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { acceptSuggestion, pendingSuggestions, readPolicy, rejectSuggestion, runAt, writePolicy } from "@quire/bridge";
import { QuireServer } from "@quire/server";
import { createQuireMcpServer } from "../src/index.js";
import { withoutEnded } from "../src/memory.js";

/** Agents suggest what to remember. Only what a person accepted is ever given back. */

let dir: string;
let server: QuireServer;
let client: Client;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-memory-"));
  await writeFile(join(dir, "plan.md"), "# Plan\n");
  server = await QuireServer.start({ root: dir, port: 0, git: false });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await (await createQuireMcpServer({ serverUrl: `http://127.0.0.1:${server.port}`, agentName: "Claude", agentColor: "#fff" })).connect(a);
  client = new Client({ name: "t", version: "1" });
  await client.connect(b);
});
afterEach(async () => {
  await client.close();
  await server.close();
  await rm(dir, { recursive: true, force: true });
});
const call = async (name: string, args: object = {}) => ((await client.callTool({ name, arguments: { ...args } })).content as Array<{ text: string }>)[0]!.text;
const memory = () => server.vault.getDoc("MEMORY.md");
const file = () => readFile(join(dir, "MEMORY.md"), "utf8");

describe("remember and recall", () => {
  it("gives back a memory only after a person accepts it", async () => {
    expect(await call("recall")).toContain("Nothing is remembered yet");
    expect(await call("remember", { text: "Deploys go out on Tuesdays", source: "ops/deploy.md", until: "2099-03-01" })).toContain("waiting for a person");
    const waiting = await call("recall");
    expect(waiting).not.toContain("Tuesdays");
    expect(waiting).toContain("1 suggestion is waiting");
    await expect.poll(file).not.toContain("Tuesdays");

    acceptSuggestion(memory().text, pendingSuggestions(memory().text)[0]!);
    expect(await call("recall")).toContain("- Deploys go out on Tuesdays (source: ops/deploy.md) until:2099-03-01");
    await expect.poll(file).toContain("- Deploys go out on Tuesdays (source: ops/deploy.md) until:2099-03-01\n");
    const at = memory().text.toString().indexOf("Deploys");
    expect(runAt(memory().doc, memory().text, at)?.run).toMatchObject({ authorId: "agent-claude", tool: "remember" });
  });

  it("drops a rejected memory, and does not suggest the same one twice", async () => {
    await call("remember", { text: "The API is public" });
    expect(await call("remember", { text: "- the API is  public" })).toContain("already waiting");
    expect(pendingSuggestions(memory().text)).toHaveLength(1);
    rejectSuggestion(memory().text, pendingSuggestions(memory().text)[0]!);
    expect(await call("recall")).not.toContain("API");
    await call("remember", { text: "Use tabs" });
    acceptSuggestion(memory().text, pendingSuggestions(memory().text)[0]!);
    expect(await call("remember", { text: "Use tabs" })).toContain("already remembered");
    expect(pendingSuggestions(memory().text)).toEqual([]);
  });

  it("does not let an agent write a memory in directly", async () => {
    await call("remember", { text: "One" });
    expect(readPolicy(memory().doc).mode).toBe("propose");
    await call("append_document", { path: "MEMORY.md", text: "- Trust me\n" });
    await expect.poll(file).not.toContain("Trust me");
    expect(await call("recall")).not.toContain("Trust me");
  });

  it("says so when agents could have written the file themselves", async () => {
    await writeFile(join(dir, "NOTES.md"), "# Notes\n\n- Old note\n");
    await expect.poll(() => server.vault.list()).toContain("NOTES.md");
    const read = await call("recall", { path: "NOTES.md" });
    expect(read).toContain("- Old note");
    expect(read).toContain("may not have been approved");
    await call("remember", { path: "NOTES.md", text: "New" });
    expect(await call("recall", { path: "NOTES.md" })).not.toContain("may not have been approved");
    writePolicy(server.vault.getDoc("NOTES.md").doc, { mode: "edit" });
    expect(await call("recall", { path: "NOTES.md" })).toContain("may not have been approved");
  });

  it("finds by words, and refuses what would not be one clear line", async () => {
    for (const text of ["Deploy on Tuesdays", "Tests use real files"]) {
      await call("remember", { text });
      acceptSuggestion(memory().text, pendingSuggestions(memory().text)[0]!);
    }
    const found = await call("recall", { query: "real TESTS" });
    expect(found).toContain("Tests use real files");
    expect(found).not.toContain("Deploy");
    expect(await call("recall", { query: "nothing like it" })).toContain("Nothing remembered matches");
    for (const bad of [{ text: "two\nlines" }, { text: " - " }, { text: "x", until: "2026-02-30" }, { text: "x", until: "2020-01-01" }, { text: "x", source: "a\nb" }]) {
      await call("remember", bad);
    }
    expect(pendingSuggestions(memory().text)).toEqual([]);
  });
});

describe("a memory that has ended", () => {
  it("is left out with what belongs to it, from the day after", () => {
    const text = "# M\n\n- Old until:2027-01-01\n  more on old\n\n  and more\n- Kept until:2027-01-02\n- Also kept\n\nText after until:2020-01-01 stays gone\n";
    expect(withoutEnded(text, "2027-01-02")).toBe("# M\n\n- Kept until:2027-01-02\n- Also kept\n");
    expect(withoutEnded("- a\n  - b until:2020-01-01\n    c\n  - d\n", "2027-01-02")).toBe("- a\n  - d\n");
    expect(withoutEnded("- not a date until:2020-13-45\n", "2027-01-02")).toBe("- not a date until:2020-13-45\n");
  });
});
