import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHash, randomBytes } from "node:crypto";
import { type ActivityEvent, type WorkItem, type Claim, type VaultTask, changeTask, checkInstructions, isInstructionFile, isDay, locateTask, stateWhenFinished, writeTask } from "@quire/server";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  ATTR_RUN,
  type Author,
  authorOrigin,
  ANY_AGENT,
  brokenContract,
  CommentStore,
  type CommentThread,
  isAssignedTo,
  SignoffStore,
  committedText,
  committedToFull,
  insertAttributed,
  headingName,
  isRangeLocked,
  KEPT_KINDS,
  type KeptKind,
  lockedMessage,
  minutesLeft,
  knownAuthors,
  pendingSuggestions,
  proposeDelete,
  loosenedBy,
  readPolicy,
  runAt,
  sections,
  spans,
  summarise,
  writePolicy,
} from "@quire/bridge";
import { matching, MEMORY_FILE, MEMORY_HEADING, memoryLine, sameFact, withoutEnded } from "./memory.js";
import { AgentSession } from "./session.js";

export interface McpOptions {
  /** Base URL of the running Quire server. */
  serverUrl: string;
  agentName: string;
  agentColor: string;
  /** Model identifier recorded in provenance, e.g. "claude-opus-5". */
  model?: string;
  /**
   * A role this agent plays, e.g. "editor" or "fact-checker". Several agents can hold a
   * document at once; the role is what makes their cursors and spans legible.
   */
  role?: string;
  /** Defer to a human whose cursor is inside the range being edited. */
  polite?: boolean;
  /** Capability token from a Quire share link. Required when connecting remotely. */
  shareToken?: string;
}

/** Filled in from the published package's version when the release is bundled. */
declare const __QUIRE_VERSION__: string | undefined;
const VERSION = typeof __QUIRE_VERSION__ === "string" ? __QUIRE_VERSION__ : "0.0.0-development";

const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });
const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

