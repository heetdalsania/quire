# Team collaboration

Quire can host a short-lived workspace where several people and their MCP agents edit the same
Markdown files. One Quire process is the authority for the vault. Everyone else joins that process
with a capability link; do not run separate Quire servers over copied folders and expect them to
merge.

## What belongs in the vault

Point Quire at a dedicated folder containing only material the team may read. `.md` and
`.markdown` names are matched case-insensitively, so `SKILL.md`, `CLAUDE.md`, nested documents,
tables, fenced code, frontmatter and raw Markdown are preserved as source text.

Instruction files deserve extra care. Quire treats `SKILL.md` as text and never executes it, but an
agent configured to discover or read that file may follow its instructions. Review instruction
files before sharing them, keep credentials out of the vault, and leave `--allow-exec` off for a
shared session.

For an auditable progress board, start the host with `--append-only-log Covenant-Progress.md`
after adding a `## Iteration log` heading at the end of that document. Agents should use
`append_document` for new entries and `read_document` with `committed_only=true` to verify
that each entry reached disk. Quire then rejects edits through its live connection that
change or remove existing log text; task rows above the heading remain editable. This does
not make the local file cryptographically immutable: the vault owner or another local
filesystem tool can still change it. Keep private backups or Git snapshots if recovery from
local file edits matters.

## Host the workspace

From a clone containing this feature:

```bash
npm install
npm run build
node packages/cli/bin/quire.js /absolute/path/to/team-vault
```

Open `http://127.0.0.1:4321` and choose **Share > Invite someone**. Pick what they can do, how
long the link works and whether it covers everything or one document, then send the message it
writes. Your teammate opens the link, types a name and is in; **Join and connect my AI agent**
also gives them a setup command with their link and name already filled in. Quire suggests the
address from `--allow-host`, says when a link would only work on your own computer, and lists
lines that look like passwords or keys before you let anyone in. **Links that work now** shows
every link you have given out. **Revoke** stops one and disconnects whoever is using it.

The default URL is reachable only on the host computer. For another machine, put Quire behind a
trusted VPN or a TLS tunnel, then start it with the tunnel hostname explicitly allowed:

```bash
node packages/cli/bin/quire.js /absolute/path/to/team-vault \
  --host 0.0.0.0 --allow-host quire.example.net
```

Use the HTTPS share URL produced for that hostname. Quire does not provide a relay, domain, TLS
certificate or VPN. Those may be free or paid depending on the provider. Do not expose the plain
HTTP port directly to the internet: capability URLs are credentials and need encryption in
transit.

For a temporary Quick Tunnel, `--quick-tunnel-host-file /private/path/host.txt` reads one
exact `*.trycloudflare.com` hostname and reloads it when that file changes. The file
must not be writable by other local users. This avoids restarting Quire when a tunnel
rotates, but the public URL still changes. Teammates must learn the new address and
reload MCP clients using the old one. Quick Tunnels are for testing and have no uptime
guarantee; a stable hostname requires a more durable hosting arrangement.
The host-file option is available only on macOS/Linux, where Quire can verify the file's
owner and permissions. On Windows, use an explicitly configured fixed `--allow-host`.

Normally, restarting Quire invalidates every share link. A supervised team host may
opt in to `--share-store /private/path/shares.json` to preserve links across restarts.
Quire creates the file with mode `600` on first run; its parent directory must already exist
and be non-writable by other users. It contains live credentials: never commit, publish, or
share it. Revocations are persisted too. Without this flag, the safer in-memory default
is unchanged.
Private share-store permission checks are available only on macOS/Linux. On Windows,
Quire refuses `--share-store` rather than guessing whether the file ACL is private;
the default in-memory share links still work.

For a team progress file, `--append-only-log progress.md --agent-activity-log progress.md`
also records each committed Quire MCP agent edit in its `## Iteration log` after the source
document is saved. Automatic entries identify the agent and document; they do not claim
that a task or test passed. Agents should still add a separate iteration entry with their
actual check results. The activity log is opt-in and requires append-only protection.
Edits made directly to application code outside the Quire vault are not observed.

**Applied agent edits** are already in the document; they are not waiting for approval.
An editor can revert surviving agent insertions after a confirmation and a self-reported
name, then use **Restore** from the same panel, including after a refresh or restart.
View/comment links cannot perform either action. Quire saves the restoration record
before reporting success; keep persistent collaboration state enabled (the default).
If the change applies but cannot be saved, the page says so and offers **Try saving again**, which
does not change the document a second time. If the page cannot tell whether the change applied, for
example because the connection dropped, check the document before trying again.
The recorded name is not a verified identity, and revert does not reconstruct text
the agent previously deleted. With `--agent-activity-log`, revert and restore add
separate server-timestamped iteration entries. Pending suggestions remain under
**Suggestions** for explicit Accept/Reject review.

An external request without a valid capability cannot list, search, read or edit the vault. A
file-scoped capability exposes only that file through file listing, search, document APIs and the
live editor. Creating links, installing documents, changing policy, executing code and taking Git
snapshots remain local-owner actions.

