#!/usr/bin/env node
import { existsSync, readFileSync, unwatchFile, watchFile } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { QuireServer } from "@quire/server";
import { checkTests } from "./check-tests.js";
import { readQuickTunnelHost } from "./quick-tunnel-host.js";
import { verifyRecord } from "./verify-record.js";

const here = dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(readFileSync(resolve(here, "../package.json"), "utf8"));

/**
 * Find an asset in both layouts.
 *
 * In the repository the web client and registry live in sibling packages; in the published
 * package they sit beside the bundled entry point. Checking both means one binary works
 * from a clone and from `npx quire` without a build-time substitution.
 */
const locate = (...candidates) => candidates.map((c) => resolve(here, c)).find(existsSync) ?? null;
const args = process.argv.slice(2);

if (args.includes("--version") || args.includes("-v")) {
  console.log(version);
  process.exit(0);
}

if (args[0] === "--verify") {
  const key = args.indexOf("--key");
  const files = args.slice(1).filter((_, i) => key === -1 || (i + 1 !== key && i + 1 !== key + 1));
  process.exit(verifyRecord(files[0], files[1], key === -1 ? null : args[key + 1]));
}

if (args[0] === "--check-tests") {
  const results = args.indexOf("--results");
  const folder = args.slice(1).find((a, i) => !a.startsWith("--") && (results === -1 || i + 1 !== results + 1));
  process.exit(await checkTests(folder, results === -1 ? null : args[results + 1]));
}

if (args.includes("--help") || args.includes("-h")) {
  console.log(`
  quire <directory>       Make a folder of Markdown files collaborative.
  quire --demo             Try Quire in a disposable sample vault.

    -v, --version         Print the installed Quire version
    --demo                Create sample Markdown in a temporary folder, then remove it
                          when Quire stops. No existing files are read or changed.
    --port <n>            Port to listen on (default 4321)
    --host <addr>         Bind address (default 127.0.0.1, local only)
    --allow-host <name>   Additionally trust this hostname (repeatable). Needed only
                          when deliberately exposing the vault, e.g. via a tunnel.
    --quick-tunnel-host-file <path>  Trust the single exact Quick Tunnel hostname in
                          this local file, reloading it when the tunnel rotates.
    --share-store <path>  Opt in to preserving share links in a private mode-600 file,
                          created on first run.
    --backup-dir <folder>  Keep backups in this existing folder outside the vault, such as
                          on another disk or in a folder you sync. Runs at start, every
                          15 minutes when something changed, and on exit.
    --append-only-log <path>  Protect an existing "## Iteration log" section in a
                          Markdown file. Existing entries cannot be changed through Quire;
                          new entries can only be appended at the document end. Repeatable.
    --agent-activity-log <path>  Append a basic record after each committed agent edit.
                          Requires the same path in --append-only-log.
    --verify <record.json> [document.md] [--key <fingerprint>]
                          Check a signed record, and that the document is the one it is
                          about. Reads those files and nothing else.
    --check-tests [folder] [--results <junit.xml>]
                          Find the tests that documents name as proof, and fail if one is
                          missing or, given results, did not pass. Runs nothing.
    --git                 Opt in to periodic git snapshots of Markdown changed by Quire
    --no-discover         Disable the Discover tab (no outbound requests at all)
    --no-search           Keep the curated index, but disable live GitHub search
    --no-persist          Do not save collaboration state. Comments, attribution and
                          policy then last only as long as the server runs.
    --history             Retain edit history so documents can be replayed. Off by
                          default: keeping it makes document state grow with edit
                          volume rather than with document size.
    --allow-exec          Allow running fenced code blocks from documents. Off by
                          default. Runs arbitrary code as you; refused whenever the
                          server is bound beyond localhost.
    --doc <path>          Open a vault-relative Markdown document.
    --origin-provider codex  Continue a native Codex conversation on that document.
    --origin-session <id> Source session to fork; never the most recent session.
    --origin-turn <id>    Exact completed delivery turn, included in the fork.
    --origin-label <text> Optional human-readable label (no session IDs).

  The loopback URL is the owner session. Non-loopback browser and MCP requests require a
  scoped share capability, and requests from untrusted hosts are refused. Use HTTPS or a
  trusted VPN when sharing because Quire does not provide TLS.

  No account, no signup, no telemetry. Core editing stays local. Discover and direct
  peer setup contact public services only when you choose those features.
`);
  process.exit(0);
}

