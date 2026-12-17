/**
 * Things in a document that look like credentials.
 *
 * Inviting someone to a vault shows them everything in it, and an agent that can read a key
 * can use it. This is a reminder to look before sharing, not a guarantee: it knows a few
 * common shapes, and finding none does not mean there are none.
 */

export interface SecretFinding {
  path: string;
  line: number;
  kind: string;
}

const KINDS: Array<[string, RegExp]> = [
  ["Private key", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY/],
  ["AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36}|\bgithub_pat_[A-Za-z0-9_]{50}/],
  ["npm token", /\bnpm_[A-Za-z0-9]{36}/],
  ["Slack token", /\bxox[abeprs]-[A-Za-z0-9-]{10}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}/],
  ["Stripe key", /\b[rs]k_live_[0-9A-Za-z]{16}/],
  ["AI provider key", /\bsk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{24}/],
  ["Quire share link", /[?&]share=[A-Za-z0-9_-]{24}(?![A-Za-z0-9_-])/],
  ["Password in an address", /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/:@]+@[^\s/]/i],
  ["Possible password or key", /\b(?:password|passwd|secret|token|api[_-]?key)\b["'`*]*\s*[:=]\s*["'`*]*(?=[^\s"'`]*\d)[^\s"'`<>{}$]{8}/i],
];

export function findSecrets(path: string, markdown: string): SecretFinding[] {
  const found: SecretFinding[] = [];
  markdown.split("\n").forEach((line, index) => {
    // Never the value itself: the result is shown on screen, perhaps a shared one.
    const kind = KINDS.find(([, pattern]) => pattern.test(line.slice(0, 5000)))?.[0];
    if (kind) found.push({ path, line: index + 1, kind });
  });
  return found;
}
