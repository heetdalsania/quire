/**
 * Getting a document out of Quire.
 *
 * All of this is deliberately client-side: the document is already in the browser, so
 * exporting needs no round trip, works offline, and never sends your text anywhere.
 */

const download = (blob: Blob, filename: string): void => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  // Revoke on the next frame; revoking immediately cancels the download in some browsers.
  requestAnimationFrame(() => URL.revokeObjectURL(url));
};

const baseName = (path: string): string => (path.split("/").pop() ?? path).replace(/\.(md|markdown)$/i, "");

export function downloadMarkdown(path: string, text: string): void {
  download(new Blob([text], { type: "text/markdown;charset=utf-8" }), `${baseName(path)}.md`);
}

export function downloadJson(path: string, kind: string, value: unknown): void {
  download(new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: "application/json" }), `${baseName(path)}-${kind}.json`);
}

export function downloadText(path: string, text: string): void {
  // Strip the lightest markdown scaffolding so the result reads as plain prose.
  const plain = text
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/\*(.+?)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*[-*+]\s+/gm, "• ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, a, b) => b ?? a);
  download(new Blob([plain], { type: "text/plain;charset=utf-8" }), `${baseName(path)}.txt`);
}

const PAGE_STYLE = `  :root { color-scheme: light dark; --ink:#464261; --paper:#fffaf3; --muted:#797593; --rule:#e5ddd4; --link:#286983; }
  @media (prefers-color-scheme: dark) { :root { --ink:#e0def4; --paper:#232136; --muted:#908caa; --rule:#393552; --link:#9ccfd8; } }
  body { margin:0; padding:48px 24px 96px; background:var(--paper); color:var(--ink);
    font:17px/1.72 "Iowan Old Style","Palatino Linotype",Palatino,Charter,Georgia,serif; }
  main { max-width:64ch; margin:0 auto; }
  h1,h2,h3,h4 { font-family:ui-sans-serif,-apple-system,"Segoe UI",system-ui,sans-serif;
    line-height:1.25; letter-spacing:-0.02em; margin:1.9em 0 .5em; }
  h1 { font-size:1.9em; font-weight:660; } h2 { font-size:1.25em; font-weight:640; }
  a { color:var(--link); text-underline-offset:2px; }
  blockquote { margin:1.4em 0; padding-left:1.1em; border-left:2px solid var(--rule); color:var(--muted); font-style:italic; }
  code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:.85em;
    background:color-mix(in srgb, var(--ink) 7%, transparent); padding:.14em .38em; border-radius:4px; }
  pre { background:color-mix(in srgb, var(--ink) 5%, transparent); padding:14px 16px;
    border-radius:9px; overflow-x:auto; } pre code { background:none; padding:0; }
  table { border-collapse:collapse; font-family:ui-sans-serif,system-ui,sans-serif; font-size:.9em; }
  th,td { border:1px solid var(--rule); padding:6px 11px; text-align:left; }
  img,svg { max-width:100%; height:auto; }
  hr { border:0; height:1px; background:var(--rule); margin:2.4em 0; }
  footer { max-width:64ch; margin:64px auto 0; padding-top:16px; border-top:1px solid var(--rule);
    font-family:ui-sans-serif,system-ui,sans-serif; font-size:12px; color:var(--muted); }
  @media print { body { padding:0; background:#fff; color:#000; } footer { display:none; } }
`;

/** A self-contained HTML file: styles inlined, nothing fetched, opens anywhere. */
export function downloadHtml(path: string, renderedHtml: string): void {
  const title = baseName(path);
  const doc = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
${PAGE_STYLE}</style></head>
<body><main>${renderedHtml}</main>
<footer>${escapeHtml(path)} — exported from Quire on ${new Date().toLocaleDateString()}</footer>
</body></html>`;
  download(new Blob([doc], { type: "text/html;charset=utf-8" }), `${title}.html`);
}

/**
 * The whole vault as one file, for people who cannot or will not run anything: open it in
 * any browser, offline. Links between documents become links within the page.
 */
export function downloadVault(name: string, documents: Array<{ path: string; html: string }>): void {
  const anchor = new Map(documents.map((d, i) => [d.path, `doc-${i + 1}`]));
  const body = documents.map((d) => {
    const section = document.createElement("section");
    section.id = anchor.get(d.path)!;
    section.innerHTML = d.html;
    for (const link of section.querySelectorAll<HTMLAnchorElement>("a.wikilink[data-path]")) {
      const target = anchor.get(link.dataset.path ?? "");
      if (target) link.setAttribute("href", `#${target}`);
    }
    // Ordinary Markdown links to another document in the vault, relative to this one.
    for (const link of section.querySelectorAll<HTMLAnchorElement>("a[href]")) {
      const href = link.getAttribute("href") ?? "";
      if (/^[a-z]+:|^#|^\//i.test(href)) continue;
      const folder = d.path.includes("/") ? d.path.slice(0, d.path.lastIndexOf("/") + 1) : "";
      const resolved = new URL(href.split("#")[0]!, `https://v/${folder}`).pathname.slice(1);
      const target = anchor.get(decodeURIComponent(resolved));
      if (target) link.setAttribute("href", `#${target}`);
    }
    const label = document.createElement("p");
    label.className = "path";
    label.textContent = d.path;
    section.prepend(label);
    return section.outerHTML;
  }).join("\n<hr>\n");
  const contents = documents.map((d) => `<li><a href="#${anchor.get(d.path)}">${escapeHtml(d.path)}</a></li>`).join("");
  const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(name)}</title>
<style>
${PAGE_STYLE}
  nav.contents { max-width:64ch; margin:0 auto 2em; font-family:ui-sans-serif,system-ui,sans-serif; font-size:14px; }
  nav.contents ol { padding-left:1.4em; columns: 2 220px; }
  p.path { font-family:ui-monospace,Menlo,monospace; font-size:12px; color:var(--muted); margin:0 0 -1em; }
  section { scroll-margin-top: 16px; }
</style></head>
<body><main>
<h1>${escapeHtml(name)}</h1>
<nav class="contents" aria-label="Documents"><ol>${contents}</ol></nav>
${body}
</main>
<footer>${documents.length} documents, exported from Quire on ${new Date().toLocaleDateString()}</footer>
</body></html>`;
  download(new Blob([page], { type: "text/html;charset=utf-8" }), `${name.replace(/[^\p{L}\p{N}._-]+/gu, "-")}.html`);
}

export async function copyToClipboard(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
}

/** Copy the rendered document so it pastes into Docs or Word with formatting intact. */
export async function copyRichText(renderedHtml: string, plain: string): Promise<void> {
  if (typeof ClipboardItem === "undefined") return copyToClipboard(plain);
  await navigator.clipboard.write([
    new ClipboardItem({
      "text/html": new Blob([renderedHtml], { type: "text/html" }),
      "text/plain": new Blob([plain], { type: "text/plain" }),
    }),
  ]);
}

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

/**
 * Print, and by extension "save as PDF", which is how every browser exposes PDF export.
 * The print stylesheet hides the app chrome and prints the rendered document only.
 */
export function printDocument(): void {
  window.print();
}