const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};

const handoffFlags = ["--origin-provider", "--origin-session", "--origin-turn"];
const usageError = () => {
  console.error("Usage: quire <vault> --doc <path> [--origin-provider codex --origin-session <id> --origin-turn <id> [--origin-label <text>]]");
  process.exit(2);
};
for (const name of ["--doc", ...handoffFlags, "--origin-label"]) {
  if (args.includes(name) && (args.indexOf(name) !== args.lastIndexOf(name) || !flag(name) || flag(name).startsWith("--"))) usageError();
}
const doc = flag("--doc");
const handoff = handoffFlags.some(name => args.includes(name)) || args.includes("--origin-label");
if (handoff && (!doc || !handoffFlags.every(name => args.includes(name)) || flag("--origin-provider") !== "codex" || args.includes("--no-persist"))) usageError();
if (handoff && [flag("--origin-session"), flag("--origin-turn")].some(value => !/^[\w-]{1,160}$/.test(value))) usageError();
const label = flag("--origin-label");
if (label && (label.length > 80 || !label.trim() || /[\r\n\x00-\x1f]/.test(label) || label.includes(flag("--origin-session")))) usageError();

const positional = args.filter((a, i) => !a.startsWith("--") && !String(args[i - 1] ?? "").startsWith("--"));
const demo = args.includes("--demo");
let demoRoot = null;
if (demo) {
  demoRoot = await mkdtemp(join(tmpdir(), "quire-demo-"));
  await Promise.all([
    writeFile(join(demoRoot, "welcome.md"), `# Welcome to Quire

This vault is disposable. Explore freely: it is removed when Quire stops.

## Try the editor

Type beside a collaborator, select text to leave a comment, or switch on suggesting mode.

## Bring an agent

Run the MCP command shown in the README, then ask the agent to improve this document.
`, "utf8"),
    writeFile(join(demoRoot, "project-plan.md"), `# Launch plan

- [x] Keep the source as plain Markdown
- [x] Make every collaborator visible
- [ ] Invite the first reviewers

## Principle

Agents should work beside people, not rewrite their files behind the scenes.
`, "utf8"),
    writeFile(join(demoRoot, "architecture.md"), `# Architecture

\`\`\`mermaid
flowchart LR
  Human --> CRDT
  Agent --> CRDT
  CRDT --> Markdown
\`\`\`

The filesystem remains the source of truth.
`, "utf8"),
  ]);
}
const root = demoRoot ?? resolve(positional[0] ?? process.cwd());
// The repository build comes first. Both layouts can exist at once -- `build:release`
// stages a copy beside the binary -- and in a clone the live build is the one that
// changes, so preferring the staged copy would serve a stale client after every release.
const webRoot = locate("../../web/dist", "../web");
const registryPath = locate("../../../registry/index.json", "../registry/index.json");

if (!webRoot) {
  console.error("Web client not found. From a clone, run: npm run build");
  process.exit(1);
}