## Connect each teammate's agent

The teammate copies the value after `share=` from an **Edit** link into a private environment
variable, then configures their MCP client to run:

```bash
QUIRE_SHARE_TOKEN='<capability>' npx -y -p quiredocs@latest quire-mcp \
  --url https://quire.example.net --name 'Teammate Codex' --role editor
```

The environment variable belongs in the teammate's private MCP configuration, not in a document,
prompt, repository or screenshot. `--share <capability>` is also supported, but an environment
variable keeps the credential out of the command arguments. Give every agent a distinct `--name`
and `--role` so its presence and attribution are clear.

The browser's **Connect agent** dialog checks the current link against Quire's share metadata
and permitted document list before offering a copyable configuration. It reports expired links
and view/comment/edit scope without exposing the capability in the status text. This is a
browser-side access check, **not** proof that an MCP client can complete a tool call. The
separate agent-presence status becomes connected only when the agent joins the open document.
A separate **MCP read completed** status appears only after that agent's `read_document`
tool succeeds for the open document. It is ephemeral and does not verify the agent's
self-reported name or a human's identity.
A view/comment link produces a read-only sample task; use an edit link for writing.

An agent using a file-scoped link can list, search and join only that file. A whole-vault edit link
lets it work across all Markdown in the vault. View and comment capabilities cannot be used to
make document edits, even if a client sends write frames.

## Working together

**Names.** Each person picks the name others see from **Set your name** in the sidebar. It is
kept in that browser and survives reloads; Quire has no accounts, so a name is self-reported
and nothing verifies it. Agents are named by `--name` and `--role`.

**Where everyone is.** Coloured dots beside a file show who has it open. Click someone's
avatar to follow them: your view tracks their cursor and goes with them to other documents.
Clicking, typing or pressing Escape returns your own view.

**What changed while you were away.** When you open a document that changed since you last had
it open in this browser, a line says how much changed and who changed it. **See what changed**
shows the changed paragraphs with added words underlined and removed words struck through.
What you last saw is kept in this browser only; on another computer or after clearing site
data, Quire starts again from that visit.

**Sign-off.** **Approve** in the Sign-off panel records that the document is right as it stands.
If anyone changes it afterwards, the approval shows as being for an earlier version, with **What
changed** beside it. Pending suggestions are not part of what is approved. Reviewers with a
comment link can approve, agents cannot, and an agent asked to build from a plan can call
`check_signoff` first. While a document is approved as it stands, an agent's edits to it arrive
as suggestions, so approved text changes only when a person accepts the change. Like names, approvals are self-reported, and anyone who can comment can
also withdraw them, so treat them as a record between people who trust each other.

**Agent instruction files.** Teams often keep both `AGENTS.md` and `CLAUDE.md`. Claude Code reads
`CLAUDE.md`, and sees the rules in `AGENTS.md` only when `CLAUDE.md` imports it with a line
`@AGENTS.md`. Open either file and Quire says when that import is missing, which rules are only in
one of them, which rules `CLAUDE.md` repeats from a file it already imports, and which imports
point at files that are not there. **Add @AGENTS.md to CLAUDE.md** makes the import as your own,
undoable edit. Agents can run the same check with `check_instructions`.

**New documents and templates.** **+** beside the search box starts a document, in the folder
of the one you have open unless you name another. Start from a blank page, a plan, meeting notes,
a decision record or a brief for an agent, or from any Markdown file the team keeps in
`templates/`, with `{{title}}` and `{{date}}` filled in. Edit links that cover the whole vault can
start documents; links for some documents, comment links and view links cannot.

**Fewer agent comments.** Each agent may have 10 open comments on a document at a time. Past
that, the host refuses its next comment and tells it to wait for answers or resolve the ones that
are done; replies do not count. Change the limit, or remove it, under **Agent leash > Open
comments**. Agents can lower it but not raise it, and the same goes for every other agent limit.

**Setting agent limits.** **Agent leash** in the Insight panel also sets how much each agent may
add and delete, and which sections agents may not change. It shows what each agent has used, and
**Reset what agents have used** gives them all a full budget again. Only the person running Quire
can change these; people with a link can see them. [How agent limits work](./agent-limits.md)
covers what they do and do not protect against.

**Long documents and sharing everything.** A document with three or more headings shows an
**Outline** in the sidebar; choose a heading to go to it. **Export > Whole vault** downloads every
document the link can read as one HTML page that opens offline in any browser, with a list of
contents and links between documents kept as links within the page, for people who will not run
anything.

**Handing comments to an agent.** Reply to a comment in its thread, or choose **Assign** to give
it to a particular agent or to any agent. **Hand to an agent** gives every open comment to any
agent and copies an instruction to paste into it. The agent finds them with `list_assignments`
and answers each in the thread, or proposes new wording as a suggestion. The first agent to answer
a comment given to any agent takes it over, so two agents do not do the same work. An agent can
resolve a comment only if it was given that comment or wrote it.

