# Changelog

## Unreleased

- Contracts for agents, under **Agent leash** in the Insight panel. Let agents change only some
  sections, or have them keep the numbers, links, quotes or code already in a document, in order.
  The host refuses an edit or suggestion that breaks one and says what it would have lost. Agents can
  set a contract for each other with `set_agent_policy`, and never relax one.
- Agents can claim a section while they work on it, with `claim_section` and `release_section`. The
  host keeps other agents out until it is released or runs out, people can always edit, and the
  Insight panel shows who has what.
- `quire --check-tests` finds the tests that documents name as proof and fails when one is missing. With
  `--results` and a JUnit XML file it also says which failed, were skipped or did not run.
- **Export > Signed record** downloads who wrote a document and who approved it, signed by the host, and
  `quire --verify record.json document.md` checks it against the text without a running host. The
  private key stays in `.quire/keys/`, which git ignores.
- **Export > Agent Trace** downloads which lines people and agents wrote, in the
  [Agent Trace](https://agent-trace.dev) 0.1.0 draft format.
- Memory that people approve. `remember` suggests a line for `MEMORY.md`, or another document, with its
  source and an optional last day. `recall` returns only accepted lines that have not ended.
- `wait_for_work` lets an agent wait until someone assigns it a comment, replies to one or gives it a
  task, instead of being told to look. It works with any MCP client.
- `edit_document` tells an agent when the section it changed is no longer as it last read it.
- Activity names the numbers, links, quotes and code an agent's edit changed or removed.

## 0.1.0-beta.7 - 2027-01-01

- A host that was asleep or stalled for a moment no longer disconnects everyone when it wakes. It
  took answers it had not read yet for silence.

### Agents, comments and new documents

**If you rely on agent limits, update.** Every published version, 0.1.0-beta.1 to 0.1.0-beta.6, has
gaps that are fixed below: `append_document` could write to disk in a propose-only document,
locked sections were partly open, budgets restarted with each connection, and a refused
replacement could delete text. Read-only mode did hold. `SECURITY.md` has the details.

- A refused MCP edit no longer deletes text. `edit_document` sent a replacement as a deletion and
  then an insertion, so when the insertion went over budget the original words were already gone.
  Edits, suggestions and answers to assignments now reach the host as one change, accepted or
  refused whole.
- The host now enforces propose mode and locked sections. Only MCP `edit_document` checked them, so
  `append_document`, `set_task` and any other agent client could write to disk in a propose-only
  document or inside a locked section. In propose mode an agent's direct edit is refused, and so is
  accepting its own suggestion. In a locked section nothing an agent sends may change the text, the
  heading or where the section ends. People are unaffected.
- Set both budgets, lock or unlock sections, see what each agent has used and reset it, under
  **Agent leash** in the Insight panel. Refusals pointed there, but only the mode and the comment
  limit could be changed.
- A message such as "Budget saved." no longer takes clicks meant for the control it covers.
- `POST /api/policy` refuses an unknown mode and an invalid budget with a 400. It stored any mode,
  and ignored budgets. A stored mode Quire does not know now means read-only, and a stored number
  that is not a whole one means the default; either used to act as no limit.
- A locked section covers all of it. It ended at the next heading of any level, and at a
  `# comment` in a code block, which left subsections and later paragraphs open to agents.
- Agent budgets last until Quire restarts or a person resets them, per agent and per document. They
  were kept with the connection, and a refused agent reconnects, so each refusal gave it a new one.
- `append_document` and `set_task` make a suggestion in a propose-only document, and `set_task` does
  so in a signed-off one, as `edit_document` does. `set_task` also finds the right line when
  suggestions sit above it.
- An agent could raise its own budgets, and an agent other than Quire's MCP tool could switch a
  propose-only document back to edit: the host did not check changes to the agent policy. It now
  refuses any agent change that loosens the mode, a budget, the comment limit or the locked
  sections. Agents can still tighten them.
- Each agent may have 10 open comments on a document at a time, enforced by the host. Replies
  do not count, resolving one makes room, and **Agent leash > Open comments** changes the limit
  or removes it. MCP `set_agent_policy` takes `max_open_comments`.
- When reverting or restoring an agent's edits works but saving fails, Quire says so and offers
  **Try saving again**. It said the action "may have applied", and trying again could also remove
  what the agent wrote since. Repeating the same request now only finishes the save. The host also
  tries the save again itself.
- Start a document from the browser with **+** beside the search: blank, plan, meeting notes,
  decision record, brief for an agent, or any template in the vault's `templates/` folder.

### Dependencies

- `hono`, which the MCP SDK brings in, moves to a version without advisory GHSA-fchq-xxfc-3c5m. The
  advisory is about its AWS Lambda adapters, which Quire does not use.
- `quire-mcp` tells MCP clients its real version. It always said `0.1.0-beta.1`.
- Mermaid 13, a rewrite of the diagram renderer. Diagrams render as before, with strict
  security, and the web app is about a tenth smaller. Chokidar 6 watches folders natively on
  macOS and Windows, which fixes `EBADF` errors when watching many files on macOS. The MCP
  SDK, `ws` and CodeMirror's Markdown mode take patch updates.
- A document renamed just before Quire stopped could be reported, at the next start, as lost
  while Quire was stopped: moving its saved state was not finished before shutdown.

## 0.1.0-beta.6 - 2026-12-22

- Make `npx quiredocs` work. The package had two commands and neither shared its name, so npx
  stopped with "could not determine executable to run".

### Nothing lost

- Save comments, pending suggestions and agent limits when they change. They were saved only
  after the document's text next changed, so a restart could forget them, including a rule
  that made a document read-only to agents.
- Keep text added in another editor beside a pending suggestion. It joined the suggestion and
  was then removed from the file. Outside edits are also no longer credited to whoever wrote
  the text around them.
- Notice connections that die without closing, as after sleep or a dropped tunnel. The page
  said "live" while typing went nowhere. The host drops silent sockets too, and agents check
  their connection before reading or writing.
- Continue through a host restart without reloading when the host kept the document's
  history. Offline suggestions and comments now survive as what they were. Recovery no longer
  assumes that text typed just before a disconnect had arrived.
- Keep resyncing after repeated refusals instead of giving up after three.
- Keep a person's text theirs when an agent proposes deleting it. The proposal relabelled it as
  the agent's, so after rejecting one, "Revert agent edits" would have deleted the person's words.
- Keep saving a file that another program removes and rewrites within about a third of a second.
  It was taken for deleted, and everything typed afterwards silently stayed off disk.
- Keep comments and other collaboration state when a file is renamed and Quire then restarts,
  and follow the renamed document in open tabs instead of recreating the old name.
- Say when the open document's file has been deleted, and put deleted documents back, with what
  was typed since. Covers files deleted while Quire was stopped. Creating a document where one
  was deleted now works.
- Add `--backup-dir`: verified, dated copies of the vault in another folder, each of which opens
  as a vault of its own.
- Add version history: local Markdown copies from just before agents, other programs, reverts
  and restores change a document, and periodically while writing. Needs edit access, can be
  restored in the app, and is off with `--no-persist`.

### Working together

- Invite someone with one message and one link, from **Share**. They type a name and are in, and
  can set up their agent with a command that already has their link and name. Suggests the address
  the host trusts and warns about documents that seem to contain credentials.
- Review everything agents proposed, across documents, and accept or reject it together. Only the
  suggestions that were shown are decided.
- Due dates and review for tasks, in plain Markdown: `due:2026-12-20`, `review:@name` and
  `#needs-review`. Finishing a task that names a reviewer sends it to them. `set_task` and
  `list_tasks` support all three.
- Follow an agent's cursor from its avatar, as already worked for people.
- Let each teammate connect an agent when someone else's is already in the document, and tell
  agents apart when their owners' names are in non-Latin scripts.

### Feedback and approval

- Saving a document's comments and authorship could fail when two saves overlapped, or a
  save met a rename: both used one temporary file, and the slower save found it gone. On
  Windows a save could also fail outright while anything else had the file open. Each save
  now has its own temporary file, and Windows retries for a moment.

- Let people and agents with a comment link actually comment. Since comment-only links were
  added, the host took a new comment, a reply or resolving a thread for an edit to the
  document, refused it, and the reviewer's page started over. The check could not place a
  comment's fields, which are created in the same update as the comment itself.

- See what changed in a document since you last opened it, as a redline of the changed
  paragraphs, with who changed them.
- Sign off a version. An approval shows as out of date when the text changes, with what changed.
  Comment links can approve; agents cannot, and `check_signoff` lets them check before acting.
- Reply to comments in the browser. Hand open comments to any agent, or a chosen one, in one
  click. Agents answer with `reply_to_comment` and only resolve comments given to them.
- `list_assignments` lists only comments for the calling agent or for any agent. It used to list
  every assigned comment to every agent, so two agents could do the same work, and **Assign**
  always chose whichever agent happened to be listed first.
- While a document is approved as it stands, an agent's edits and appends to it arrive as
  suggestions, so approved text changes only when a person accepts the change.

### Agent instruction files, long documents, sharing

- Opening `AGENTS.md` or `CLAUDE.md` says when `CLAUDE.md` does not import `AGENTS.md`, so
  Claude Code may never see its rules; which rules are in only one of the two; rules repeated
  in a file that already imports the other; and `@` imports of files that are not there. One
  click adds the import. Agents can run the same check with `check_instructions`.
- An outline of a long document's headings in the sidebar, marking where you are.
- **Export > Whole vault**: every document the link can read as one HTML page that opens
  offline, with contents and links between documents kept as links within the page.

### Security

- Disconnect people using a share link when it is revoked or expires. It was only checked when
  they connected, so someone already inside kept their access.
- Update bundled dependencies to clear published advisories, including memory exhaustion in `ws`
  by a connected client. Bundled versions include `ws` 8.23.3, DOMPurify 3.5.1, the MCP SDK
  1.32.2 and Zod 4.6.7. Quire ships as one bundle, so these reach users only through a new
  release. Two low-severity findings remain, both from KaTeX through Mermaid; the fix needs a new
  major version of Mermaid, which is being reviewed separately.

### Several people at once

- Resync a browser whose edit the host refused. Yjs needs a client's updates in order, so a
  single refusal, from an append-only log, a comment link or a view link, previously stranded
  every later edit from that person: they kept typing text nobody else saw and that never
  reached disk. Hosts now report only refusals that would have changed something.
- Reconnect agents instead of reporting success into a closed socket. `quire-mcp` held one
  session per document for its whole life, so after a host restart or tunnel drop every write
  vanished while the tool said it succeeded. Writes are now confirmed by a round trip rather
  than a fixed delay, and a refused session is replaced.
- Keep words typed while the host restarts, merged into the restarted copy and still
  attributed to their author.
- Show reconnecting collaborators again immediately instead of after fifteen seconds, and stop
  every client echoing every cursor move back to the host.
- Shut down promptly with teammates connected. Browsers reconnecting during shutdown held it
  open for about half a minute; the host now refuses new arrivals while closing.

### Team features

- Choose a display name that persists across reloads, with a stable identity so attribution
  and following survive renames. Names are self-reported.
- See who is in each document from the file list, and follow a teammate or agent across
  documents.
- Tasks from ordinary Markdown checkboxes with `@owner` mentions, listed across the vault and
  tickable in the live document. MCP tools `list_tasks` and `set_task`.
- An activity timeline of what the host observed, persisted with collaboration state, with
  self-reported names marked as such. MCP tools `list_activity` and `who_is_here`.
- Explain a dropped connection: host unreachable, link expired or revoked, or address no
  longer trusted.

### Collaboration

- Show a teammate's revert and its Restore action live, without reloading the document.
- Keep Restore reachable when a revert's save fails, and show a notice that stays until
  dismissed. Treat gateway errors and dropped connections as unconfirmed outcomes rather than
  as refusals, and keep the visible history when a refresh fails.
- Create a missing `--share-store` file privately on first run instead of exiting with a stack
  trace. Report startup refusals, such as a busy port, as a one-line message.

### Interface

- Remove the empty tab left beside Vault when Discover is turned off.
- Show a per-document **MCP read completed** state after a real successful `read_document`
  tool call. Keep link verification, live presence, and read proof separate; clear the
  proof on disconnect and do not treat the self-reported agent name as verified identity.
- Wait for Discover's registry to load before enabling its tab, avoiding an early-click
  race on slower browsers and devices.
- Confirm applied-agent-edit reverts, record a self-reported actor, and expose durable
  restore history to editors. Preserve pending suggestions and protected iteration logs;
  propagate save failures as uncertain outcomes and add permission, restart, ordering and
  cross-browser tests.
- Verify the current share link and document scope in the agent setup dialog before enabling
  copyable configuration. Distinguish link access from live agent presence, diagnose expired
  links, and use a read-only sample task for view/comment capabilities. Reject unencrypted
  remote agent setup links while retaining loopback HTTP for local use.
- Add opt-in `--agent-activity-log` to append a basic, attributed record after each
  committed Quire agent edit. Skip pending suggestions and manual iteration entries;
  require the activity log to have append-only protection.
- Add opt-in private share persistence with `--share-store`, so a supervised team vault can
  restart without revoking its links. The store must be owner-only; the default remains
  in-memory links that expire on restart. Add `--quick-tunnel-host-file` to reload one
  exact temporary tunnel hostname without restarting Quire. Both file-backed options
  fail closed on Windows, where POSIX file permissions cannot establish privacy.
- Add an opt-in `--append-only-log` guard for progress files. Live editors and MCP agents
  may append entries, but cannot change or remove existing `## Iteration log` content;
  edits above the log remain collaborative. Local filesystem owners retain control.
- Hide the sidebar setup button while an agent is live in the open document, keeping
  its presence avatar visible; restore setup when the agent leaves or the connection drops.
- Keep MCP agent presence alive with awareness heartbeats and receive human cursor updates
  so agent politeness sees collaborators who are editing nearby.
- Require scoped capabilities for all non-loopback browser and MCP vault access. Carry document
  scope through file listing, search, events, document APIs and receipts while keeping link
  creation, policy, installs, execution and snapshots local-owner-only.
- Let remote MCP agents authenticate with an edit-link capability through `QUIRE_SHARE_TOKEN` or
  `--share`, with server-enforced role and document scope. Add a free, accountless team workflow
  guide and explicit `SKILL.md` compatibility coverage.
- Add an experimental CLI-only native Codex handoff: fork a specified completed turn,
  continue human comments on a separate child, and propose edits through existing review.
- Store private per-document bindings atomically with restrictive permissions, stable
  opaque authors, model provenance, and persisted at-most-once dispatch. Uncertain runs
  pause until explicit recovery; dispatched comments are never replayed automatically.
- Scope native artifact tools to authenticated ephemeral loopback capabilities. Add local
  status, one-time approvals, Disconnect, Simplified Chinese strings, deterministic fixture
  tests, and an opt-in model-free installed-Codex check. Vault-wide MCP remains unchanged.

## 0.1.0-beta.5 - 2026-09-20

- Serialize filesystem reads and writes per document so delayed watcher snapshots cannot
  replay older saved text over newer edits or undo/redo. Preserve unsaved local edits beside
  suggestions when the disk projection is unchanged; add deterministic race regressions.
- Wait for timed-out executable process trees to terminate before returning, preventing their
  working directories from remaining locked during cleanup on Windows.
- Use the collaborative history manager consistently for undo/redo, preventing local history
  from treating incoming document content and peer edits as the current user's typing.
- Add local agent setup for Claude Code, Codex and Cursor, including native Windows configuration,
  the active server port, a review-only sample task and live document-specific agent presence.
  Shared links cannot generate full-vault setup commands. No model calls or command execution.
- Add an experimental Simplified Chinese translation for core navigation, review controls and
  agent setup, with persistent language selection, English fallback and a Chinese quickstart.
  Switching language preserves the current document and editing session.
- Update Zod to 4.6.5. Keep Node typings aligned with Node 22; separate major Dependabot upgrades
  from routine minor/patch groups. Mermaid 12 remains deferred for dedicated compatibility review.
- Add tests for setup URL validation, platform configuration, presence, localization and
  Unicode suggestions, plus a reproducible recorder for focused collaboration demos.

## 0.1.0-beta.4 - 2026-09-13

### Security and compatibility
- Sanitize Markdown previews with DOMPurify to remove active HTML, unsafe links, and injected
  styles. Original Markdown stays unchanged; rendered HTML exports use the sanitized preview.
- Added real MCP transport tests for tool schemas, invalid arguments, edits, and suggestions.
- Added frontend and browser-test typechecking to the release gate and CI, and corrected a
  WebSocket buffer type mismatch exposed by current browser definitions.
- Added browser regressions for unsafe HTML, tables, task lists, wiki links, valid Mermaid,
  and malformed diagrams across Chromium, Firefox, and WebKit.
- Updated production dependencies and the TypeScript, Vite, Vitest, and Playwright toolchain.
  Source builds now require Node.js 22.12 or newer; the packaged CLI still supports Node.js 22+.
- Refreshed the real-app demo and added a disposable-vault recorder entry point.

### Navigation and mobile editing
- Added touch-sized Files, Edit, Preview, and Comments views on phones and tablets. Switching
  views keeps the current editing session, selection, and document intact.
- Added desktop Edit/Split/Preview controls so either document pane can use the full width.
- Replaced the flat vault list with nested, collapsible folders and readable filenames.
  Opening a document reveals its parent folders; folder expansion is retained during the session.
- Search now matches filenames and folder paths as well as contents, and ignores outdated search
  responses after a query changes or clears.
- Kept comments, toolbar actions, and navigation accessible with saved desktop layout preferences,
  and respected hidden controls for unavailable features and restricted share links.
- Made the WebRTC send buffer explicitly ArrayBuffer-backed for current browser type definitions.
- Added browser regression coverage for navigation, mobile editing and persistence, touch comments,
  viewport changes, stale searches, and desktop pane controls in Chromium, Firefox, and WebKit.

Thanks to [@Hamsterarsch](https://github.com/Hamsterarsch) for the workshop use case and reports
[#10](https://github.com/heetdalsania/quire/issues/10) and
[#11](https://github.com/heetdalsania/quire/issues/11).

### Dependencies
- Updated the MCP dependency tree's `fast-uri`, `hono`, and `qs` to compatible patched versions
  addressing the advisories reported by the release audit.

## 0.1.0-beta.3 - 2026-08-30

### Positioning and Markdown fidelity
- Reframed Quire around its local, git-native source of truth and accountable AI-agent workflow
  rather than a generic "Google Docs for Markdown" comparison.
- Added an automated byte-fidelity test covering YAML frontmatter, task lists, tables, fenced code,
  Mermaid, wiki-links, footnotes, raw HTML, comments, and escaped Markdown.
- Documented the distinction between editing original `.md` files in place and cloud
  import/collaborate/export workflows.
- Published a reproducible Google Docs round-trip comparison using the same fixture, recording
  both preserved semantics and source-level changes without overstating a single test.

### Onboarding and compatibility
- Added `quire --demo`, which creates a disposable three-document vault and removes it on exit.
- Added copy-paste MCP setup for Claude Code, Codex, and Cursor, including native Windows guidance.
- Added automated browser smoke coverage for Chromium, Firefox, and WebKit.
- Extended the filesystem and collaboration test matrix to Windows, alongside macOS and Linux.
- Added reproducible launch artwork: a social preview, current static screenshot, compact core demo,
  and Product Hunt thumbnail, all derived from the real application recorder.

### Reliability
- Prevented a closed document connection from incorrectly marking the newly opened document offline.
- Made disposable demo cleanup handle both interactive interrupts and automated termination.
- Retried transient Windows file-lock failures without weakening atomic Markdown writes.

## 0.1.0-beta.2 - 2026-08-29

### Trust and repository hygiene
- Made git snapshots opt-in with `--git` and restricted snapshot commits to Markdown paths Quire
  changed, preserving unrelated working-tree and staged changes.
- Removed implicit `GITHUB_TOKEN` use; Discover now uses only anonymous public GitHub endpoints.
- Documented every filesystem, network, code-execution, agent, sharing, and install-time permission.
- Removed internal agent, planning, business, marketing, deployment, and product-strategy documents
  from the public repository tree.
- Replaced the demo with a current recording generated from the real application.

## 0.1.0-beta.1 - 2026-08-28

First release. Point Quire at a folder of Markdown and it becomes a live multiplayer
workspace where AI agents are collaborators you can watch, not processes that rewrite your
files behind your back.

### Release readiness
- Added deterministic polling for watcher-based tests and immediate WebSocket termination
  during room teardown, eliminating platform-specific hangs without changing production
  watcher behavior.
- Added `quire --version` and expanded the publishability check to verify executable bits,
  version output, licence and binary metadata, bundle startup, shebangs, and dependency closure.
- Split the editor, collaboration runtime, and Markdown parser into stable browser chunks;
  Mermaid remains lazy-loaded only when a document contains a diagram.
- Reconciled security, licensing, package, release, and launch documentation with the code
  that is actually shipped.
- Added grouped monthly Dependabot updates for npm dependencies and GitHub Actions.
- Updated GitHub's checkout and Node setup actions to their Node 24-based major releases.
- Upgraded the test runner to patched Vitest 4.1 releases; both the complete and
  production-only npm dependency audits report zero known vulnerabilities.

### Editing
- Real-time co-editing over plain `.md` files, with the filesystem as the source of truth.
  External edits — another editor, `git pull` — merge as CRDT deltas rather than overwrites.
- Presence, remote cursors, offline editing via IndexedDB, and reconnection.
- Comments anchored to text ranges that survive concurrent edits; threads whose anchor is
  deleted are flagged rather than dropped.
- Suggesting mode for people, and an enforced comment-only role for reviewers.
- Wiki-links with backlinks, ripgrep-backed search, Mermaid, git snapshots.

### Agents
- MCP endpoint with 17 tools. Agents join the same CRDT session as humans: visible cursor,
  attributed spans, separately revertable work.
- Agent leashes — insert and delete budgets, propose-only, read-only, sections locked by
  heading — enforced where writes land rather than requested in a prompt.
- Politeness: an agent yields to a human working in the same passage, turning its edit into
  a suggestion instead of typing over them.
- Provenance: every span records who, which model, which tool, and the instruction behind
  it. `why_does_this_exist` answers that for any passage.

### Sharing
- Capability links with view / comment / edit roles, all enforced server-side.
- Review requests: a link carrying a brief, openable with no account and no install.
- Provenance receipts: a self-contained page reporting what a document is made of, with the
  replay embedded.

### Discover
- A curated index of widely-used Markdown, plus live GitHub search. The registry is an
  index, not a host: files are fetched from their own repositories, with provenance
  recorded and drift from upstream tracked in `quire.lock`.

### Appearance
- Sixteen themes, including both classics and published palettes used at their real values.
- Text-bearing roles are contrast-corrected per theme at runtime: published palettes are
  built for syntax highlighting, where the lowest greys are comments nobody reads, and
  mapping them straight onto prose left secondary text illegible in most of them.
- Typography controls for prose and editor faces, size, leading and measure, plus a focus
  mode. All display-only — none of it changes a byte of the file.

### Notable defaults
- Binds `127.0.0.1`, refuses cross-origin requests, no telemetry, no accounts.
- Edit history is **off** (`--history`): retaining it makes state grow with edit volume.
- Code execution is **off** (`--allow-exec`) and refused whenever the server is not on
  loopback.
- Collaboration state persists in `.quire/state/` so it survives a restart.
