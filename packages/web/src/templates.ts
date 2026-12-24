/**
 * Starting points for a new document.
 *
 * A vault's own templates are its Markdown files under `templates/`, so a team shares them
 * like any other document. These few are there before anyone writes one.
 */

export interface Template { name: string; body: string; path?: string }

export const BUILT_IN: Template[] = [
  { name: "Blank", body: "# {{title}}\n\n" },
  {
    name: "Plan",
    body: "# {{title}}\n\n## Goal\n\nWhat this achieves, and for whom.\n\n## Approach\n\n## Out of scope\n\n## Tasks\n\n- [ ] First step\n\n## Risks\n\n",
  },
  {
    name: "Meeting notes",
    body: "# {{title}}\n\n{{date}}\n\n**Attendees:** \n\n## Agenda\n\n1. \n\n## Notes\n\n## Decisions\n\n## Actions\n\n- [ ] \n",
  },
  {
    name: "Decision record",
    body: "# {{title}}\n\n**Status:** proposed · {{date}}\n\n## Context\n\nWhat forces this decision now.\n\n## Options\n\n1. \n2. \n\n## Decision\n\n## Consequences\n\n",
  },
  {
    name: "Brief for an agent",
    body: "# {{title}}\n\n## Task\n\nWhat the agent should do, in one or two sentences.\n\n## Context\n\nLinks to the documents it should read first, like [[plan]].\n\n## Done when\n\n- [ ] \n\n## Do not\n\n- Change anything outside this task.\n",
  },
];

export const isTemplatePath = (path: string): boolean => /^templates\/.+\.(md|markdown)$/i.test(path);

export const templateName = (path: string): string =>
  (path.split("/").pop() ?? path).replace(/\.(md|markdown)$/i, "").replace(/[-_]+/g, " ");

/** Fill a template's {{title}} and {{date}}; anything else in braces is left for the writer. */
export function fill(body: string, title: string, now = new Date()): string {
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return body.replace(/\{\{\s*title\s*\}\}/g, title).replace(/\{\{\s*date\s*\}\}/g, date);
}

/**
 * The document path for what someone typed: trimmed, without leading slashes, ending in .md.
 * Returns null for a name that cannot be a document here.
 */
export function documentPath(typed: string): string | null {
  let path = typed.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/{2,}/g, "/");
  if (!path || path.endsWith("/")) return null;
  if (!/\.(md|markdown)$/i.test(path)) path = `${path}.md`;
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p === "." || p === ".." || p.startsWith(".")) || /[\u0000-\u001f<>:"|?*]/.test(path)) return null;
  return path.length > 240 ? null : path;
}

export const titleOf = (path: string): string => (path.split("/").pop() ?? path).replace(/\.(md|markdown)$/i, "");
