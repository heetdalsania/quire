export type Locale = "en" | "zh-CN";

const chinese: Record<string, string> = {
  "Artifact conversation": "文档会话", "Connecting…": "正在连接…", "Connected": "已连接",
  "Working…": "正在处理…", "Your approval needed": "需要你的批准", "Connection failed": "连接失败",
  "Run outcome uncertain": "执行结果不确定", "Approve once": "仅批准本次", "Decline": "拒绝",
  "Disconnect": "断开连接", "Retry after checking session": "检查会话后重试",
  "Command approval": "命令执行审批", "File change approval": "文件修改审批", "Tool approval": "工具调用审批",
  "Conversation request failed": "会话请求失败",
  "Comments continue a separate copy of the originating conversation. The original chat is unchanged.": "评论会继续原始会话的独立副本，原始聊天保持不变。",
  "The run outcome is uncertain. Inspect the native child before Retry; actions may already have run. Retry resumes new comments only, never replays this request.": "执行结果不确定，操作可能已经发生。请先检查原生子会话，再重试。重试只恢复新评论的处理，不会重放本次请求。",
  "The document was deleted. Disconnect before discussing a replacement file.": "文档已删除。请先断开连接，再讨论替换文件。",
  "The document was renamed onto another bound document. Disconnect explicitly.": "文档重命名后与其他已绑定文档冲突，请主动断开连接。",
  "Codex handoff failed. Check the completed turn and local native configuration, then Retry.": "Codex 交接失败。请检查已完成的轮次及本地原生配置，再重试。",
  "Approval expired or belongs to another request": "审批已过期或不属于本次请求",
  "An approval is already pending": "已有待处理的审批",
  "Invalid approval decision": "无效的审批决定", "No failed conversation to retry": "没有需要重试的失败会话",
  "Conversation is still running": "会话仍在执行中", "Disconnect this conversation before rebinding": "请先断开此会话，再重新绑定",
  "Native conversations are local-only": "原生会话仅限本机访问", "Invalid request body": "请求内容无效",
  "Invalid document path": "文档路径无效",
  "Files": "文件", "Edit": "编辑", "Preview": "预览", "Comments": "评论",
  "Split": "分栏", "Vault": "文档库", "Discover": "发现", "Suggestions": "修改建议",
  "Comment": "评论", "Authors": "作者", "Suggesting": "建议模式", "Snapshot": "快照",
  "Share": "分享", "Export": "导出", "Display": "显示", "Linked from": "反向链接",
  "Applied agent edits": "已应用的智能体修改", "Search the vault": "搜索文档库",
  "Search files and contents": "搜索文件和内容", "Connect agent": "连接智能体",
  "Language": "语言", "Client": "客户端", "Platform": "平台", "Configuration": "配置",
  "Copy configuration": "复制配置", "Sample task": "示例任务", "Copy task": "复制任务",
  "Copied": "已复制", "Copy failed": "复制失败", "Close": "关闭",
  "No agent in this document": "此文档暂无智能体", "Agent connected": "智能体已连接",
  "MCP read completed": "MCP 已完成读取",
  "No document selected": "未选择文档", "Connection unavailable": "连接不可用",
  "Localhost session required": "需要本机 localhost 会话",
  "Check link": "检查链接", "Checking link": "正在检查链接", "Link verified": "链接已验证",
  "Link not checked": "链接尚未检查", "Link expired or revoked": "链接已过期或已撤销",
  "Link does not include this document": "链接不包含此文档", "Link check failed": "链接检查失败",
  "Local owner": "本机所有者", "Edit access": "编辑权限", "Comment access": "评论权限", "View access": "查看权限",
  "live": "已连接", "offline": "离线", "connecting": "连接中",
  "server unreachable": "无法连接服务器", "Accept": "接受", "Reject": "拒绝",
  "Show": "定位", "Assign": "分配", "Unassign": "取消分配", "Resolve": "解决",
  "Reopen": "重新打开", "Delete": "删除", "agent": "智能体",
  "No matching documents.": "没有匹配的文档。", "No Markdown files.": "没有 Markdown 文件。",
  "Nothing awaiting review.": "暂无待审核的修改。", "No comments yet.": "暂无评论。",
  "proposes": "提出修改", "Revert edits": "撤销修改", "Theme": "主题", "Reading": "阅读",
  "Agents may": "智能体可以", "Characters to add": "可添加字符数", "Characters to delete": "可删除字符数",
  "Enter a whole number from 0 to 1,000,000.": "请输入 0 到 1,000,000 之间的整数。", "Budget saved.": "额度已保存。",
  "Used so far": "已用额度", "Reset what agents have used": "重置智能体已用额度",
  "Every agent has a full budget again.": "所有智能体的额度已恢复。", "Agents that gave no name": "未提供名称的智能体",
  "added": "已添加", "deleted": "已删除", "No agent has used any of its budget.": "尚无智能体使用额度。",
  "Sections agents may not change": "智能体不可修改的章节", "Locked with": "随以下章节锁定：",
  "Section locked.": "章节已锁定。", "Section unlocked.": "章节已解锁。", "not in this document": "不在此文档中",
  "This document has no headings to lock.": "此文档没有可锁定的标题。",
  "Agents are working on": "智能体正在处理", "min left": "分钟剩余", "Release": "释放",
  "Other agents may edit that section again.": "其他智能体可以再次编辑该章节。",
  "Agents must keep": "智能体必须保留", "Numbers, dates and amounts": "数字、日期和金额", "Links": "链接", "Quotes": "引文", "Code": "代码",
  "Agents have to leave these as they are.": "智能体必须原样保留这些内容。", "Agents may change these again.": "智能体可以再次修改这些内容。",
  "Let agents change only some sections": "仅允许智能体修改部分章节",
  "With none ticked, agents may change any section that is not locked.": "未勾选任何章节时，智能体可修改所有未锁定的章节。",
  "Agents may now change only the ticked sections.": "智能体现在只能修改已勾选的章节。",
  "Section removed from the ones agents may change.": "已将此章节从可修改章节中移除。",
  "Allowed with": "随以下章节允许：", "This document has no headings to choose.": "此文档没有可选择的标题。",
  "The host enforces these limits. Each agent has its own budget here, until Quire restarts or you reset it. Agents can tighten limits, never relax them.": "这些限制由主机强制执行。每个智能体在此文档中有独立额度，直到 Quire 重启或你将其重置。智能体只能收紧限制，不能放宽。",
  "Prose": "正文", "Editor": "编辑器", "Size": "字号", "Leading": "行高", "Width": "行宽",
};

