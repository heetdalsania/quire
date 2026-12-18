import { expect, it } from "vitest";
import * as Y from "yjs";
import { contentDigest, insertAttributed, isCommentOnlyUpdate, proposeDelete, SignoffStore } from "../src/index.js";

const setup = (content = "# Plan\n\nShip on Friday.\n") => {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  text.insert(0, content);
  return { doc, text, store: new SignoffStore(doc) };
};
const heet = { id: "u_heet", name: "Heet" };
const agent = { id: "agent-claude", name: "Claude", color: "#ea9d34", kind: "agent" as const };

it("holds while the text is what was approved, and says so when it is not", () => {
  const { text, store } = setup();
  store.approve(text, heet, "Looks right");
  expect(store.list(text)).toEqual([expect.objectContaining({ name: "Heet", current: true, note: "Looks right", text: "# Plan\n\nShip on Friday.\n" })]);
  text.insert(text.length, "Also Monday.\n");
  expect(store.list(text)[0]!.current).toBe(false);
  text.delete(text.length - "Also Monday.\n".length, "Also Monday.\n".length);
  expect(store.list(text)[0]!.current).toBe(true);
});

it("is about the agreed text, so a waiting suggestion neither breaks nor joins it", () => {
  const { text, store } = setup();
  store.approve(text, heet);
  proposeDelete(text, 8, 12, agent, "s1");
  insertAttributed(text, 12, "Launch", agent, { suggestion: "s1" });
  expect(store.list(text)[0]!.current).toBe(true);
});

it("keeps one approval per person and can be withdrawn", () => {
  const { text, store } = setup();
  store.approve(text, heet);
  text.insert(0, "x");
  store.approve(text, { id: "u_heet", name: "Heet D" });
  store.approve(text, { id: "u_arun", name: "Arun" });
  expect(store.list(text).map((s) => [s.name, s.current]).sort()).toEqual([["Arun", true], ["Heet D", true]]);
  store.withdraw("u_arun");
  expect(store.list(text).map((s) => s.name)).toEqual(["Heet D"]);
});

it("is something a comment link may do, unlike editing", () => {
  const { doc, text, store } = setup();
  const remote = new Y.Doc();
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
  const before = Y.encodeStateVector(remote);
  new SignoffStore(remote).approve(remote.getText("content"), heet);
  expect(isCommentOnlyUpdate(Y.encodeStateAsUpdate(remote, before), doc)).toBe(true);
  expect(store.list(text)).toEqual([]);
});

it("fingerprints text the same way everywhere", () => {
  expect(contentDigest("abc")).toBe(contentDigest("abc"));
  expect(contentDigest("abc")).not.toBe(contentDigest("abd"));
  expect(contentDigest("")).toMatch(/^[0-9a-f]{16}$/);
});