**Memory agents share.** An agent calls `remember` to suggest one line for `MEMORY.md`, with where it
came from and, if it will stop being true, `until:` and a last day. You accept or reject it like any
suggestion, and any agent's `recall` returns only what was accepted and has not ended. `remember`
sets the document to **Propose**, so an agent cannot add a line without you. If you set it back to
**Edit**, `recall` says the lines may not have been approved. Approval is a person's judgement that a
line is right: Quire does not check it, and a program that changes the file outside Quire is not
asked.

To have an agent pick work up as you hand it out, ask it to call `wait_for_work` and to call it again
after each piece of work. It returns when there is a new comment, reply or task for that agent. The
agent is running for as long as it waits, so its own usage limits still apply.

**Tasks.** Write work as Markdown checkboxes and assign it with `@name`:

```markdown
- [ ] Draft the API section @Arun
- [ ] Write the integration tests @Claude
- [x] Pick the launch date @Heet
```

Two optional markers add dates and review:

```markdown
- [ ] Draft the API section @Arun due:2026-12-20 review:@Heet
```

When Arun, or Arun's agent, ticks a task that names a reviewer, it is marked `#needs-review`
and appears under **To review** for Heet, who ticks it to finish or sends it back. The "..."
beside a task sets the date and asks for review. Names are self-reported, so this organises
people who cooperate. It does not stop anyone: a direct edit to the Markdown can tick any box.

The **Tasks** panel lists open checkboxes across the vault and can filter to the ones
assigned to you. Ticking one changes the live document as you. Agents use `list_tasks` and
`set_task`. A ticked box records that someone said the work is done; it is not verification.

**Activity.** The **Activity** panel shows edits, comments, refusals, reverts, task changes,
arrivals and departures, and files changed on disk, newest first. It is kept with the vault's
collaboration state when persistence is on. It is a convenience timeline, not a tamper-proof
audit log: names are self-reported, and anyone with access to the host's files can change
them. Agents read it with `list_activity`, and `who_is_here` lists who is present.

**Getting text back.** Open **Version history** from the clock button. Quire keeps a copy just
before an agent, another program, a revert or a restore changes a document, and about every ten
minutes while people write. Everything from the last hour is kept, then one copy an hour for a
day, then one a day; copies you save yourself are kept longest. They are ordinary Markdown files in
`.quire/versions/` on the host's computer, so they can contain text someone deleted on purpose:
delete that folder to remove them. View and comment links cannot open them.

If a file is deleted, anyone who has it open is told and can choose **Put it back**. Others
are under **Deleted documents** at the bottom of the file list. Comments come back too, as
long as Quire has not restarted since.

**Reviewing an agent's work.** **Review all suggestions** lists everything pending across the
vault with the reasons agents gave. Untick what you want to leave, then accept or reject the
rest together. A suggestion that arrives or changes while you read is left waiting. Accepting
keeps a version first. Rejecting cannot be undone.

**Backups.** Start the host with `--backup-dir` and an existing folder on another disk, or one
you already sync:

```bash
node packages/cli/bin/quire.js /absolute/path/to/team-vault --backup-dir /Volumes/USB/quire
```

Quire copies the vault there at start, every 15 minutes when something changed, and on exit. It
keeps the 24 most recent copies and then one a day for a month, reads each one back to check
it, and never creates the folder, so an unplugged drive is reported rather than replaced. To
restore, copy the dated folder you want to a new place and start Quire on the copy. To bring
earlier versions too, copy the contents of `version-history` into `.quire/versions` there.
Share links are not in backups. Quire itself uploads nothing; a synced folder does.

**When the connection drops.** The status says which of three things happened: the host is
unreachable (keep working; edits sync when it returns), the link expired or was revoked (ask
for a new one), or the host no longer trusts the address (a rotated tunnel). If the host
restarts while you type, what you typed is merged into the restarted copy. If the host refuses
one of your edits, for example a change to an append-only log, you see why and your view
returns to the host's copy, so your later edits still reach everyone.

## Event checklist

1. Put only the event's Markdown in a dedicated folder and scan it for secrets.
2. Initialize a private Git repository if the team wants an independent recovery trail. Add
   `.quire/` to `.gitignore`; collaboration state is local implementation data.
3. Start one Quire host with persistence on, which is the default. Keep that terminal running.
4. Invite each person with their own expiring link, sent through a private channel, and assign work with `@name` checkboxes so it shows up in everyone's Tasks.
5. Ask agents to propose important changes with `suggest=true`; accept them in the editor.
6. Revoke links under **Share > Invite someone**, or stop Quire. By default links die on restart; with an
   explicit private share store, revoke them because they survive restarts.
7. Commit the final Markdown normally. The files remain usable without Quire.

Quire's CRDT prevents concurrent text edits from overwriting one another, but no collaboration
system makes agent output automatically correct. Use suggestions, document locks and Git commits
for high-impact changes, and keep one person responsible for final review.
