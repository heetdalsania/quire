import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { QuireServer } from "../src/index.js";
import { findSecrets } from "../src/secrets.js";

// Assembled here so that this file does not itself contain anything that looks like a key.
const fake = {
  aws: `AKIA${"ABCDEFGH12345678"}`,
  github: `ghp_${"a1B2".repeat(9)}`,
  ai: `sk-ant-${"a1b2c3d4".repeat(4)}`,
  pem: `-----BEGIN OPENSSH PRIVATE ${"KEY"}-----`,
  url: `postgres://admin:${"hunter22"}@db.example.com/x`,
  share: `https://q.example/?share=${"Ab1_".repeat(6)}`,
};

let dir: string;
let server: QuireServer;
let base: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "quire-inv-"));
  await writeFile(join(dir, "plan.md"), "# Plan\n");
  await writeFile(join(dir, "setup.md"), `# Setup\n\nKey: ${fake.aws}\n`);
  server = await QuireServer.start({ root: dir, port: 0, git: false, allowedHosts: ["team.example.net"] });
  base = `http://127.0.0.1:${server.port}`;
});
afterEach(async () => { await server.close(); await rm(dir, { recursive: true, force: true }); });

it("recognises common credentials by where they are, without repeating them", () => {
  const found = findSecrets("a.md", ["ok", ...Object.values(fake), "password: hunter2hunter2"].join("\n"));
  expect(found.map((f) => f.line)).toEqual([2, 3, 4, 5, 6, 7, 8]);
  expect(JSON.stringify(found)).not.toContain("hunter");
});

it("does not cry wolf over ordinary writing", () => {
  const prose = [
    "The password must be at least 12 characters.", "Set api_key: <your key here>", "token = process.env.TOKEN",
    "secret: ${SECRET}", "See https://example.com/a:b@c", "- task-list-with-a-long-slug-name-in-it", "sk-learn and sk-something-descriptive-here",
    "AKIA is the prefix", "Password reset flow: step 1",
  ];
  expect(findSecrets("a.md", prose.join("\n"))).toEqual([]);
});

it("tells the owner which address to use and what to look at first", async () => {
  expect(await (await fetch(`${base}/api/invite`)).json()).toEqual({
    hosts: ["team.example.net"], port: server.port, documents: 2, secrets: [{ path: "setup.md", line: 3, kind: "AWS access key" }],
  });
  expect(await (await fetch(`${base}/api/invite?path=plan.md`)).json()).toMatchObject({ documents: 1, secrets: [] });
  const { token } = server.shares.create({ role: "edit" });
  expect((await fetch(`${base}/api/invite?share=${token}`)).status).toBe(403);
});

it("remembers who a link was for", async () => {
  await fetch(`${base}/api/share?role=edit&hours=24&for=Arun`, { method: "POST" });
  expect(server.shares.list()[0]).toMatchObject({ label: "Arun", role: "edit", path: null });
});
