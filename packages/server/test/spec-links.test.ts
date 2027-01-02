import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkSpecLinks, findSpecLinks, readResults } from "../src/index.js";

/** A specification can say which test proves each claim, and be told when that stops being true. */

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "quire-specs-")); });
afterEach(() => rm(dir, { recursive: true, force: true }));
const put = async (path: string, text: string) => { await mkdir(dirname(join(dir, path)), { recursive: true }); await writeFile(join(dir, path), text); };
const check = async (results?: string) => (await checkSpecLinks(dir, results)).map((l) => `${l.doc}:${l.line} ${l.name} ${l.problem ?? "ok"}`);

it("finds the two ways of naming a test, and nothing in a code block", () => {
  expect(findSpecLinks([
    'Ships on time. `test/ship.test.ts`: "ships on \\"time\\"" and `a/b.test.js`: “curly”',
    "| Rule | `tests/test_ship.py::TestShip::test_late` |",
    '```', '`test/no.test.ts`: "in a block"', '```',
    '`src/file.ts` is "not a link". `npm test`: "nor this"',
  ].join("\n"))).toEqual([
    { line: 1, path: "test/ship.test.ts", name: 'ships on "time"' }, { line: 1, path: "a/b.test.js", name: "curly" },
    { line: 2, path: "tests/test_ship.py", name: "test_late" },
  ]);
});

it("says which named tests are not there", async () => {
  await put("spec.md", '# Spec\n\n- A: `test/a.test.ts`: "does A"\n- B: `test/a.test.ts`: "does B"\n- C: `test/gone.test.ts`: "does C"\n- D: `tests/t.py::test_d`\n- E: `tests/t.py::test_`\n');
  await put("test/a.test.ts", "it('does A', () => {});\n// it does B, says a comment\n");
  await put("tests/t.py", "def test_d():\n    pass\n");
  expect(await check()).toEqual([
    "spec.md:3 does A ok", "spec.md:4 does B no test of that name", "spec.md:5 does C no such file", "spec.md:6 test_d ok", "spec.md:7 test_ no test of that name",
  ]);
});

it("looks beside the document as well, and never outside the folder", async () => {
  await put("docs/spec.md", '`./a.test.ts`: "near"\n`../../../etc/hosts.ts`: "far"\n`/etc/hosts.ts`: "far"\n`link.test.ts`: "secret"\n');
  await put("docs/a.test.ts", 'test("near", f)');
  const outside = await mkdtemp(join(tmpdir(), "quire-outside-"));
  await writeFile(join(outside, "x.ts"), 'it("secret")');
  await symlink(join(outside, "x.ts"), join(dir, "docs/link.test.ts"));
  await put("node_modules/p/README.md", '`x.test.ts`: "not ours"');
  expect(await check()).toEqual(["docs/spec.md:1 near ok", "docs/spec.md:2 far no such file", "docs/spec.md:3 far no such file", "docs/spec.md:4 secret no such file"]);
  await rm(outside, { recursive: true, force: true });
});

describe("with the results of a run", () => {
  const xml = `<testsuites><testsuite name="test/a.test.ts">
    <testcase classname="test/a.test.ts" name="group &gt; does A" time="0.1"/>
    <testcase classname="test/a.test.ts" name="does &quot;B&quot;"><failure message="x &gt; y"/></testcase>
    <testcase classname="test/a.test.ts" name="does C"><skipped/></testcase>
    <testcase classname="other.test.ts" name="does D"></testcase>
  </testsuite></testsuites>`;

  it("says which named tests failed, were skipped or did not run", async () => {
    await put("spec.md", ["does A", 'does \\"B\\"', "does C", "does D"].map((n) => `\`test/a.test.ts\`: "${n}"`).join("\n"));
    await put("test/a.test.ts", `it("does A"); it('does "B"'); it("does C"); it("does D");`);
    expect(await check(xml)).toEqual(["spec.md:1 does A ok", 'spec.md:2 does "B" failed', "spec.md:3 does C skipped", "spec.md:4 does D did not run"]);
  });

  it("reads what common test runners write, and refuses what is not results", () => {
    expect(readResults(xml)).toHaveLength(4);
    expect(readResults('<testsuite><testcase classname="tests.test_ship.TestShip" name="test_late[1]" file="tests/test_ship.py"><error/></testcase></testsuite>'))
      .toEqual([{ where: "tests.test_ship.TestShip tests/test_ship.py", name: "test_late[1]", outcome: "failed" }]);
    expect(() => readResults("<html></html>")).toThrow("no test results");
  });
});

it("holds this repository to its own documents, from the command line", async () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const quire = (...args: string[]) => promisify(execFile)(process.execPath, [join(root, "packages/cli/bin/quire.js"), ...args], { cwd: root }).then(({ stdout }) => ({ code: 0, stdout }), (e: { code: number; stdout: string }) => e);
  expect(await quire("--check-tests", "docs")).toMatchObject({ code: 1 });
  const ours = await quire("--check-tests", ".");
  expect(ours.stdout).toMatch(/\d{2,} named tests, all of them there/);
  expect(ours.code).toBe(0);
  await put("spec.md", '`a.test.ts`: "gone"');
  expect(await quire("--check-tests", dir)).toMatchObject({ code: 1, stdout: expect.stringContaining('spec.md:1  a.test.ts: "gone"  no such file') });
  expect(await quire("--check-tests", dir, "--results")).toMatchObject({ code: 2 });
});
