# Quire

[![CI](https://github.com/heetdalsania/quire/actions/workflows/ci.yml/badge.svg)](https://github.com/heetdalsania/quire/actions/workflows/ci.yml)
[![npm beta](https://img.shields.io/npm/v/quiredocs/beta?label=npm%20beta)](https://www.npmjs.com/package/quiredocs)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![License: AGPL-3.0-or-later](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue.svg)](./LICENSE)

**Local Markdown for humans and AI agents, with every edit visible, attributable, and reviewable.**

Point Quire at a folder of Markdown. The original `.md` files become a live multiplayer workspace,
and AI agents can join the same editing sessions as first-class collaborators with visible cursors
and separately revertable edits. There is no import step, cloud copy, or conversion round trip:
your filesystem remains the source of truth, ready for git, vim, VS Code, and every other tool you
already use.

![Quire: a person and an agent editing the same document at once](docs/demo.gif)

*Recorded against the real application. A person types while an agent edits the same document,
proposes a change that never touches the file until it is accepted, and then authorship is
revealed. Nobody reloads, and nothing conflicts.*

**Public beta:** Quire requires Node.js 22 or newer and runs locally with no Quire account,
subscription, or telemetry.

## Quick start

```bash
npx quiredocs ~/my-notes
```

Open `http://127.0.0.1:4321` in a browser. Press `Ctrl+C` in the terminal when you are done.

Or from a clone:

```bash
npm install && npm run build
node packages/cli/bin/quire.js ~/my-notes
```

No account. No signup. Binds `127.0.0.1` by default. Core editing makes no outbound requests.

Not ready to point it at your own files? Start a sample vault that is deleted when Quire stops:

```bash
npx quiredocs --demo
```

### Files and smaller screens

The vault sidebar groups documents into collapsible folders. Search matches filenames, folder
paths, and document contents. On phones and tablets, use **Files**, **Edit**, **Preview**, and
**Comments** to switch between full-width views without losing your place. Desktop windows also
have **Edit / Split / Preview** controls.

A phone connects to the computer running Quire; `localhost` on the phone refers to the phone
itself. For a workshop or hackathon with remote people and agents, follow the
[team collaboration guide](./docs/team-collaboration.md) and read the
[network security model](./SECURITY.md#exposing-a-vault-beyond-your-machine).

## Where it sits

Which of these a tool does, from its own documentation in January 2027. Corrections are welcome.

| | Multiplayer | Agent-native | Plain files |
|---|:---:|:---:|:---:|
| Notion · Outline · Docmost · HedgeDoc | ✅ | ❌ | ❌ |
| Obsidian · SilverBullet · Logseq | ❌ | ~ | ✅ |
| [SoloMD](https://github.com/zhitongblog/solomd) | ❌ | ✅ | ✅ |
| [CollabMD](https://github.com/andes90/collabmd) | ✅ | ❌ | ✅ |
| [Muesli](https://github.com/muesli-dot-md/muesli) | ✅ | ✅ | ✅ |
| **Quire** | ✅ | ✅ | ✅ |

Muesli is the closest of these. Its self-hosted server uses Postgres, Redis and single sign-on. Quire
is one command on your own computer, with no accounts.

In Quire the agent is a peer in the *same CRDT session* you are typing
in — visible cursor, attributed spans, separately revertable — rather than a batch process whose
diff you read afterwards.

### Not another Markdown import/export workflow

[Google Docs can import and export Markdown](https://support.google.com/docs/answer/12014036?hl=en),
and other cloud editors offer similar conversion workflows. That is useful when the cloud document
is the workspace. Quire is for the opposite workflow: the files in your local folder stay
authoritative while people, agents, external editors, and git can all work with them.

| | Cloud Markdown import/export | **Quire** |
|---|---|---|
| Source of truth | A converted cloud document | The original local `.md` file |
| File workflow | Import, collaborate, export | Edit in place with continuous filesystem sync |
| External tools | Reconcile after export | Changes from editors and git merge into the live session |
| AI collaboration | Assistant output inside a document | MCP agents with presence, attribution, policies, suggestions, and author-specific revert |
| Account and hosting | Provider account and cloud service | No Quire account; localhost by default |

Quire does not claim that every renderer interprets every Markdown extension identically. It does
keep syntax-rich Markdown as source text, and the release suite checks a fixture containing YAML
frontmatter, task lists, tables, fenced code, Mermaid, wiki-links, footnotes, raw HTML, and comments
for byte-for-byte stability through an unchanged editing session. The same fixture changed by 22
inserted and 30 deleted lines after an untouched Google Docs import/export round trip; see the
[reproducible comparison](./docs/markdown-roundtrip.md), including what Google preserved.

## What works today

| | |
|---|---|
| **Live co-editing** | Multiple browsers on one file, remote cursors and selections, offline-tolerant reconnect |
| **Plain files** | The filesystem is the source of truth. Edit in vim or `git pull` mid-session and it merges as a delta, not an overwrite |
| **Agents as peers** | An MCP endpoint lets Claude Code (or any MCP client) join the *same CRDT session* — not rewrite files behind your back |
| **Attribution** | Every span carries its author. Toggle **Authors** to tint text by who wrote it |
| **Suggest mode** | Agent edits can be proposed rather than applied. They show inline, and never reach disk until accepted |
| **Agent limits** | Per document, enforced by the host on connections that declare themselves agents: edit, propose-only or read-only, character budgets, locked sections, and how many open comments each agent may leave (10 unless you change it). Agents can tighten these, never relax them. [How they work](./docs/agent-limits.md) |
| **Revert by author** | Remove one agent's contributions without touching the paragraph you wrote beside them |
| **Comments** | Anchored to text ranges, survive concurrent edits, and are flagged rather than dropped when their anchor is deleted. Reply in the thread, or hand open comments to an agent in one click: it answers in the thread or proposes new wording |
| **What changed since you were last here** | Come back to a document and see the edits made while you were away, as a redline of the changed paragraphs rather than a line diff, with who made them |
| **Sign-off** | Approve a version. Everyone sees when the text has changed since, and exactly what changed. Reviewers with a comment link can approve; agents cannot. While a document is approved, an agent's edits arrive as suggestions |
| **Agent instruction files** | Open `AGENTS.md` or `CLAUDE.md` and see when `CLAUDE.md` never imports `AGENTS.md`, which rules are in only one file, and imports of missing files; one click adds the import |
| **Outline** | Long documents list their headings in the sidebar; choose one to jump to it |
| **New documents and templates** | **+** beside the search starts a document from a blank page, a plan, meeting notes, a decision record or a brief for an agent, or from any of your own in `templates/`; `{{title}}` and `{{date}}` are filled in |
| **Wiki-links** | `[[links]]`, backlinks panel, unresolved links flagged |
| **Search** | ripgrep-backed, with an in-process fallback |
| **Mermaid** | Rendered in the live preview |
| **Git snapshots** | Optional `--git` restore points commit only Markdown paths Quire changed; snapshots are off by default |
| **Discover** | Browse widely-used Markdown — agent configs, skills, conventions — and add it to your vault with provenance recorded. An index, not a host: files come from their own repositories |
| **Durable collaboration** | Authorship, comments, provenance and policy persist in `.quire/state/` and survive a restart. The Markdown stays clean; delete the directory and you lose only the collaboration layer |
| **Themes** | Sixteen colourways — Paper, Ink, Nord, Gruvbox, Solarized, Dracula, Tokyo Night, Catppuccin, Everforest, Monokai, Sepia, Terminal, and classic light and dark. Contrast is corrected per theme and asserted in tests |
| **Live updates** | Files created by an agent, by Discover, or by another tool appear immediately |
| **Provenance receipts** | One click turns a document into a shareable page: how much a person wrote, how much an agent did, which suggestions were accepted, and a replay of it being written. Self-contained HTML — no server, no account, works offline |
| **Signed records** | Download who wrote a document and who approved it, signed by your copy of Quire. `quire --verify record.json document.md` shows that the record is unaltered and the text is the one it is about. Names are still what people called themselves |
| **Specs tied to tests** | Name the test that proves a claim beside it, as [the agent limits page](./docs/agent-limits.md) does, and `quire --check-tests` fails when that test is renamed, deleted or, given a results file, not passing. It reads files and runs nothing |
| **Review requests** | Send a link with a brief. The reviewer comments without an account, and comment-only is enforced by the server rather than by hiding the editor |
| **Suggesting mode** | People get the same suggest mode agents have. Your edits become proposals and stay off disk until accepted |
| **Invitations** | **Share > Invite someone** writes one message with one link. Whoever opens it types a name and is in, with an optional ready-made setup command for their agent. It warns first if a document seems to contain a password or key. Revoking a link also disconnects anyone using it |
| **Share links** | Capability links scoped to a file or the vault, with view / comment / edit. External browser and MCP access requires a capability; scope and role are enforced server-side |
| **Append-only progress logs** | Start with `--append-only-log Covenant-Progress.md` to protect an existing `## Iteration log` section from edits through Quire while allowing new entries at the end. The vault owner can still change the file directly on disk |
| **Team presence** | The file list shows who is in each document. Click a teammate's or agent's avatar to follow their cursor until you click or type. People are followed across documents; agents within the one you have open |
| **Version history** | Plain Markdown copies kept on your machine just before an agent or another program changes a document, and while you write. See what changed and put earlier text back, including text an agent deleted. Stored in `.quire/versions/`, ignored by git, never uploaded |
| **Deleted documents** | When a file disappears, whoever has it open is told, and it can be put back, including what was typed since. Documents deleted while Quire was stopped are kept too |
| **Backups** | `--backup-dir <folder>` keeps dated copies on another disk or in a folder you already sync. Each one is a complete vault, comments and limits included: copy it somewhere and point Quire at it |
| **Tasks** | Ordinary Markdown checkboxes. `- [ ] Draft the API @Arun due:2026-12-20 review:@Heet` is owned by Arun, has a due date, and goes to Heet to check before it counts as done. The Tasks panel lists them across the vault, filters to yours, and ticks them in the live document. Agents get the same list through MCP |
| **Activity** | What the host observed: edits, comments, refusals, reverts, task changes, people arriving and leaving, and files changed on disk. Names are self-reported; an entry shows a document changed, not that work is correct |
| **Resilient sessions** | A refused edit, a dropped connection or a host restart no longer strands anyone. Refused writers resync, agents reconnect, and words typed during a restart are merged back. The status explains whether the host is unreachable, a link expired, or an address is no longer trusted |
| **Review in one place** | See everything waiting for a decision across the vault, with the agent's stated reasons, and accept or reject it together. Only suggestions you were shown are decided; anything that arrives or changes meanwhile keeps waiting |
| **Reversible agent edits** | Confirm a revert of applied agent insertions, record a self-reported actor, and restore the removed text later. Pending suggestions stay in the separate review flow |
| **Export** | Markdown, self-contained HTML, plain text, copy-with-formatting for pasting into Docs, print or save as PDF, and the whole vault as one HTML page that opens offline |
| **Typography** | Prose and editor typefaces, size, leading, measure, theme, and a focus mode. Display only — never a byte of the file |
| **GitHub search** | Search GitHub from Discover for anything the curated index misses, then pick which Markdown file to bring across |
| **Adjustable panels** | Drag any divider, double-click to reset. Each panel closes from its own corner and leaves a stub to reopen it — sidebar (Cmd+\), source (Cmd+Shift+E), comments (Cmd+Shift+\). Sizes persist |

## Connecting an agent

The development build also supports an experimental **native Codex handoff**:
`quire <vault> --doc report.md --origin-provider codex --origin-session <id> --origin-turn <id>`
forks an exact completed turn without a model call, then routes human comments to the
child conversation and artifact edits to reviewable suggestions. Native filesystem tools
retain their existing permissions. See [Native handoff](docs/native-handoff.md) for setup,
privacy, approvals, and recovery; existing MCP collaboration remains unchanged.

[简体中文入门](https://github.com/heetdalsania/quire/blob/main/docs/quickstart.zh-CN.md)

In the development build, **Connect agent** in the vault sidebar generates configuration for
Claude Code, Codex, or Cursor using the current server. Local owner sessions receive local setup;
edit-share sessions receive configuration containing that share's scoped capability. Select your
platform, copy the configuration into your client, then restart/reload that client and send the
sample task. The setup status distinguishes live agent presence from a successful `read_document`
call on that document. The read proof is ephemeral and the agent name is self-reported; neither
verifies a human identity or model account. This helper does not execute commands or contact an AI provider.
On mobile, open **Files** to reach the sidebar.

Quire also includes a persistent language selector with an experimental Simplified Chinese
translation of core navigation, review actions, and agent setup. Advanced menus fall back to
English; document content is never translated. Native-speaker review is welcome.

Keep Quire running, then add its local MCP server to the client you use. These commands download
the published Quire package from npm; they do not require a Quire account or credential.

### Claude Code

```bash
claude mcp add quire -- npx -y -p quiredocs@latest quire-mcp \
  --url http://127.0.0.1:4321 --name "Claude Code"
```

On native Windows, put `cmd /c` before `npx`:

```powershell
claude mcp add quire -- cmd /c npx -y -p quiredocs@latest quire-mcp --url http://127.0.0.1:4321 --name "Claude Code"
```

### Codex

```bash
codex mcp add quire -- npx -y -p quiredocs@latest quire-mcp \
  --url http://127.0.0.1:4321 --name Codex
```

### Cursor

Add this to `.cursor/mcp.json` in the project where Cursor should use Quire:

```json
{
  "mcpServers": {
    "quire": {
      "command": "npx",
      "args": [
        "-y", "-p", "quiredocs@latest", "quire-mcp",
        "--url", "http://127.0.0.1:4321",
        "--name", "Cursor"
      ]
    }
  }
}
```

Restart or reload the client after adding Quire. The AI client may require its own account or paid
plan; that is separate from Quire, which remains free and local.

Tools include `list_documents`, `read_document`, `edit_document` (with `suggest`), `append_document`,
`list_suggestions`, `list_comments`, `add_comment`, `search_vault`, and for teams `list_tasks`,
`set_task`, `list_activity` and `who_is_here`. Agents working side by side use `claim_section` and
`release_section`, and `wait_for_work` holds one until it is given something. `remember` suggests a line for
`MEMORY.md` and `recall` returns the lines a person accepted. Feedback goes through `list_assignments`,
`reply_to_comment` and `answer_assignment`, `check_signoff` says whether a document is still
what a person approved, and `check_instructions` checks `AGENTS.md` and `CLAUDE.md`. An agent asked to "pick up anything assigned to
@Claude" can find those checkboxes, do the work, and tick them as itself.

For a remote teammate's agent, create an edit share link and pass its capability privately as
`QUIRE_SHARE_TOKEN`; see [Team collaboration](./docs/team-collaboration.md). The agent receives only
the link's document or vault scope. Capability links should travel only over HTTPS or a trusted VPN.

The agent gets a presence identity and a cursor. You can type straight through its edits —
CRDTs make that a non-event.

## Trust and permissions

Quire is open source under AGPL-3.0-or-later, and the npm package is built from this
repository. The package has no runtime dependency downloads and no `preinstall`, `install`, or
`postinstall` hooks. Its `prepublishOnly` script is a maintainer-side release check; npm does not
run it when somebody installs Quire.

What Quire can do on a user's computer:

| Surface | Default | Exact behavior |
|---|---|---|
| **Files** | On | Reads Markdown under the folder passed on the command line. Writes edited Markdown, collaboration state in `.quire/state/`, and `quire.lock` when a Discover item is added. Paths outside the chosen folder are rejected |
| **Git** | Off | `--git` enables local snapshots. Quire commits only Markdown paths it changed and does not push, pull, alter remotes, or include unrelated staged work |
| **Network** | Core text collaboration is offline | Markdown images may contact their source when previewed. Discover contacts `api.github.com` and `raw.githubusercontent.com` only after a person searches, previews, or installs. Direct peer setup contacts Google's public STUN service only after a person chooses that command; document bytes then travel over encrypted WebRTC directly between peers, with no Quire relay |
| **Code execution** | Off | `--allow-exec` permits a person to run a selected fenced block as their own OS user. Nothing runs when a document opens, and execution is refused when Quire is bound beyond loopback |
| **Agents** | Disconnected | An MCP client receives vault read/edit tools only after the user starts `quire-mcp` and points it at the local server. Connect only agents you trust with that folder |
| **Sharing** | Local only | Share links are capabilities served by the running Quire process. Quire does not upload the vault or operate a hosted relay |

Quire has no analytics, advertising SDK, auto-updater, credential prompt, background service, or
payment integration. Discover does not read or forward `GITHUB_TOKEN`. Third-party Markdown added
through Discover is data, not executable code, but agent instruction files can influence an agent
that later reads them; inspect imported content before relying on it.

The server serves only its own origin and rejects cross-origin browser requests. The loopback URL
is the owner session; non-loopback browser and MCP access requires a scoped capability link. Quire
does not provide TLS, so use a trusted VPN or HTTPS tunnel rather than exposing its HTTP port
directly. The complete threat model and limitations are in [SECURITY.md](./SECURITY.md).

## Cost

Quire itself is free to download, run, self-host, and publish as a public npm package. It requires
no paid Quire infrastructure. Your computer, internet connection, and any AI provider you connect
are separate: Claude, OpenAI, a hosted VM, a domain, a tunnel, Codespaces, or a larger CI runner may
charge under that provider's own plan. None is required for local Quire.

## Self-hosting

```bash
docker compose up --build
```

The container binds to `127.0.0.1` deliberately. External access requires capability links, but
Quire does not terminate TLS; read [SECURITY.md](./SECURITY.md) and the
[team guide](./docs/team-collaboration.md) before widening that.

## Community

Questions and ideas belong in [Discussions](https://github.com/heetdalsania/quire/discussions).
Use the [issue tracker](https://github.com/heetdalsania/quire/issues) for reproducible bugs and
planned features, and read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a pull request.
If Quire solves a problem you care about, starring the repository helps other people find it.

## Contact

- General questions and feedback: [GitHub Discussions](https://github.com/heetdalsania/quire/discussions)
- Bug reports: [GitHub Issues](https://github.com/heetdalsania/quire/issues)
- Security vulnerabilities: [report privately](https://github.com/heetdalsania/quire/security/advisories/new)

## Documents

| File | What's in it |
|---|---|
| [CONTRIBUTING.md](./CONTRIBUTING.md) | Development setup, verification, and architecture invariants |
| [SECURITY.md](./SECURITY.md) | Threat model and known limitations |
| [RELEASING.md](./RELEASING.md) | How to build, verify and publish a release |
| [CHANGELOG.md](./CHANGELOG.md) | What is in each version |
| [docs/agent-limits.md](./docs/agent-limits.md) | How agent limits are checked, the test behind each rule, and what they do not protect against |
| [docs/performance.md](./docs/performance.md) | Measured times and memory on one computer, and how to measure yours |
| [docs/markdown-roundtrip.md](./docs/markdown-roundtrip.md) | Reproducible Quire and Google Docs Markdown fidelity comparison |
| [tools/recorder](./tools/recorder) | Regenerates `docs/demo.gif` from the real app |

## Licence

The entire repository and the bundled `quiredocs` distribution are licensed under
AGPL-3.0-or-later. Quire does not currently publish a separate permissive SDK.
