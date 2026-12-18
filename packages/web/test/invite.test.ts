import { describe, expect, it } from "vitest";
import { agentConfiguration, agentName, hasOwnAgent } from "../src/agent-setup.js";
import { checkAddress, guessAddress, inviteLink, inviteMessage } from "../src/invite.js";
import { describeDue } from "../src/team.js";

describe("the address on an invitation", () => {
  it("is the one the host trusts, not the owner's own localhost", () => {
    expect(guessAddress(["x.trycloudflare.com"], 4321, "http://127.0.0.1:4321")).toBe("https://x.trycloudflare.com");
    expect(guessAddress(["192.168.1.20"], 4321, "http://127.0.0.1:4321")).toBe("http://192.168.1.20:4321");
    expect(guessAddress(["heets-mac.local"], 4321, "")).toBe("http://heets-mac.local:4321");
    expect(guessAddress([], 4321, "http://127.0.0.1:4321")).toBe("http://127.0.0.1:4321");
  });
  it("is questioned when it cannot work", () => {
    const hosts = ["team.example.net"];
    expect(checkAddress("https://team.example.net", hosts)).toBeNull();
    expect(checkAddress("http://team.example.net", hosts)).toBe("unencrypted");
    expect(checkAddress("https://other.example.net", hosts)).toBe("untrusted");
    expect(checkAddress("http://localhost:4321", hosts)).toBe("local");
    expect(checkAddress("team.example.net", hosts)).toBe("invalid");
    expect(checkAddress("javascript:alert(1)", hosts)).toBe("invalid");
  });
  it("carries the key, the greeting and the document", () => {
    const link = new URL(inviteLink("https://team.example.net/old?x=1", "tok", "a b/plan.md"));
    expect([link.pathname, Object.fromEntries(link.searchParams)]).toEqual(["/", { share: "tok", invite: "1", doc: "a b/plan.md" }]);
    const message = inviteMessage({ from: "Heet", to: "", role: "comment", path: "plan.md", expiresAt: null, note: "", link: link.toString() });
    expect(message).toContain("Heet invited you to read and comment on plan.md in Quire.");
    expect(message).not.toContain("It works until");
  });
});

describe("a teammate's agent", () => {
  it("is named after them, whatever they call themselves", () => {
    expect(agentName("codex", "Arun Kumar")).toBe("Arun's Codex");
    expect(agentName("codex", null)).toBe("Codex");
    expect(agentName("codex", "$(rm)\" x")).toBe("rm's Codex");
    expect(agentConfiguration("claude", "posix", "http://127.0.0.1:4321", undefined, "`a`;b")).toContain(`--name "ab's Claude Code"`);
  });
  it("is not confused with someone else's", () => {
    const agents = [{ name: "Heet's Codex", mcpRead: true }];
    expect(hasOwnAgent(agents, "Arun", true)).toBe(false);
    expect(hasOwnAgent(agents, "Heet D", true)).toBe(true);
    expect(hasOwnAgent(agents, null, true)).toBe(false);
    expect(hasOwnAgent(agents, null, false)).toBe(true);
  });
});

it("says when something is due by the reader's own calendar", () => {
  const now = new Date(2026, 11, 31, 23, 30);
  expect(describeDue("2026-12-31", now)).toEqual({ label: "Due today", late: false });
  expect(describeDue("2027-01-01", now)).toEqual({ label: "Due tomorrow", late: false });
  expect(describeDue("2026-12-30", now).late).toBe(true);
  expect(describeDue("2027-03-04", now).label).toContain("2027");
});
