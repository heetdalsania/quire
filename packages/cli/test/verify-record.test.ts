import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { QuireServer } from "@quire/server";
// @ts-expect-error plain JavaScript, like the rest of the command
import { verifyRecord } from "../bin/verify-record.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "quire-verify-")); });
afterEach(() => rm(dir, { recursive: true, force: true }));

function run(...args: Array<string | null | undefined>): { code: number; said: string } {
  const lines: string[] = [];
  const code = verifyRecord(args[0], args[1], args[2] === undefined && args.length < 3 ? null : args[2], (line: string) => lines.push(line)) as number;
  return { code, said: lines.join("\n") };
}

it("checks a record, its document and its key from files alone", async () => {
  const [plan, record] = [join(dir, "plan.md"), join(dir, "record.json")];
  await writeFile(plan, "# Plan\r\n\r\nCaf\u00e9.\r\n");
  const server = await QuireServer.start({ root: dir, port: 0, git: false });
  const signed = await (await fetch(`http://127.0.0.1:${server.port}/api/record?doc=plan.md`)).json() as { record: { document: { path: string } } };
  await server.close();
  await writeFile(record, JSON.stringify(signed, null, 2));

  const good = run(record, plan);
  expect(good.code).toBe(0);
  expect(good.said).toContain("exactly the text");
  const key = /key ([0-9a-f-]+)/.exec(good.said)![1]!;
  expect(run(record, plan, key.toUpperCase())).toMatchObject({ code: 0, said: expect.stringContaining("the one you expected") });
  expect(run(record, plan, "0000")).toMatchObject({ code: 1, said: expect.stringContaining("NOT the one you expected") });
  expect(run(record)).toMatchObject({ code: 0, said: expect.stringContaining("not checked") });

  await writeFile(plan, "changed");
  expect(run(record, plan)).toMatchObject({ code: 1, said: expect.stringContaining("DIFFERENT") });
  signed.record.document.path = "other.md";
  await writeFile(record, JSON.stringify(signed));
  expect(run(record, plan)).toMatchObject({ code: 1, said: expect.stringContaining("NOT VALID") });
  expect(run(join(dir, "missing.json")).code).toBe(2);
  expect(run(undefined).code).toBe(2);
  expect(run(record, plan, undefined).code).toBe(2);
});