/** Two agents proposing in the same millisecond must not end up sharing one suggestion. */
const newSuggestionId = (): string => `s_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;

/**
 * An id from the agent's name.
 *
 * Everything outside ASCII becomes a dash, so the agents of two people whose names are written
 * in other scripts would share an id, and with it each other's credit. Those get a suffix.
 */
export function agentId(name: string, role?: string): string {
  const full = role ? `${name} ${role}` : name;
  const suffix = /[^\x00-\x7f]/.test(full) ? `-${createHash("sha256").update(full).digest("hex").slice(0, 6)}` : "";
  return `agent-${name.toLowerCase().replace(/\W+/g, "-")}${role ? `-${role}` : ""}${suffix}`;
}

export async function createQuireMcpServer(options: McpOptions): Promise<McpServer> {
  const author: Author = {
    id: agentId(options.agentName, options.role),
    name: options.role ? `${options.agentName} (${options.role})` : options.agentName,
    color: options.agentColor,
    kind: "agent",
  };
  const model = options.model ?? null;

  /**
   * The politeness protocol.
   *
   * Nothing else that edits files can do this: it needs to see where a person's cursor is,
   * live. Rather than colliding with someone mid-sentence, an edit inside their working
   * range becomes a suggestion they can take or leave.
   */
  const yieldToHuman = (
    session: AgentSession,
    from: number,
    to: number,
  ): { defer: boolean; who?: string } => {
    if (options.polite === false) return { defer: false };
    const near = session.humanCursors().find((c) => c.index >= from - 120 && c.index <= to + 120);
    return near ? { defer: true, who: near.name } : { defer: false };
  };

  /**
   * How a change to the text may be made: refused, applied, or only suggested and why.
   *
   * Every tool that writes text asks here, so none of them can forget a rule. The host checks
   * the same limits again; asking first is what turns a refusal into a suggestion.
   */
  const howToWrite = (
    session: AgentSession,
    change: { from: number; to: number; text: string; suggest?: boolean | undefined; yields?: boolean },
  ): { refused: string } | { refused: null; suggestion?: string; because?: string } => {
    const { from, to } = change;
    const policy = readPolicy(session.doc);
    if (policy.mode === "read-only") return { refused: "This document is read-only for agents." };

    const current = session.text.toString();
    const locked = isRangeLocked(current, policy.lockedSections, from, to)?.heading;
    const broken = locked ? lockedMessage(locked) : brokenContract(current, current.slice(0, from) + change.text + current.slice(to), policy);
    if (broken) return { refused: broken };

    const suggestion = newSuggestionId();
    const near = change.yields ? yieldToHuman(session, from, to) : { defer: false };
    if (near.defer) {
      return { refused: null, suggestion, because: `${near.who} is working right there, so this went in as suggestion ${suggestion} rather than editing over them.` };
    }
    if (change.suggest) return { refused: null, suggestion };
    if (policy.mode === "propose") {
      return { refused: null, suggestion, because: `Agents can only propose changes to ${session.path}, so this went in as suggestion ${suggestion} for a person to accept. The file on disk is unchanged.` };
    }
    const approvedBy = approvers(session);
    if (approvedBy) {
      return { refused: null, suggestion, because: `${session.path} is signed off by ${approvedBy}, so this went in as suggestion ${suggestion} for a person to accept rather than changing the approved text.` };
    }
    return { refused: null };
  };

  const sessions = new Map<string, AgentSession>();
  /** Each section as this agent last saw it, by document. */
  const seen = new Map<string, Map<string, string>>();

  const bySection = (markdown: string): Map<string, string> => {
    const found = sections(markdown);
    const out = new Map([["", markdown.slice(0, found[0]?.from ?? markdown.length)]]);
    for (const { heading, from, to } of found) {
      let key = headingName(heading);
      while (out.has(key)) key += " again";
      out.set(key, markdown.slice(from, to));
    }
    return out;
  };

  /**
   * Whether the text around an edit had changed since this agent read it.
   *
   * The exact words it replaces are still there, or the edit would have failed. What they now
   * sit beside may say something else, and an agent works from what it remembers.
   */
  const changedSinceRead = (path: string, before: string, after: string): string => {
    const known = seen.get(path);
    if (!known) return "";
    const was = bySection(before);
    const stale: string[] = [];
    for (const [key, text] of bySection(after)) {
      if (was.get(key) === text) continue;
      if (known.has(key) && known.get(key) !== was.get(key)) stale.push(key);
      known.set(key, text);
    }
    if (stale.length === 0) return "";
    const name = sections(after).find((s) => headingName(s.heading) === stale[0])?.heading;
    return ` ${name ? `"${name}"` : "The start of the document"} had changed since you read it. Read the document again and check that your edit still fits.`;
  };

  /**
   * Make a change the host judges as one update.
   *
   * The host accepts or refuses whole updates, and each Yjs transaction sends its own. A
   * replacement sent as a deletion and then an insertion can have only its deletion accepted,
   * which loses the words it was meant to replace. Nested transactions join the outer one.
   * Returns a warning for the agent if what it changed was not as it last read it.
   */
  const atomically = (session: AgentSession, change: () => void): string => {
    const before = session.text.toString();
    session.doc.transact(change, authorOrigin(author.id));
    return changedSinceRead(session.path, before, session.text.toString());
  };

  /**
   * Join a document's live session, reusing an existing one.
   *
   * `mustExist` is the default: joining an unknown path would otherwise mint an empty
   * document, and an agent that typos a filename would silently create a new one rather
   * than reporting that it could not find the file.
   */
  const join = async (path: string, mustExist = true): Promise<AgentSession> => {
    if (mustExist && !sessions.has(path)) {
      const files = await listFiles();
      if (!files.includes(path)) {
        throw new Error(
          `No document at ${path}. Existing documents: ${files.slice(0, 20).join(", ") || "(none)"}`,
        );
      }
    }
    let session = sessions.get(path);
    // Reading from a connection that died quietly returns old text as if it were current.
    if (session?.usable) await session.confirm().catch(() => {});
    if (session && !session.usable) {
      // A dropped connection or a refused update leaves this copy out of step with the
      // host. Rejoining from scratch is what keeps a restart from doubling the document.
      session.close();
      sessions.delete(path);
      session = undefined;
    }
    if (!session) {
      session = new AgentSession(options.serverUrl, path, author, options.shareToken);
      await session.connect(8000, !mustExist);
      sessions.set(path, session);
    }
    return session;
  };

  /**
   * Surface anything the server refused.
   *
   * The leash drops updates rather than rejecting them at the protocol level, so a tool
   * that does not check will happily report success for a write that never landed. That
   * is the worst kind of failure: the agent proceeds believing the document changed.
   */
  const refusals = async (session: AgentSession): Promise<string | null> => {
    try {
      await session.confirm();
    } catch (error) {
      return (error as Error).message;
    }
    const notices = session.notices.splice(0);
    // What this agent remembers now includes an edit that did not land.
    if (notices.length > 0) seen.delete(session.path);
    // One refused edit can be refused twice, once per update it took; say it once.
    return notices.length > 0 ? [...new Set(notices)].join(" ") : null;
  };

  /** Wrap a handler so a thrown error becomes a tool error rather than a transport fault. */
  const guard =
    <A>(fn: (args: A) => Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>) =>
    async (args: A) => {
      try {
        return await fn(args);
      } catch (error) {
        return fail((error as Error).message);
      }
    };

  const listFiles = async (): Promise<string[]> => {
    const url = new URL("/api/files", options.serverUrl);
    if (options.shareToken) url.searchParams.set("share", options.shareToken);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Quire server returned ${res.status}`);
    return ((await res.json()) as { files: string[] }).files;
  };

  const api = async <T>(path: string, params: Record<string, string | undefined> = {}): Promise<T> => {
    const url = new URL(path, options.serverUrl);
    for (const [key, value] of Object.entries(params)) if (value) url.searchParams.set(key, value);
    if (options.shareToken) url.searchParams.set("share", options.shareToken);
    const res = await fetch(url);
    const body = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new Error(body.error ?? `Quire host returned ${res.status}`);
    return body;
  };

  const post = async <T>(path: string, body: Record<string, unknown>): Promise<T> => {
    const url = new URL(path, options.serverUrl);
    if (options.shareToken) url.searchParams.set("share", options.shareToken);
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const answer = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new Error(answer.error ?? `Quire host returned ${res.status}`);
    return answer;
  };

  const server = new McpServer({ name: "quire", version: VERSION });

  server.registerTool(
    "list_documents",
    {
      title: "List documents",
      description: "List every Markdown document in the Quire vault.",
      inputSchema: {},
    },
    async () => {
      const files = await listFiles();
      return ok(files.length ? files.join("\n") : "(vault is empty)");
    },
  );

  server.registerTool(
    "read_document",
    {
      title: "Read document",
      description:
        "Read a document's current text. By default this includes any pending suggestions " +
        "so that character offsets match what edit_document expects.",
      inputSchema: {
        path: z.string().describe("Vault-relative path, e.g. specs/api.md"),
        committed_only: z
          .boolean()
          .optional()
          .describe("Return only text that has been accepted onto disk."),
      },
    },
    guard(async ({ path, committed_only }: { path: string; committed_only?: boolean | undefined }) => {
      const session = await join(path);
      const content = committed_only ? committedText(session.text) : session.text.toString();
      session.markReadSucceeded();
      seen.set(path, bySection(session.text.toString()));
      return ok(content);
    }),
  );

  server.registerTool(
    "edit_document",
    {
      title: "Edit document",
      description:
        "Replace an exact string in a document, live, in the same session as any human " +
        "editors. The edit is attributed to this agent and is separately undoable. With " +
        "suggest=true the change is proposed rather than applied: it becomes visible in " +
        "the editor for a human to accept or reject, and does NOT reach the file on disk " +
        "until accepted. A signed-off or propose-only document only takes suggestions.",
      inputSchema: {
        path: z.string(),
        old_text: z.string().describe("Exact text to replace. Must occur exactly once."),
        new_text: z.string(),
        suggest: z.boolean().optional().describe("Propose the change instead of applying it."),
        reason: z
          .string()
          .optional()
          .describe("Why this edit is being made. Recorded with the span so a reader can ask later."),
      },
    },
    guard(async ({ path, old_text, new_text, suggest, reason }: { path: string; old_text: string; new_text: string; suggest?: boolean | undefined; reason?: string | undefined }) => {
      const session = await join(path);
      const current = session.text.toString();

      const first = current.indexOf(old_text);
      if (first === -1) return fail(`old_text not found in ${path}`);
      if (current.indexOf(old_text, first + 1) !== -1) {
        return fail(`old_text occurs more than once in ${path}; include more context`);
      }

      const how = howToWrite(session, { from: first, to: first + old_text.length, text: new_text, suggest, yields: true });
      if (how.refused !== null) return fail(how.refused);
      const suggestionId = how.suggestion;

      session.announce({ anchor: first, head: first + old_text.length });
      const stale = atomically(session, () => {
        const runId = session.beginRun("edit_document", reason ?? null, model);
        if (suggestionId) {
          // Show both sides: the removal is proposed, the replacement sits beside it.
          if (old_text.length > 0) {
            proposeDelete(session.text, first, first + old_text.length, author, suggestionId);
          }
          insertAttributed(session.text, first + old_text.length, new_text, author, {
            suggestion: suggestionId,
            run: runId,
          });
        } else {
          session.text.delete(first, old_text.length);
          insertAttributed(session.text, first, new_text, author, { run: runId });
        }
      });

      await session.settle();
      const refused = await refusals(session);
      if (refused) return fail(refused);

      if (how.because) return ok(how.because + stale);
      return ok(
        (suggestionId
          ? `Proposed change to ${path} as suggestion ${suggestionId}. It is visible in the editor and awaiting review; the file on disk is unchanged.`
          : `Applied edit to ${path}. Visible live to every connected editor and written to disk.`) + stale,
      );
    }),
  );

  server.registerTool(
    "append_document",
    {
      title: "Append to document",
      description: "Append text to the end of a document, attributed to this agent. On a signed-off or propose-only document this becomes a suggestion.",
      inputSchema: {
        path: z.string(),
        text: z.string(),
        suggest: z.boolean().optional(),
      },
    },
    guard(async ({ path, text, suggest }: { path: string; text: string; suggest?: boolean | undefined }) => {
      const session = await join(path);
      const at = session.text.length;
      const how = howToWrite(session, { from: at, to: at, text, suggest });
      if (how.refused !== null) return fail(how.refused);
      session.announce({ anchor: at, head: at });
      insertAttributed(session.text, at, text, author, { suggestion: how.suggestion });
      await session.settle();
      const refused = await refusals(session);
      if (refused) return fail(refused);
      if (how.because) return ok(how.because);
      if (how.suggestion) return ok(`Proposed ${text.length} characters at the end of ${path} as suggestion ${how.suggestion}. The file on disk is unchanged until a person accepts it.`);
      return ok(`Appended ${text.length} characters to ${path}.`);
    }),
  );

  server.registerTool(
    "list_suggestions",
    {
      title: "List pending suggestions",
      description: "List suggestion ids in a document that are still awaiting human review.",
      inputSchema: { path: z.string() },
    },
    guard(async ({ path }: { path: string }) => {
      const session = await join(path);
      const ids = pendingSuggestions(session.text);
      if (ids.length === 0) return ok("No pending suggestions.");
      const detail = ids.map((id) => {
        const inserted = spans(session.text)
          .filter((s) => s.suggestInsert === id)
          .map((s) => session.text.toString().slice(s.from, s.to))
          .join("");
        const removed = spans(session.text)
          .filter((s) => s.suggestDelete === id)
          .map((s) => session.text.toString().slice(s.from, s.to))
          .join("");
        return `${id}\n  + ${JSON.stringify(inserted)}\n  - ${JSON.stringify(removed)}`;
      });
      return ok(detail.join("\n"));
    }),
  );

  server.registerTool(
    "list_comments",
    {
      title: "List comments",
      description:
        "List comment threads on a document, including orphaned ones, with their ids and replies. " +
        "Answer one with reply_to_comment.",
      inputSchema: {
        path: z.string(),
        include_resolved: z.boolean().optional().describe("Also list resolved threads. Default false."),
      },
    },
    guard(async ({ path, include_resolved }: { path: string; include_resolved?: boolean | undefined }) => {
      const session = await join(path);
      const threads = new CommentStore(session.doc).list().filter((t) => include_resolved || !t.resolved);
      if (threads.length === 0) return ok(include_resolved ? "No comments." : "No open comments.");
      return ok(threads.map(describeThread).join("\n\n"));
    }),
  );

  /**
   * Who has approved the document as it stands, or null.
   *
   * An approved document changes only when a person accepts the change, so an agent's edit to
   * one becomes a suggestion. Otherwise an approval would last until the first agent edit.
   */
  const approvers = (session: AgentSession): string | null => {
    const names = new SignoffStore(session.doc).list(session.text).filter((s) => s.current).map((s) => s.name);
    return names.length ? names.join(", ") : null;
  };

  /** One thread as an agent needs it: what, where, who asked, what was said since. */
  const describeThread = (t: CommentThread): string => {
    const state = [t.resolved ? "resolved" : "open", t.orphaned ? "its text was deleted" : null,
      t.assignedTo === author.id ? "assigned to you" : t.assignedTo === ANY_AGENT ? "assigned to any agent" : t.assignedTo ? "assigned to another agent" : null]
      .filter(Boolean).join(", ");
    const lines = [`${t.id} [${state}] ${t.authorName} on ${JSON.stringify(t.quote)}: ${t.body}`];
    for (const reply of t.replies) lines.push(`  reply from ${reply.authorName}: ${reply.body}`);
    return lines.join("\n");
  };

  server.registerTool(
    "reply_to_comment",
    {
      title: "Reply to a comment",
      description:
        "Answer a comment thread in words: a question, a reason, or what you changed. Set resolve " +
        "to close a thread that was assigned to you once it is dealt with. To propose new text for " +
        "the commented passage instead, use answer_assignment.",
      inputSchema: {
        path: z.string(),
        thread_id: z.string(),
        body: z.string().min(1),
        resolve: z.boolean().optional(),
      },
    },
    guard(async ({ path, thread_id, body, resolve }: { path: string; thread_id: string; body: string; resolve?: boolean | undefined }) => {
      const session = await join(path);
      const comments = new CommentStore(session.doc);
      const thread = comments.list().find((t) => t.id === thread_id);
      if (!thread) return fail(`No comment ${thread_id} in ${path}`);
      // Closing someone's question is theirs to decide unless they handed it over.
      if (resolve && !isAssignedTo(thread, author.id) && thread.authorId !== author.id) {
        return fail("Only a thread assigned to you, or one you started, can be resolved by you. Reply without resolve and let the person close it.");
      }
      session.doc.transact(() => {
        if (thread.assignedTo === ANY_AGENT) comments.assign(thread_id, author.id);
        comments.reply(thread_id, body, author.id, author.name);
        if (resolve) comments.setResolved(thread_id, true);
      });
      await session.settle();
      const refused = await refusals(session);
      if (refused) return fail(refused);
      return ok(resolve ? `Replied on ${thread_id} and resolved it.` : `Replied on ${thread_id}.`);
    }),
  );

  server.registerTool(
    "check_instructions",
    {
      title: "Check agent instruction files",
      description:
        "Check AGENTS.md, CLAUDE.md and similar files in the vault: a CLAUDE.md that does not import " +
        "AGENTS.md, rules that differ between them, rules repeated in both, and @imports of missing " +
        "files. Run it after changing one of those files.",
      inputSchema: {},
    },
    guard(async () => {
      const files = await listFiles();
      const documents = [];
      for (const path of files) {
        documents.push({ path, text: isInstructionFile(path) ? committedText((await join(path)).text) : "" });
      }
      const findings = checkInstructions(documents);
      if (findings.length === 0) {
        return ok(documents.some((d) => isInstructionFile(d.path)) ? "The agent instruction files agree, and every import resolves." : "There are no agent instruction files in this vault.");
      }
      return ok(findings.map((f) => `${f.path}${f.line ? `:${f.line}` : ""} [${f.problem}] ${f.message}${f.examples?.length ? `\n  e.g. ${f.examples.join(" | ")}` : ""}`).join("\n"));
    }),
  );

  server.registerTool(
    "check_signoff",
    {
      title: "Check whether a document is signed off",
      description:
        "Say who approved a document and whether the text is still what they approved. Check this " +
        "before acting on a plan or spec. Agents cannot sign off; only a person can.",
      inputSchema: { path: z.string() },
    },
    guard(async ({ path }: { path: string }) => {
      const session = await join(path);
      const signoffs = new SignoffStore(session.doc).list(session.text);
      if (signoffs.length === 0) return ok(`No one has signed off ${path}.`);
      const lines = signoffs.map((s) => {
        const when = new Date(s.at).toISOString().slice(0, 16).replace("T", " ");
        const note = s.note ? ` Note: ${s.note}` : "";
        return s.current
          ? `${s.name} approved this text (${when} UTC).${note}`
          : `${s.name} approved an earlier version (${when} UTC). The text has changed since, so that approval no longer covers it.${note}`;
      });
      const current = signoffs.filter((s) => s.current).length;
      lines.unshift(current > 0 ? `${path} is signed off by ${current} of ${signoffs.length}.` : `${path} has changed since it was last approved.`);
      return ok(lines.join("\n"));
    }),
  );

  server.registerTool(
    "add_comment",
    {
      title: "Add a comment",
      description:
        "Attach a comment to an exact string in a document. Use this to raise a question " +
        "instead of editing when the right change is not obvious.",
      inputSchema: { path: z.string(), quote: z.string(), body: z.string() },
    },
    guard(async ({ path, quote, body }: { path: string; quote: string; body: string }) => {
      const session = await join(path);
      const at = session.text.toString().indexOf(quote);
      if (at === -1) return fail(`quote not found in ${path}`);
      new CommentStore(session.doc).add({
        text: session.text,
        from: at,
        to: at + quote.length,
        body,
        authorId: author.id,
        authorName: author.name,
      });
      await session.settle();
      const refused = await refusals(session);
      if (refused) return fail(refused);
      return ok(`Comment added to ${path}.`);
    }),
  );

  server.registerTool(
    "create_document",
    {
      title: "Create a document",
      description:
        "Create a new Markdown document in the vault. Use this deliberately: every other " +
        "tool refuses an unknown path rather than creating one by accident.",
      inputSchema: {
        path: z.string().describe("Vault-relative path ending in .md"),
        content: z.string().optional(),
      },
    },
    guard(async ({ path, content }: { path: string; content?: string | undefined }) => {
      if (!/\.(md|markdown)$/i.test(path)) return fail("Document paths must end in .md");
      const files = await listFiles();
      if (files.includes(path)) return fail(`${path} already exists`);

      const session = await join(path, false);
      insertAttributed(session.text, 0, content ?? `# ${path.replace(/\.md$/i, "")}\n\n`, author);
      await session.settle();
      const refused = await refusals(session);
      if (refused) return fail(refused);
      return ok(`Created ${path}.`);
    }),
  );


  const localDay = (): string => {
    const now = new Date();
    return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
  };

  server.registerTool(
    "remember",
    {
      title: "Suggest something to remember",
      description:
        "Suggest one fact, decision or preference for later sessions and other agents to rely on. It is " +
        "a suggestion: nobody gets it back from recall until a person accepts it. Say where it came " +
        "from, and give a last day if it will stop being true.",
      inputSchema: {
        text: z.string().max(500).describe("One line that makes sense on its own."),
        source: z.string().max(200).optional().describe("Where this is from: a document, a person, a link."),
        until: z.string().optional().describe("The last day it holds, as YYYY-MM-DD."),
        path: z.string().optional().describe(`The document to suggest it in. ${MEMORY_FILE} by default.`),
      },
    },
    guard(async ({ text, source, until, path = MEMORY_FILE }: { text: string; source?: string | undefined; until?: string | undefined; path?: string | undefined }) => {
      const line = memoryLine(text, source, until, localDay());
      const isNew = path === MEMORY_FILE && !(await listFiles()).includes(path);
      const session = await join(path, !isNew);
      if (isNew && session.text.length === 0) insertAttributed(session.text, 0, MEMORY_HEADING, author);
      const fact = sameFact(line);
      const has = (markdown: string) => markdown.split("\n").some((l) => sameFact(l) === fact);
      if (has(committedText(session.text))) return ok(`That is already remembered in ${path}.`);
      if (has(session.text.toString())) return ok(`That is already waiting for a person to accept it in ${path}.`);
      // Otherwise an agent could write a line in directly, and nothing could tell it from an approved one.
      if (readPolicy(session.doc).mode === "edit") writePolicy(session.doc, { mode: "propose" });
      const at = session.text.length;
      const gap = at > 0 && !session.text.toString().endsWith("\n") ? "\n" : "";
      const how = howToWrite(session, { from: at, to: at, text: gap + line, suggest: true });
      if (how.refused !== null) return fail(how.refused);
      atomically(session, () => {
        const run = session.beginRun("remember", source ?? null, model);
        insertAttributed(session.text, at, gap + line, author, { suggestion: how.suggestion, run });
      });
      await session.settle();
      const refused = await refusals(session);
      if (refused) return fail(refused);
      return ok(`Suggested in ${path}, and waiting for a person to accept it. Until then recall does not return it.`);
    }),
  );

  server.registerTool(
    "recall",
    {
      title: "Recall what is remembered",
      description:
        "Read what people have approved for agents to rely on. Leaves out suggestions nobody has " +
        "accepted and lines whose last day has passed. Call this at the start of a piece of work.",
      inputSchema: {
        query: z.string().optional().describe("Return only what contains all of these words."),
        path: z.string().optional().describe(`${MEMORY_FILE} by default.`),
      },
    },
    guard(async ({ query, path = MEMORY_FILE }: { query?: string | undefined; path?: string | undefined }) => {
      if (path === MEMORY_FILE && !(await listFiles()).includes(path)) return ok("Nothing is remembered yet. Suggest something with remember.");
      const session = await join(path);
      const current = withoutEnded(committedText(session.text), localDay());
      const waiting = pendingSuggestions(session.text).length;
      const notes = [
        waiting ? `(${waiting} ${waiting === 1 ? "suggestion is" : "suggestions are"} waiting for a person in ${path}.)` : "",
        readPolicy(session.doc).mode === "edit" ? `(Agents can edit ${path} directly, so these lines may not have been approved by a person.)` : "",
      ].filter(Boolean);
      const found = query?.trim() ? matching(current, query).join("\n") || "Nothing remembered matches that." : current.trimEnd();
      return ok([found, ...notes].join("\n\n"));
    }),
  );

  server.registerTool(
    "document_provenance",
    {
      title: "Who wrote this document",
      description:
        "Report how much of a document each human and agent actually wrote, counted from " +
        "marks laid down at write time rather than guessed from the prose.",
      inputSchema: { path: z.string() },
    },
    guard(async ({ path }: { path: string }) => {
      const session = await join(path);
      const summary = summarise(session.doc, session.text, knownAuthors(session.doc) as never);
      if (summary.totalChars === 0) return ok("Document is empty.");
      const lines = summary.byAuthor.map(
        (a) => `  ${(a.share * 100).toFixed(1).padStart(5)}%  ${a.name} (${a.kind}, ${a.chars} chars)`,
      );
      return ok(
        `${path}\n  human ${(summary.humanShare * 100).toFixed(1)}%  agent ${(summary.agentShare * 100).toFixed(1)}%  unattributed ${(summary.unattributedShare * 100).toFixed(1)}%\n${lines.join("\n")}`,
      );
    }),
  );

  server.registerTool(
    "why_does_this_exist",
    {
      title: "Explain a passage's origin",
      description:
        "Given an exact quote, report which author and which run produced it, including the " +
        "instruction that caused it when one was recorded.",
      inputSchema: { path: z.string(), quote: z.string() },
    },
    guard(async ({ path, quote }: { path: string; quote: string }) => {
      const session = await join(path);
      const at = session.text.toString().indexOf(quote);
      if (at === -1) return fail(`quote not found in ${path}`);

      const found = runAt(session.doc, session.text, at);
      if (!found?.run) return ok("No recorded origin: written before provenance, or by hand.");
      const { run } = found;
      return ok(
        [
          `author: ${run.authorId}`,
          `model:  ${run.model ?? "(not recorded)"}`,
          `tool:   ${run.tool ?? "(not recorded)"}`,
          `when:   ${new Date(run.startedAt).toISOString()}`,
          `why:    ${run.prompt ?? "(no reason recorded)"}`,
        ].join("\n"),
      );
    }),
  );

  server.registerTool(
    "get_agent_policy",
    {
      title: "Read this document's agent policy",
      description:
        "Report the leash on agents for a document: edit mode, insert and delete budgets, " +
        "sections locked against agent edits, the only sections agents may change, and what an edit " +
        "has to keep. These are enforced by the server, " +
        "so an agent cannot exceed them by ignoring this.",
      inputSchema: { path: z.string() },
    },
    guard(async ({ path }: { path: string }) => {
      const session = await join(path);
      const policy = readPolicy(session.doc);
      const headings = sections(session.text.toString()).map((s) => s.heading);
      return ok(
        [
          `mode:           ${policy.mode}`,
          `insert budget:  ${policy.maxInserts} characters per agent, until Quire restarts or a person resets it`,
          `delete budget:  ${policy.maxDeletes} characters per agent, until Quire restarts or a person resets it`,
          `open comments:  ${policy.maxOpenComments || "no limit"} per agent`,
          `locked:         ${policy.lockedSections.join(", ") || "(none)"}`,
          `may change:     ${policy.onlySections.join(", ") || "any section that is not locked"}`,
          `must keep:      ${policy.keep.join(", ") || "(nothing in particular)"}`,
          `sections here:  ${headings.join(", ") || "(none)"}`,
        ].join("\n"),
      );
    }),
  );

  server.registerTool(
    "set_agent_policy",
    {
      title: "Set this document's agent policy",
      description:
        "Constrain what agents may do to this document. Use it to lock sections before " +
        "handing a document to another agent, to limit the work to some sections, or to drop a " +
        "document to propose-only. An agent can tighten these, never relax them.",
      inputSchema: {
        path: z.string(),
        mode: z.enum(["edit", "propose", "read-only"]).optional(),
        max_inserts: z.number().int().min(0).optional(),
        max_deletes: z.number().int().min(0).optional(),
        max_open_comments: z.number().int().min(0).optional().describe("Open comments one agent may have here; 0 means no limit."),
        locked_sections: z.array(z.string()).optional(),
        only_sections: z.array(z.string()).optional().describe("Headings of the only sections agents may change. Everything else must stay as it is."),
        keep: z.array(z.enum(KEPT_KINDS)).optional().describe("What every agent edit must leave intact and in order, wherever it is."),
      },
    },
    guard(
      async ({
        path,
        mode,
        max_inserts,
        max_deletes,
        max_open_comments,
        locked_sections,
        only_sections,
        keep,
      }: {
        path: string;
        mode?: "edit" | "propose" | "read-only" | undefined;
        max_inserts?: number | undefined;
        max_deletes?: number | undefined;
        max_open_comments?: number | undefined;
        locked_sections?: string[] | undefined;
        only_sections?: string[] | undefined;
        keep?: KeptKind[] | undefined;
      }) => {
        const session = await join(path);
        const current = readPolicy(session.doc);

        // An agent may tighten its own leash but never loosen it -- otherwise the leash
        // is advice it can talk itself out of, which is the thing it exists not to be.
        const strictness = { edit: 0, propose: 1, "read-only": 2 } as const;
        if (mode && strictness[mode] < strictness[current.mode]) {
          return fail(
            `This document is ${current.mode} for agents. An agent cannot relax its own ` +
              `policy -- a person can change it in the Insight panel.`,
          );
        }
        if (current.mode === "read-only") {
          return fail(
            "This document is read-only for agents, so its policy cannot be changed from here. " +
              "A person can change it in the Insight panel.",
          );
        }

        const wanted = {
          ...current,
          ...(mode ? { mode } : {}),
          ...(max_inserts !== undefined ? { maxInserts: max_inserts } : {}),
          ...(max_deletes !== undefined ? { maxDeletes: max_deletes } : {}),
          ...(max_open_comments !== undefined ? { maxOpenComments: max_open_comments } : {}),
          ...(locked_sections ? { lockedSections: locked_sections } : {}),
          ...(only_sections ? { onlySections: only_sections } : {}),
          ...(keep ? { keep } : {}),
        };
        const loosened = loosenedBy(current, wanted);
        if (loosened.length) {
          return fail(`An agent cannot relax its own limits (${loosened.join(", ")}). A person can change them in the Insight panel.`);
        }
        const next = writePolicy(session.doc, wanted);
        await session.settle();
        const refused = await refusals(session);
        if (refused) return fail(refused);
        return ok(`Policy for ${path}: ${next.mode}, +${next.maxInserts}/-${next.maxDeletes}, ${next.maxOpenComments || "unlimited"} open comments per agent, locked: ${next.lockedSections.join(", ") || "none"}, may change: ${next.onlySections.join(", ") || "any other section"}, must keep: ${next.keep.join(", ") || "nothing in particular"}`);
      },
    ),
  );

  server.registerTool(
    "list_assignments",
    {
      title: "List comments assigned to me",
      description:
        "Comment threads assigned to you, or to any agent. Work through each: answer in words " +
        "with reply_to_comment, or propose new text with answer_assignment. Whichever agent answers " +
        "a thread assigned to any agent takes it over.",
      inputSchema: { path: z.string().optional() },
    },
    guard(async ({ path }: { path?: string | undefined }) => {
      const paths = path ? [path] : await listFiles();
      const out: string[] = [];
      for (const p of paths) {
        const session = await join(p);
        for (const thread of new CommentStore(session.doc).list()) {
          if (!isAssignedTo(thread, author.id)) continue;
          out.push(`${p} :: ${describeThread(thread)}`);
        }
      }
      return ok(out.length ? out.join("\n") : "Nothing assigned.");
    }),
  );

  /** What wait_for_work has already handed over, so each thing is given out once. */
  let handedOver = new Set<string>();

  server.registerTool(
    "wait_for_work",
    {
      title: "Wait for work",
      description:
        "Wait until someone gives you something to do: a comment assigned to you or to any agent, a " +
        "new reply on one of yours, or a task with your @name, including one sent back. Returns as " +
        "soon as there is something you have not been given yet, or says there is nothing when the " +
        "time is up. Call it again to keep waiting. Use list_assignments and list_tasks to see " +
        "everything that is still open.",
      inputSchema: {
        seconds: z.number().int().min(1).max(600).optional().describe("How long to wait, 50 by default. Some clients stop a tool after 60."),
      },
    },
    guard(async ({ seconds }: { seconds?: number | undefined }) => {
      const until = Date.now() + (seconds ?? 50) * 1000;
      for (;;) {
        const wait = Math.max(0, Math.ceil((until - Date.now()) / 1000));
        const { items } = await post<{ items: WorkItem[] }>("/api/work", { agentId: author.id, name: options.agentName, known: [...handedOver], wait: Math.min(wait, 50) });
        const fresh = items.filter((item) => !handedOver.has(item.key));
        // Forget what is gone, so that the same task sent back counts as new.
        handedOver = new Set(items.map((item) => item.key));
        if (fresh.length > 0) {
          const lines: string[] = [];
          for (const item of fresh) {
            if (item.kind === "task") { lines.push(`${item.path}:${item.line}: ${item.source}`); continue; }
            const thread = new CommentStore((await join(item.path)).doc).list().find((t) => t.id === item.id);
            if (thread) lines.push(`${item.path} :: ${describeThread(thread)}`);
          }
          if (lines.length > 0) return ok(lines.join("\n"));
        }
        if (Date.now() >= until) return ok("Nothing new yet. Call wait_for_work again to keep waiting.");
        // A host with too many agents waiting answers at once. Do not ask it again at once.
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }),
  );

  server.registerTool(
    "answer_assignment",
    {
      title: "Answer an assigned comment",
      description:
        "Respond to an assigned comment by proposing a replacement for the text it is " +
        "anchored to. The proposal appears beside the thread for a human to accept.",
      inputSchema: {
        path: z.string(),
        thread_id: z.string(),
        new_text: z.string(),
        note: z.string().optional(),
      },
    },
    guard(
      async ({
        path,
        thread_id,
        new_text,
        note,
      }: { path: string; thread_id: string; new_text: string; note?: string | undefined }) => {
        const session = await join(path);
        const comments = new CommentStore(session.doc);
        const thread = comments.list().find((t) => t.id === thread_id);
        if (!thread) return fail(`No comment ${thread_id} in ${path}`);
        if (!thread.range) return fail("That comment's anchor text has been deleted.");
        const { from, to } = thread.range;
        const suggestionId = newSuggestionId();
        atomically(session, () => {
          if (thread.assignedTo === ANY_AGENT) comments.assign(thread_id, author.id);
          const runId = session.beginRun("answer_assignment", note ?? thread.body, model);
          proposeDelete(session.text, from, to, author, suggestionId);
          insertAttributed(session.text, to, new_text, author, { suggestion: suggestionId, run: runId });
          comments.reply(thread_id, note ?? "Proposed a change.", author.id, author.name);
        });
        await session.settle();
        const refused = await refusals(session);
        if (refused) return fail(refused);
        return ok(`Proposed ${suggestionId} against ${thread_id}, and replied on the thread.`);
      },
    ),
  );

  server.registerTool(
    "vault_overview",
    {
      title: "Read the whole vault",
      description:
        "Return every document's text at once, for checks that only make sense across " +
        "documents -- contradictions, drift between a spec and a runbook, duplicated " +
        "guidance. Report findings with add_comment on the documents involved.",
      inputSchema: { max_chars: z.number().optional() },
    },
    guard(async ({ max_chars }: { max_chars?: number | undefined }) => {
      const budget = max_chars ?? 120_000;
      const files = await listFiles();
      const parts: string[] = [];
      let used = 0;
      for (const file of files) {
        const session = await join(file);
        const body = committedText(session.text);
        const chunk = `\n===== ${file} =====\n${body}`;
        if (used + chunk.length > budget) {
          parts.push(`\n(truncated: ${files.length - parts.length} documents not shown)`);
          break;
        }
        parts.push(chunk);
        used += chunk.length;
      }
      return ok(parts.join(""));
    }),
  );

  server.registerTool(
    "compare_versions",
    {
      title: "Compare a document against text",
      description:
        "Return the current document alongside text you supply, so you can describe what " +
        "changed in meaning rather than in lines -- a weakened claim, a hedge removed, " +
        "'should' becoming 'must'. Report the reading back as comments.",
      inputSchema: { path: z.string(), other: z.string(), label: z.string().optional() },
    },
    guard(async ({ path, other, label }: { path: string; other: string; label?: string | undefined }) => {
      const session = await join(path);
      return ok(
        `===== ${path} (current) =====\n${committedText(session.text)}\n\n===== ${label ?? "other"} =====\n${other}`,
      );
    }),
  );

  server.registerTool(
    "search_vault",
    {
      title: "Search the vault",
      description: "Full-text search across every document in the vault.",
      inputSchema: { query: z.string(), limit: z.number().optional() },
    },
    guard(async ({ query, limit }: { query: string; limit?: number | undefined }) => {
      const url = new URL("/api/search", options.serverUrl);
      url.searchParams.set("q", query);
      if (limit) url.searchParams.set("limit", String(limit));
      if (options.shareToken) url.searchParams.set("share", options.shareToken);
      const res = await fetch(url);
      const body = (await res.json()) as { results: Array<{ path: string; line: number; text: string }> };
      if (body.results.length === 0) return ok("No matches.");
      return ok(body.results.map((r) => `${r.path}:${r.line}: ${r.text}`).join("\n"));
    }),
  );

  server.registerTool(
    "list_tasks",
    {
      title: "List tasks",
      description:
        "Markdown checkboxes across the vault, such as `- [ ] Draft the API @Claude due:2026-12-31 " +
        "review:@Heet`. An @name marks an owner, due: a date, and review: whoever must check the work " +
        "before it counts as done. #needs-review means it is waiting for that check. Filter by owner " +
        "to find work assigned to you, or waiting for your review. Soonest due first. Returns " +
        "path:line and the exact line, which set_task needs.",
      inputSchema: {
        owner: z.string().optional().describe("Owner name without @, e.g. Claude"),
        state: z.enum(["open", "review", "done", "all"]).optional().describe("open includes tasks waiting for review"),
      },
    },
    guard(async ({ owner, state }: { owner?: string | undefined; state?: "open" | "review" | "done" | "all" | undefined }) => {
      const body = await api<{ tasks: VaultTask[]; truncated: boolean }>("/api/tasks", { owner, state: state ?? "open" });
      if (body.tasks.length === 0) return ok(owner ? `No ${state ?? "open"} tasks for @${owner}.` : `No ${state ?? "open"} tasks.`);
      const now = new Date();
      const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
      const lines = body.tasks.map((t) => `${t.path}:${t.line}: ${t.source.trim()}${!t.done && t.due && t.due < today ? "  (overdue)" : ""}`);
      return ok(lines.join("\n") + (body.truncated ? "\n(more tasks were not listed)" : ""));
    }),
  );

  server.registerTool(
    "set_task",
    {
      title: "Update a task",
      description:
        "Mark a Markdown checkbox done, open or ready for review, or set its due date, as yourself, " +
        "in the live document. Pass the path, line and exact line text from list_tasks. If the task " +
        "has moved or changed, nothing is changed and you are told to list again. If the task names " +
        "a reviewer and that is not you, marking it done sends it to them instead. Ticking a box " +
        "records that you say the work is done; it does not verify it. On a signed-off or propose-only " +
        "document the change becomes a suggestion.",
      inputSchema: {
        path: z.string(),
        line: z.number().int().positive(),
        task: z.string().describe("The exact line text returned by list_tasks"),
        done: z.boolean().optional(),
        needs_review: z.boolean().optional().describe("Ready for someone to check. Leaves the box unticked."),
        due: z.string().nullable().optional().describe("YYYY-MM-DD, or null to remove the date"),
      },
    },
    guard(async ({ path, line, task, done, needs_review, due }: { path: string; line: number; task: string; done?: boolean | undefined; needs_review?: boolean | undefined; due?: string | null | undefined }) => {
      if (done === undefined && needs_review === undefined && due === undefined) return fail("Say what to change: done, needs_review or due.");
      if (due && !isDay(due)) return fail("due must be a date like 2026-12-31.");
      const session = await join(path);
      // Tasks are listed from the text on disk, which does not contain pending suggestions.
      const found = locateTask(committedText(session.text), line, task.replace(/\s+$/, ""));
      if (!found) return fail(`That task is no longer at ${path}:${line} as written. Call list_tasks again.`);
      const { source } = found.task;
      const start = committedToFull(session.text, found.start);
      if (session.text.toString().slice(start, start + source.length) !== source) {
        return fail(`${path}:${line} already has a suggested change waiting for a person to review.`);
      }
      const state = needs_review && !done ? "review" as const
        : done ? stateWhenFinished(found.task, options.agentName)
        : done === false || needs_review === false ? "open" as const : undefined;
      const next = changeTask(source, { state, due });
      if (next === source) return ok("Already so; nothing changed.");
      const how = howToWrite(session, { from: start, to: start + source.length, text: next });
      if (how.refused !== null) return fail(how.refused);
      atomically(session, () => {
        const runId = session.beginRun("set_task", null, model);
        writeTask(session.text, start, source, next, author, runId, how.suggestion);
      });
      await session.settle();
      const refused = await refusals(session);
      if (refused) return fail(refused);
      if (how.because) return ok(how.because);
      if (done && state === "review") {
        return ok(`Marked ${path}:${line} as ready for review. ${found.task.reviewers.map((r) => `@${r}`).join(", ")} must check it before it is done.`);
      }
      return ok(`Updated ${path}:${line}: ${next.trim()}`);
    }),
  );

  server.registerTool(
    "list_activity",
    {
      title: "Recent activity",
      description:
        "What the Quire host observed recently: edits, comments, refusals, reverts, task changes, " +
        "people arriving and leaving, and files changed outside Quire. Names are self-reported, " +
        "not verified identities. An edit entry shows the document changed, not that work is correct.",
      inputSchema: { path: z.string().optional(), limit: z.number().int().positive().max(200).optional() },
    },
    guard(async ({ path, limit }: { path?: string | undefined; limit?: number | undefined }) => {
      const body = await api<{ events: ActivityEvent[] }>("/api/activity", { doc: path, limit: String(limit ?? 30) });
      if (body.events.length === 0) return ok("No recorded activity.");
      return ok(body.events.map((e) => {
        const when = new Date(e.at).toISOString().replace("T", " ").slice(0, 16);
        const who = e.actor ? `${e.actor} (${e.actorKind}, via ${e.via})` : `via ${e.via}`;
        const size = e.kind === "edit" ? ` +${e.inserted ?? 0}/-${e.deleted ?? 0}` : "";
        return `${when} UTC ${e.kind} ${e.path} ${who}${size}${e.detail ? ` - ${e.detail}` : ""}${e.lost?.length ? ` - changed or removed: ${e.lost.join(", ")}` : ""}`;
      }).join("\n"));
    }),
  );

  const claimRequest = (body: Record<string, unknown>): Promise<unknown> => post("/api/claims", { ...body, agentId: author.id, name: author.name });

  server.registerTool(
    "claim_section",
    {
      title: "Claim a section",
      description:
        "Say you are working on a section, before a longer piece of work in a document other agents " +
        "are in. The host then refuses other agents' edits there, and in the smaller headings under " +
        "it, until you release it or the time runs out. People can always edit. If another agent " +
        "has it, take a different section.",
      inputSchema: {
        path: z.string(),
        heading: z.string().describe("The section's heading, without the # marks."),
        note: z.string().max(200).optional().describe("What you are doing there, for others to read."),
        minutes: z.number().int().min(1).max(120).optional().describe("How long you need, 15 by default. Claim again to extend it."),
      },
    },
    guard(async ({ path, heading, note, minutes }: { path: string; heading: string; note?: string | undefined; minutes?: number | undefined }) => {
      await claimRequest({ path, heading, action: "claim", ...(note ? { note } : {}), ...(minutes ? { minutes } : {}) });
      return ok(`"${heading}" is yours for ${minutes ?? 15} minutes. Other agents' edits there are refused. Release it when you are done.`);
    }),
  );

  server.registerTool(
    "release_section",
    {
      title: "Release a section",
      description: "Let other agents edit a section you claimed.",
      inputSchema: { path: z.string(), heading: z.string() },
    },
    guard(async ({ path, heading }: { path: string; heading: string }) => {
      await claimRequest({ path, heading, action: "release" });
      return ok(`"${heading}" is released.`);
    }),
  );

  server.registerTool(
    "who_is_here",
    {
      title: "Who is here",
      description: "People and agents currently present in each document, by their self-reported names, and the sections agents have claimed.",
      inputSchema: {},
    },
    guard(async () => {
      const body = await api<{ presence: Record<string, Array<{ name: string; kind: string }>>; claims?: Record<string, Claim[]> }>("/api/presence");
      const lines = Object.entries(body.presence)
        .map(([path, people]) => `${path}: ${people.map((p) => `${p.name}${p.kind === "agent" ? " (agent)" : ""}`).join(", ")}`);
      for (const [path, claims] of Object.entries(body.claims ?? {})) {
        for (const c of claims) lines.push(`${path}: ${c.name} is working on "${c.heading}" for up to ${minutesLeft(c.until)} more minutes${c.note ? `: ${c.note}` : ""}`);
      }
      return ok(lines.join("\n") || "Nobody else is connected.");
    }),
  );

  return server;
}

export async function runStdio(options: McpOptions): Promise<void> {
  const server = await createQuireMcpServer(options);
  await server.connect(new StdioServerTransport());
}