export function resolveLocale(saved: string | null, languages: readonly string[]): Locale {
  if (saved === "en" || saved === "zh-CN") return saved;
  // Do not silently substitute Simplified Chinese for Traditional Chinese preferences.
  return languages[0]?.match(/^zh(?:-CN|-SG|-Hans(?:-.+)?)?$/i) ? "zh-CN" : "en";
}

let locale: Locale = "en";
export function getLocale(): Locale { return locale; }
export function t(key: string): string { return locale === "zh-CN" ? chinese[key] ?? key : key; }

export function applyTranslations(root: ParentNode = document): void {
  for (const el of root.querySelectorAll<HTMLElement>("[data-i18n]")) el.textContent = t(el.dataset.i18n!);
  for (const attr of ["title", "aria-label", "placeholder"]) {
    for (const el of root.querySelectorAll<HTMLElement>(`[data-i18n-${attr}]`)) {
      el.setAttribute(attr, t(el.getAttribute(`data-i18n-${attr}`)!));
    }
  }
}

export function setLocale(next: Locale): void {
  locale = next;
  try { localStorage.setItem("quire:locale", next); } catch { /* Optional preference storage. */ }
  document.documentElement.lang = next;
  applyTranslations();
  window.dispatchEvent(new Event("quire:locale"));
}

export function initLocale(): void {
  // Bind only application chrome, never filenames, editor content or rendered Markdown.
  for (const el of document.querySelectorAll<HTMLElement>(
    "#compact-nav button, .mode, #document-views button, .tool span, #rail h2, #backlinks-panel h2",
  )) {
    for (const node of [...el.childNodes]) {
      if (node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) continue;
      const label = document.createElement("span");
      label.dataset.i18n = node.textContent.trim();
      label.textContent = node.textContent;
      node.replaceWith(label);
    }
  }
  const search = document.querySelector<HTMLInputElement>("#search");
  if (search) {
    search.setAttribute("data-i18n-placeholder", "Search the vault");
    search.setAttribute("data-i18n-aria-label", "Search files and contents");
  }
  let saved: string | null = null;
  try { saved = localStorage.getItem("quire:locale"); } catch { /* Storage may be disabled. */ }
  locale = resolveLocale(saved, navigator.languages);
  document.documentElement.lang = locale;
  applyTranslations();
}
