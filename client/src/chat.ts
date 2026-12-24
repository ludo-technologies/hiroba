/**
 * chat.ts — What in a space's chat is news to us. Pure: main.ts keeps the
 * newest id seen and decides what to do about the rest.
 */
import type { NoteInfo } from "./protocol.js";

/** The messages newer than `seenId` that someone else wrote, oldest first. */
export function unreadNotes(notes: NoteInfo[] | null, seenId: number): NoteInfo[] {
  return notes?.filter((n) => n.id > seenId && !n.mine) ?? [];
}

/** Whether `next` brings a message from someone else that `prev` did not
 *  have. `notes` is re-sent whole on a reaction or a deletion too, and those
 *  are not news. Nor is the chat we find on arriving (`prev` null). */
export function bringsNews(prev: NoteInfo[] | null, next: NoteInfo[]): boolean {
  if (prev === null) return false;
  return unreadNotes(next, Math.max(0, ...prev.map((n) => n.id))).length > 0;
}