const allowedHosts = args.reduce((acc, arg, i) => {
  if (arg === "--allow-host" && args[i + 1]) acc.push(args[i + 1]);
  return acc;
}, []);
const quickTunnelHostFile = flag("--quick-tunnel-host-file");
if (args.includes("--quick-tunnel-host-file") && (!quickTunnelHostFile || quickTunnelHostFile.startsWith("--"))) {
  console.error("--quick-tunnel-host-file requires a file path");
  process.exit(2);
}
let quickTunnelHost = null;
if (quickTunnelHostFile) {
  quickTunnelHost = readQuickTunnelHost(quickTunnelHostFile);
  allowedHosts.push(quickTunnelHost);
  watchFile(quickTunnelHostFile, { interval: 1000 }, () => {
    try {
      const next = readQuickTunnelHost(quickTunnelHostFile);
      if (next === quickTunnelHost) return;
      allowedHosts.splice(allowedHosts.indexOf(quickTunnelHost), 1, next);
      quickTunnelHost = next;
      console.log(`  trusted tunnel host changed to ${next}`);
    } catch (error) {
      console.error(`  keeping previous tunnel host: ${error.message}`);
    }
  });
}
const appendOnlyLogs = args.reduce((acc, arg, i) => {
  if (arg === "--append-only-log" && args[i + 1] && !args[i + 1].startsWith("--")) acc.push(args[i + 1]);
  return acc;
}, []);
if (args.includes("--append-only-log") && appendOnlyLogs.length !== args.filter((arg) => arg === "--append-only-log").length) {
  console.error("--append-only-log requires a vault-relative Markdown path");
  process.exit(2);
}
const agentActivityLog = flag("--agent-activity-log");
if (args.includes("--agent-activity-log") && (!agentActivityLog || agentActivityLog.startsWith("--") || args.filter((arg) => arg === "--agent-activity-log").length !== 1)) {
  console.error("--agent-activity-log requires one vault-relative Markdown path");
  process.exit(2);
}
const backupDir = flag("--backup-dir");
if (args.includes("--backup-dir") && (!backupDir || backupDir.startsWith("--"))) {
  console.error("--backup-dir requires an existing folder");
  process.exit(2);
}

let server;
try {
  server = await QuireServer.start({
    root,
    webRoot,
    port: Number(flag("--port", 4321)),
    host: flag("--host", "127.0.0.1"),
    allowedHosts,
    shareStorePath: flag("--share-store"),
    appendOnlyLogs,
    ...(backupDir ? { backupDir: resolve(backupDir) } : {}),
    agentActivityLog,
    git: args.includes("--git") && !args.includes("--no-git") ? {} : false,
    // Discover is index-only: entries are fetched from their own repositories on request.
    ...(args.includes("--no-discover") || !registryPath ? {} : { registryPath }),
    githubSearch: !args.includes("--no-discover") && !args.includes("--no-search"),
    allowExec: args.includes("--allow-exec"),
    history: args.includes("--history"),
    persist: !args.includes("--no-persist"),
    ...(handoff ? { bindAtStartup: { doc, origin: { provider: "codex", sessionId: flag("--origin-session"), turnId: flag("--origin-turn") }, ...(label ? { label } : {}) } } : {}),
  });
} catch (error) {
  if (demoRoot) await rm(demoRoot, { recursive: true, force: true });
  // A startup refusal is a message for the person running this, not a crash to debug.
  console.error(`\n  Quire could not start: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

const count = server.vault.list().length;
console.log(`\n  Quire\n`);
console.log(`  vault   ${root}`);
console.log(`  docs    ${count} markdown file${count === 1 ? "" : "s"}`);
console.log(`  local   http://127.0.0.1:${server.port}${doc ? `/?doc=${encodeURIComponent(doc)}` : ""}\n`);
if (demoRoot) console.log(`  demo    disposable -- removed when Quire stops`);
const snapshots = server.git && (await server.git.isRepo());
console.log(`  git     ${snapshots ? "snapshots on (commits when idle)" : "not a repository -- snapshots off"}`);
if (server.backups) console.log(`  backup  ${server.backups.status().folder}`);
if (args.includes("--history")) {
  console.log(`  history retained -- documents can be replayed, and state grows with edits`);
}
if (args.includes("--allow-exec")) {
  console.log(`  exec    ENABLED -- documents in this vault can run code as you`);
}
if (allowedHosts.length > 0) console.log(`  trusted ${allowedHosts.join(", ")}`);
console.log(`\n  The editor stays local. Connected native agents use their existing accounts and providers.`);
if (handoff || server.conversations.paths().length) {
  console.log("  Native handoff: artifact tools propose changes for review; native filesystem tools retain their existing permissions.");
}
console.log(`  Ctrl+C to stop.\n`);

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  if (quickTunnelHostFile) unwatchFile(quickTunnelHostFile);
  try {
    await server.close();
  } finally {
    if (demoRoot) await rm(demoRoot, { recursive: true, force: true });
  }
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
process.on("SIGTERM", shutdown);
