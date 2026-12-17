import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createQuireMcpServer } from "@quire/mcp";
import { QuireServer } from "../src/index.js";
import { changeTask, ownedBy, parseTasks } from "../src/tasks.js";

const one = (line: string) => parseTasks("a.md", line)[0]!;

describe("reading a task", () => {
  it("finds the date, the reviewer and whether it waits for review", () => {
    expect(one("- [ ] Draft the API @Arun due:2026-12-20 review:@Heet #needs-review")).toMatchObject({
      text: "Draft the API @Arun", owners: ["Arun"], due: "2026-12-20", reviewers: ["Heet"], state: "review", done: false,
    });
    expect(one("- [ ] Obsidian style \u{1F4C5} 2026-12-20")).toMatchObject({ text: "Obsidian style", due: "2026-12-20" });
    expect(one("- [x] Old #needs-review").state).toBe("done");
  });
  it("leaves things that only look like markers in the text", () => {
    expect(one("- [ ] Pay what is overdue:2026-12-20")).toMatchObject({ due: null, text: "Pay what is overdue:2026-12-20" });
    expect(one("- [ ] Soon due:2026-02-30").due).toBeNull();
    expect(one("- [ ] peer-review:@Heet").reviewers).toEqual([]);
    expect(one("- [ ] about #needs-reviewers").state).toBe("open");
  });
  it("puts a waiting review in front of the reviewer, and not before", () => {
    expect(ownedBy(one("- [ ] A @Arun review:@Heet"), "Heet")).toBe(false);
    expect(ownedBy(one("- [ ] A @Arun review:@Heet #needs-review"), "heet dalsania")).toBe(true);
  });
});

describe("changing a task line", () => {
  it("touches only what was asked and can be undone exactly", () => {
    const line = "  1. [ ] Ship **it** @Arun  ";
    const review = changeTask(line, { state: "review" });
    expect(review).toBe("  1. [ ] Ship **it** @Arun #needs-review  ");
    expect(changeTask(review, { state: "open" })).toBe(line);
    expect(changeTask(review, { state: "done" })).toBe("  1. [x] Ship **it** @Arun  ");
    const dated = changeTask(line, { due: "2026-12-20" });
    expect(dated).toBe("  1. [ ] Ship **it** @Arun due:2026-12-20  ");
    expect(changeTask(dated, { due: "2027-01-02" })).toContain("due:2027-01-02");
    expect(changeTask(dated, { due: null })).toBe(line);
    expect(changeTask("- [X] Done", { state: "done" })).toBe("- [X] Done");
  });
});

describe("tasks through the host", () => {
  let dir: string;
  let server: QuireServer;
  let base: string;
  const start = async (extra: object = {}) => {
    server = await QuireServer.start({ root: dir, port: 0, git: false, ...extra });
    base = `http://127.0.0.1:${server.port}`;
  };
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "quire-task-"));
    await writeFile(join(dir, "plan.md"), "- [ ] No date\n- [ ] Later due:2027-01-01\n- [ ] Check me @Claude review:@Heet due:2020-01-01\n");
    await start();
  });
  afterEach(async () => { await server.close(); await rm(dir, { recursive: true, force: true }); });
  const tasks = async (query = "") => ((await (await fetch(`${base}/api/tasks${query}`)).json()) as { tasks: Array<{ line: number; source: string; text: string }> }).tasks
    .map(({ line, source, text }) => ({ line, source, text }));
  const post = (body: object, name = "Arun") => fetch(`${base}/api/tasks`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "plan.md", actor: { id: "u_abcd", name }, ...body }),
  });
  const file = () => readFile(join(dir, "plan.md"), "utf8");

  it("lists the soonest first and sends finished work to its reviewer", async () => {
    expect((await tasks()).map((t) => t.text)).toEqual(["Check me @Claude", "Later", "No date"]);
    const [task] = await tasks();
    expect(await (await post({ ...task, done: true })).json()).toEqual({ ok: true, state: "review" });
    expect(await file()).toContain("- [ ] Check me @Claude review:@Heet due:2020-01-01 #needs-review\n");
    const [waiting] = await tasks("?state=review&owner=Heet");
    expect(await (await post({ ...waiting, state: "done" }, "Heet D")).json()).toEqual({ ok: true, state: "done" });
    expect(await file()).toContain("- [x] Check me @Claude review:@Heet due:2020-01-01\n");
    expect(server.activity.list()[0]).toMatchObject({ actor: "Heet D", detail: "Reviewed and completed: Check me @Claude" });
  });

  it("sets and refuses dates", async () => {
    const task = (await tasks()).at(-1)!;
    expect((await post({ ...task, due: "2026-02-30" })).status).toBe(400);
    expect((await post({ ...task, due: "2026-02-28\n# Injected" })).status).toBe(400);
    expect((await post({ ...task })).status).toBe(400);
    expect((await post({ ...task, due: "2026-02-28" })).status).toBe(200);
    expect(await file()).toContain("- [ ] No date due:2026-02-28\n");
  });

  it("saves changes when the host keeps no collaboration state", async () => {
    await server.close();
    await start({ persist: false });
    const res = await post({ ...(await tasks()).at(-1)!, done: true });
    expect([res.status, await file()]).toEqual([200, expect.stringContaining("- [x] No date\n")]);
  });

  it("holds an agent to the same review", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await (await createQuireMcpServer({ serverUrl: base, agentName: "Claude", agentColor: "#ea9d34" })).connect(a);
    const agent = new Client({ name: "t", version: "1" });
    await agent.connect(b);
    const call = async (name: string, args: object) => ((await agent.callTool({ name, arguments: args as never })).content as Array<{ text: string }>)[0]!.text;
    const listed = await call("list_tasks", { owner: "Claude" });
    expect(listed).toContain("(overdue)");
    const task = "- [ ] Check me @Claude review:@Heet due:2020-01-01";
    expect(await call("set_task", { path: "plan.md", line: 3, task, done: true })).toContain("@Heet must check it");
    expect(await file()).toContain(`${task} #needs-review\n`);
    expect(await call("set_task", { path: "plan.md", line: 1, task: "- [ ] No date", due: "nope" })).toContain("must be a date");
    await agent.close();
  });
});
