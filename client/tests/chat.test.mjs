/**
 * What counts as news in a chat (src/chat.ts): the unread badges and the
 * Dock / taskbar alert follow these.
 *
 * Run via `npm test` (compiles src → .test-build first).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { bringsNews, unreadNotes } from "../.test-build/chat.js";

const note = (id, mine = false) => ({
  id, mine, authorName: "Aoi", authorColor: "#7ac77a", text: "hi", ts: 0, removable: mine,
});

test("unread is what others wrote after the last message seen", () => {
  assert.deepEqual(unreadNotes([note(1), note(2, true), note(3)], 0).map((n) => n.id), [1, 3]);
  assert.deepEqual(unreadNotes([note(1), note(2)], 2), []);
  assert.deepEqual(unreadNotes(null, 0), []);
});

test("a message from someone else is news, our own is not", () => {
  assert.equal(bringsNews([note(1)], [note(1), note(2)]), true);
  assert.equal(bringsNews([], [note(1)]), true);
  assert.equal(bringsNews([note(1)], [note(1), note(2, true)]), false);
});

test("a reaction, a deletion and the chat found on arriving are not news", () => {
  const reacted = { ...note(1), reactions: [{ emoji: "👍", count: 1, mine: false }] };
  assert.equal(bringsNews([note(1)], [reacted]), false);
  assert.equal(bringsNews([note(1), note(2)], [note(1)]), false);
  assert.equal(bringsNews(null, [note(1)]), false);
});
