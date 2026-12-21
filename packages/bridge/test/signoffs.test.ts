import { expect, it } from "vitest";
import * as Y from "yjs";
import { CommentStore, contentDigest, insertAttributed, isCommentOnlyUpdate, proposeDelete, SignoffStore } from "../src/index.js";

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

it("lets a comment link add, answer and resolve threads, which are nested maps", () => {
  const { doc, text } = setup();
  const remote = new Y.Doc();
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
  const step = (change: (store: CommentStore) => void): boolean => {
    const before = Y.encodeStateVector(remote);
    change(new CommentStore(remote));
    const update = Y.encodeStateAsUpdate(remote, before);
    const allowed = isCommentOnlyUpdate(update, doc);
    Y.applyUpdate(doc, update);
    return allowed;
  };
  let id = "";
  expect(step((s) => { id = s.add({ text: remote.getText("content"), from: 0, to: 6, body: "Why?", authorId: "a", authorName: "A" }); })).toBe(true);
  expect(step((s) => s.reply(id, "Because.", "b", "B"))).toBe(true);
  expect(step((s) => s.setResolved(id, true))).toBe(true);
  expect(new CommentStore(doc).list()[0]).toMatchObject({ resolved: true, replies: [expect.objectContaining({ body: "Because." })] });
  expect(text.toString()).toBe("# Plan\n\nShip on Friday.\n");
});

it("still refuses nested writes anywhere but comments", () => {
  const { doc } = setup();
  const remote = new Y.Doc();
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
  const before = Y.encodeStateVector(remote);
  const nested = new Y.Map<unknown>();
  remote.getArray("agentReverts").push([nested]);
  nested.set("restored", true);
  expect(isCommentOnlyUpdate(Y.encodeStateAsUpdate(remote, before), doc)).toBe(false);
  const later = Y.encodeStateVector(remote);
  remote.getText("content").insert(0, "x");
  expect(isCommentOnlyUpdate(Y.encodeStateAsUpdate(remote, later), doc)).toBe(false);
});
