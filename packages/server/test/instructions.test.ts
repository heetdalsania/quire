import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkInstructions } from "../src/instructions.js";
import { QuireServer } from "../src/index.js";

const agents = "# Rules\n\n- Run the tests before every commit\n- Never push to main directly\n";

describe("agent instruction files", () => {
  it("says when CLAUDE.md never brings in AGENTS.md, and which rules differ", () => {
    const findings = checkInstructions([
      { path: "AGENTS.md", text: agents },
      { path: "CLAUDE.md", text: "# Claude\n\n- Run the tests before every commit.\n- Prefer small pull requests\n" },
    ]);
    expect(findings.map((f) => f.problem)).toEqual(["not-imported", "differs"]);
    expect(findings[1]).toMatchObject({ examples: ["Only in AGENTS.md: Never push to main directly", "Only in CLAUDE.md: Prefer small pull requests"] });
    expect(findings[1]!.message).toBe("1 rule is only in AGENTS.md and 1 only in CLAUDE.md, so agents that read different files follow different rules.");
  });

  it("is content once CLAUDE.md imports AGENTS.md, unless it repeats it", () => {
    expect(checkInstructions([{ path: "AGENTS.md", text: agents }, { path: "CLAUDE.md", text: "@AGENTS.md\n\n- Use pnpm, not npm, here\n" }])).toEqual([]);
    const repeats = checkInstructions([{ path: "app/AGENTS.md", text: agents }, { path: "app/CLAUDE.md", text: "@./AGENTS.md\n- Never push to `main` directly\n" }]);
    expect(repeats).toEqual([expect.objectContaining({ path: "app/CLAUDE.md", problem: "repeats", examples: ["Never push to `main` directly"] })]);
  });

  it("finds imports of files that are not there, and leaves alone what it cannot see", () => {
    const findings = checkInstructions([
      { path: "docs/CLAUDE.md", text: "@../AGENTS.md\n@style.md\n@~/.claude/personal.md\n@../scripts/setup.sh\n```\n@not-an-import.md\n```\n" },
      { path: "AGENTS.md", text: "" },
    ]);
    expect(findings).toEqual([expect.objectContaining({ path: "docs/CLAUDE.md", problem: "missing-import", line: 2 })]);
  });

  it("ignores folders with only one of the two", () => {
    expect(checkInstructions([{ path: "CLAUDE.md", text: "- Something to do here\n" }, { path: "x/AGENTS.md", text: agents }])).toEqual([]);
  });
});

describe("through the host", () => {
  it("checks instruction files and exports only what a link may read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "quire-instr-"));
    await mkdir(join(dir, "team"));
    await writeFile(join(dir, "AGENTS.md"), agents);
    await writeFile(join(dir, "CLAUDE.md"), "- Prefer small pull requests\n");
    await writeFile(join(dir, "team/plan.md"), "# Plan\n");
    const server = await QuireServer.start({ root: dir, port: 0, git: false });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const { findings } = (await (await fetch(`${base}/api/instructions`)).json()) as { findings: Array<{ problem: string }> };
      expect(findings.map((f) => f.problem)).toEqual(["not-imported", "differs"]);
      const all = (await (await fetch(`${base}/api/export`)).json()) as { name: string; documents: Array<{ path: string; text: string }> };
      expect(all.documents.map((d) => d.path).sort()).toEqual(["AGENTS.md", "CLAUDE.md", "team/plan.md"]);
      const scoped = server.shares.create({ role: "view", path: "team/plan.md" });
      const one = (await (await fetch(`${base}/api/export?share=${scoped.token}`)).json()) as { documents: Array<{ path: string; text: string }> };
      expect(one.documents).toEqual([{ path: "team/plan.md", text: "# Plan\n" }]);
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
