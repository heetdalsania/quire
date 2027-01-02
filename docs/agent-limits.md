# How agent limits work

## The problem

An instruction in a prompt is advice. An agent can forget it, misread it or loop past it, and the
person who wrote it finds out from the file. Quire puts the limits in the document instead, and the
host checks every change an agent sends before applying it. It does not matter which tool or client
the change came from.

Set the limits under **Agent leash** in the Insight panel. They are saved with the document.

## How a change is checked

Agents and browsers send Yjs updates. An update from a connection that declared itself an agent goes
through these steps in `packages/server/src/room.ts`, and the first refusal ends it:

1. Would it approve a document, loosen a limit, or open too many comments?
2. If the document has a rule about its content, the host applies the update to a copy and compares
   before and after. Propose-only means the text without pending suggestions, which is what the file
   holds, must be the same. A locked section must keep its text, marks, heading and end. The other
   two rules are the contract below.
3. Does it fit what is left of the agent's budgets? Only changes new to the document count.

Then it is applied, sent to everyone and saved. A refused update changes nothing, costs nothing, and
the agent is told why. An update that cannot be read, or that builds on one the host does not have,
is refused in step 2: Yjs would otherwise hold it and apply it later, when nobody is checking.

Judging the result, not the request, is what makes this hold for any client. A copy costs time on a
large document, so it is skipped in edit mode with no such rule set.

## Contracts

A contract says what an edit may change and what has to be there afterwards. It has two parts, and
either can be used alone:

- **Only some sections.** Agents may change the sections you tick. Everything else, including where
  those sections begin and end, must come out as it went in.
- **Keep.** Numbers, links, quotes or code that are already in the document must still be there, in
  the same order. An agent can reword around them and add more.

Keeping is judged twice when suggestions are pending: on the file, and on what the file would be if
every suggestion were accepted. Order counts because swapping two figures keeps both and makes both
wrong, so moving a paragraph that holds a kept item is refused too.

These are found by how they are written: digits with their sign, currency and percent mark, link
targets, text in double quotation marks or a block quote, and code in backticks or a fenced block.
List numbering is ignored.

Without a contract, nothing is refused, but when an agent's edit changes or removes one of these,
Activity says which.

## Several agents at once

Merging stops two agents overwriting each other. It does not stop them doing the same work twice. An
agent can call `claim_section` before a longer piece of work. Until it calls `release_section` or its
time runs out, 15 minutes unless it asks for up to 120, the host refuses other agents' edits and
suggestions in that section and under it. People are never kept out, and the person running Quire
can end a claim in the Insight panel. An agent holds at most five sections in a document. Claims are
kept in memory, so restarting Quire ends them.

An agent works from what it last read. When `edit_document` changes a section that someone else has
changed since then, the edit still goes in, because the exact words it replaces are there, and the
reply tells the agent to read the document again.

## The rules

Each rule names the test that proves it. `quire --check-tests .` fails if one of them is gone.

| Rule | Enforced by | Proved by |
|---|---|---|
| Read-only: agents change nothing | Host | `packages/server/test/agent-limits.test.ts`: "takes no edit, suggestion or comment from an agent in read-only mode" |
| Propose-only: agents can only suggest, and cannot accept | Host | `packages/server/test/agent-limits.test.ts`: "takes only suggestions in propose mode, whatever client sent the edit" |
| Locked sections do not change, by edit or suggestion | Host | `packages/server/test/agent-limits.test.ts`: "keeps agents out of locked sections, and people free to edit them" |
| A lock covers the smaller headings under it | Host | `packages/bridge/test/policy.test.ts`: "covers smaller headings and stops at one of the same or a higher level" |
| Only the chosen sections change, by edit or suggestion | Host | `packages/server/test/agent-limits.test.ts`: "keeps everything outside the sections agents may change" |
| What must be kept is still there, in order | Host | `packages/server/test/agent-limits.test.ts`: "does not let an agent lose what it must keep" |
| A contract that cannot be read stops agents | Host | `packages/server/test/agent-limits.test.ts`: "cannot be relaxed by an agent, or broken with something unreadable" |
| One agent's claimed section is closed to the others | Host | `packages/mcp/test/claims.test.ts`: "keeps another agent out of a claimed section until it is released, and never a person" |
| Edits sent out of order are judged too | Host | `packages/server/test/agent-limits.test.ts`: "cannot be got round by sending edits out of order" |
| Budgets do not restart when an agent reconnects | Host | `packages/server/test/agent-limits.test.ts`: "are not renewed by reconnecting" |
| Each agent has its own budget in each document | Host | `packages/server/test/agent-limits.test.ts`: "belong to one agent on one document" |
| Open comments per agent are limited | Host | `packages/server/test/agent-limits.test.ts`: "stops an agent at the open comment limit, and lets it carry on once some are answered" |
| Agents can tighten limits, never relax them | Host | `packages/server/test/agent-limits.test.ts`: "lets an agent tighten its limits but never relax them" |
| Agents cannot sign off a document | Host | `packages/server/test/signoff.test.ts`: "refuses an agent's approval, and a view link's" |
| Only the person running Quire sets limits by hand | Host | `packages/server/test/policy-api.test.ts`: "is for the owner, not for someone with a link" |
| A refused replacement leaves the old text | MCP tools send one update | `packages/mcp/test/agent-limits.test.ts`: "keeps the original text when a replacement is refused" |
| In a signed-off document, agent edits become suggestions | MCP tools only | `packages/mcp/test/agent-limits.test.ts`: "suggests a task change on a signed-off document" |

## What this does not protect against

- **Someone hostile with an edit link.** A connection says whether it is an agent. One that does not
  is treated as a person. An agent that changes its ID gets a new budget, and
  one that uses another's ID gets its claims. The link is the lock.
- **Changes outside Quire.** An agent with access to the folder can edit the file directly. Quire
  merges that like any change on disk.
- **People.** Anyone who can edit may change a locked section, or accept a suggestion made in error.
- **Bad work within the limits.** The limits bound what an agent changes, not whether it is right.
  "Rose 25%" can become "fell 25%" with every number kept.
- **A restart.** Budgets are kept in memory, so restarting Quire starts them again.

## Alternatives considered

- **Checking in each tool.** This is what Quire did. Each new tool had to remember every rule, two did
  not, and other clients were never checked. The tools still look first, to offer a suggestion
  instead of a refusal, but nothing depends on it.
- **Working out from the update alone what it would do.** Cheaper than a copy, but an update names
  positions by neighbouring edits, and its effect depends on what the document already holds.
- **Applying the change and undoing it if it breaks a rule.** Everyone connected would see it, and it
  could reach the disk.
- **Saving budgets in the document.** They would survive a restart, but every edit would then write
  another change, and any client could alter the count.
