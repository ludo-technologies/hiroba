/**
 * protocol.ts — Hiroba wire-protocol types (client side, v2).
 *
 * This file is the single source of truth for the TypeScript type system.
 * It mirrors PROTOCOL.md exactly. When the protocol changes, update this
 * file first and let the compiler surface every breakage site.
 *
 * v2 splits state into two scopes (PROTOCOL.md §"Two scopes of state"):
 *   - Org   scope → the roster (identity + status + which space), org-wide,
 *     drives the sidebar member list.
 *   - Space scope → positions / proximity / entry-exit / audio, per space,
 *     drives the 2D canvas.
 *
 * All discriminated unions key on the `"t"` field so that exhaustive switch
 * statements compile cleanly under `noImplicitReturns`.
 */

// ---------------------------------------------------------------------------
// Shared entity types
// ---------------------------------------------------------------------------

/** Organization (tenant) identity, received in `welcome`. */
export interface Org {
  id: string;
  name: string;
  /** The decoration set that is up, or null. A server from before
   *  decorations sends none (and ignores `set_decor`); a newer one may name
   *  a set this client does not know — see `isDecor`. */
  decor?: string | null;
}

/** A set of seasonal decorations an admin puts up across the org's rooms. */
export const DECORS = ["christmas", "new_year"] as const;
export type Decor = (typeof DECORS)[number];

export function isDecor(v: unknown): v is Decor {
  return (DECORS as readonly unknown[]).includes(v);
}

/** What a space is for. `team` spaces behave as a single group call. */
export type SpaceKind = "lobby" | "team";

/** A team space's floor plan, fixed at creation. Furniture only — radii and
 *  capacity are the same for every layout. */
export type TeamLayout = "meeting" | "desks" | "lounge" | "cafe" | "library";

/** Layouts from after the first four. A server sends one only to a client
 *  whose `hello` names it; everyone else is shown a meeting room. */
export const NAMED_LAYOUTS: TeamLayout[] = ["library"];

/**
 * Effective member status (server-computed).
 * Priority, highest first: `in_call > dnd > away > active`.
 */
export type Status = "active" | "away" | "dnd" | "in_call";

/**
 * Per-space configuration + identity. Received in `welcome.space`,
 * `welcome.spaces`, `space_snapshot.space`, and `spaces` broadcasts.
 * Clients MUST use these values rather than hard-coded constants.
 */
export interface SpaceDescriptor {
  id: string;
  name: string;
  kind: SpaceKind;
  /** Team spaces only. A server from before layouts sends none. */
  layout?: TeamLayout;
  width: number;
  height: number;
  /** Peers within this distance get a P2P audio link. */
  nearRadius: number;
  /** Hysteresis: P2P link drops only when distance exceeds this. */
  farRadius: number;
  /** Position-broadcast rate in Hz. Throttle `move` sends to this. */
  tickHz: number;
  /** Max simultaneous members in the space. */
  capacity: number;
  /**
   * Walled meeting room on the floor (PROTOCOL.md §proximity — "Meeting
   * room"): everyone inside hears everyone inside at full volume, and the wall
   * is soundproof both ways. Absent on team spaces.
   */
  meetingRoom?: Rect;
  /** Entering takes a knock answered from inside (PROTOCOL.md §"Locked
   *  spaces"). Omitted when unlocked. */
  locked?: boolean;
  /** We own it: we walk in without knocking, and may lock and unlock it. */
  mine?: boolean;
  /** We may delete it (once empty): it is ours, or we are an admin. */
  removable?: boolean;
}

/** An axis-aligned rectangle in world units (top-left origin). */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function rectContains(r: Rect, p: { x: number; y: number }): boolean {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
}

/**
 * A peer as seen in the *current space* (has position).
 * Used in `welcome.peers`, `space_snapshot.peers`, and `space_joined.peer`.
 */
export interface Peer {
  id: string;
  name: string;
  color: string;
  /** Optional uploaded avatar as a small `data:image/...;base64,` URL. */
  avatar?: string;
  x: number;
  y: number;
  muted: boolean;
}

/** What a chat message can be reacted with, in the order a message shows
 *  them. Mirrors the server's `Reaction`. */
export const REACTIONS = ["👍", "❤️", "😂", "🎉", "👀", "🙏"] as const;
export type Reaction = (typeof REACTIONS)[number];

/** One emoji's reactions on a message, as the server shows them to *us*. */
export interface ReactionInfo {
  emoji: Reaction;
  count: number;
  /** We are among them. */
  mine: boolean;
}

/** A file attached to a chat message; `GET /files/{id}` serves it. */
export interface FileInfo {
  id: string;
  name: string;
  /** What the uploader's browser said it is. */
  mime: string;
  /** Bytes. */
  size: number;
}

/** One message in a space's chat, as the server shows it to *us*. */
export interface NoteInfo {
  id: number;
  authorName: string;
  /** The author's avatar colour (`#RRGGBB`) when they posted. */
  authorColor: string;
  text: string;
  /** Unix seconds. */
  ts: number;
  /** We wrote it. */
  mine: boolean;
  /** We may delete it: it is ours, or we are an admin. */
  removable: boolean;
  /** In `REACTIONS` order, emoji nobody chose left out. A server from before
   *  reactions sends none. */
  reactions?: ReactionInfo[];
  /** What is attached; absent when nothing is. The text may then be empty. */
  files?: FileInfo[];
}

/**
 * A roster (org-scoped) member — the sidebar view. Has `spaceId` + `status`
 * instead of a position. Used in `welcome.roster` and `presence.member`.
 */
export interface RosterMember {
  id: string;
  name: string;
  color: string;
  /** Optional uploaded avatar as a small `data:image/...;base64,` URL. */
  avatar?: string;
  spaceId: string;
  status: Status;
  muted: boolean;
}

// ---------------------------------------------------------------------------
// Client → Server messages
// ---------------------------------------------------------------------------

/**
 * First message after connecting: authenticate + join the org.
 * `token` resolves to an org + identity (absent/empty → self-host guest).
 * `name`/`color`/`avatar` optionally override the profile/defaults.
 */
export interface HelloMsg {
  t: "hello";
  token?: string;
  name?: string;
  color?: string;
  /** Uploaded avatar as a small `data:image/...;base64,` URL. */
  avatar?: string;
  /** `NAMED_LAYOUTS`: the later layouts this client draws. */
  layouts?: TeamLayout[];
}

/** Switch the active space. */
export interface EnterSpaceMsg {
  t: "enter_space";
  spaceId: string;
}

/** Create a new team space (FR-14), owned by our account. */
export interface CreateSpaceMsg {
  t: "create_space";
  name: string;
  layout: TeamLayout;
  /** Start it locked (needs an account to own it). */
  locked: boolean;
}

/** Lock or unlock a space we own. */
export interface SetSpaceLockMsg {
  t: "set_space_lock";
  spaceId: string;
  locked: boolean;
}

/** Delete an empty team space, and its chat with it. */
export interface DeleteSpaceMsg {
  t: "delete_space";
  spaceId: string;
}

/** Let in (`admit`) or turn away the member `id` knocking on a locked space. */
export interface KnockAnswerMsg {
  t: "knock_answer";
  id: string;
  admit: boolean;
}

/** Withdraw our pending knock. */
export interface KnockCancelMsg {
  t: "knock_cancel";
}

/** Ask to join the call `to` is in; everyone in it is asked. */
export interface JoinAskMsg {
  t: "join_ask";
  to: string;
}

/** Let in (`admit`) or turn away the member `id` asking to join our call. */
export interface JoinAnswerMsg {
  t: "join_answer";
  id: string;
  admit: boolean;
}

/** Withdraw our pending request to join a call. */
export interface JoinCancelMsg {
  t: "join_cancel";
}

/** Rename the org (admin only). The server answers with `org` to everyone. */
export interface RenameOrgMsg {
  t: "rename_org";
  name: string;
}

/** Put a decoration set up across the org's rooms, or (null) take it down
 *  (admin only). The server answers with `org` to everyone. */
export interface SetDecorMsg {
  t: "set_decor";
  decor: Decor | null;
}

/** Post a message to the current space's chat. */
export interface PostNoteMsg {
  t: "post_note";
  text: string;
  /** Uploads (`POST /files` ids) to attach. */
  files?: string[];
}

/** Delete a message from the current space's chat (author or admin only). */
export interface RemoveNoteMsg {
  t: "remove_note";
  id: number;
}

/** Add our `emoji` to a message in the current space's chat, or take it back. */
export interface ReactMsg {
  t: "react";
  id: number;
  emoji: Reaction;
}

/** Position update, sent at ~tickHz only when the position changed. */
export interface MoveMsg {
  t: "move";
  x: number;
  y: number;
}

/** Microphone mute state change. */
export interface MuteMsg {
  t: "mute";
  muted: boolean;
}

/** Replace our whole profile; validated as in `hello`, and a missing
 *  `avatar` clears it. The server answers with our own `presence`. */
export interface SetProfileMsg {
  t: "set_profile";
  name: string;
  color: string;
  avatar?: string;
}

/** Set user-controllable status flags. Either field may be omitted. */
export interface SetStatusMsg {
  t: "set_status";
  away?: boolean;
  dnd?: boolean;
}

/**
 * WebRTC signaling relay (proximity OR page link). `data` is opaque SDP/ICE;
 * the server fills in `from` before forwarding to `to`.
 */
export interface SignalMsg {
  t: "signal";
  to: string;
  data: SignalData;
}

/** Ask for the org's attachments (answered with `files`). */
export interface ListFilesMsg {
  t: "list_files";
}

/** Wave at a member anywhere in the org — a greeting, no call. */
export interface WaveMsg {
  t: "wave";
  to: string;
}

/** Start a cross-space 1:1 page (rings the target; they accept or decline). */
export interface PageMsg {
  t: "page";
  to: string;
}

/** Accept an incoming page offer from peer `to` (the caller). */
export interface PageAcceptMsg {
  t: "page_accept";
  to: string;
}

/** End a live page, cancel an outgoing ring, or decline an incoming offer. */
export interface PageEndMsg {
  t: "page_end";
  to: string;
}

/** Graceful leave (closing the socket is equivalent). */
export interface ByeMsg {
  t: "bye";
}

/** Liveness probe; the server answers with `pong`. Lets the client notice a
 *  half-open socket (sleep resume, network switch) that TCP alone would only
 *  report minutes later, if ever. */
export interface PingMsg {
  t: "ping";
}

/** Renew the connection's credential with a fresh token for the same org,
 *  subject and role. The server closes a connection when the token it was
 *  opened with expires, unless one of these has moved the deadline on. */
export interface ReauthMsg {
  t: "reauth";
  token: string;
}

/** Union of all messages the client sends to the server. */
export type ClientMsg =
  | HelloMsg
  | EnterSpaceMsg
  | CreateSpaceMsg
  | SetSpaceLockMsg
  | DeleteSpaceMsg
  | KnockAnswerMsg
  | KnockCancelMsg
  | JoinAskMsg
  | JoinAnswerMsg
  | JoinCancelMsg
  | RenameOrgMsg
  | SetDecorMsg
  | PostNoteMsg
  | RemoveNoteMsg
  | ReactMsg
  | MoveMsg
  | MuteMsg
  | SetStatusMsg
  | SetProfileMsg
  | SignalMsg
  | ListFilesMsg
  | WaveMsg
  | PageMsg
  | PageAcceptMsg
  | PageEndMsg
  | ByeMsg
  | PingMsg
  | ReauthMsg;

// ---------------------------------------------------------------------------
// Server → Client messages
// ---------------------------------------------------------------------------

/**
 * Sent once, immediately after `hello`. Carries both scopes: the current
 * space (+ catalog + in-space peers) and the org-wide roster.
 */
export interface WelcomeMsg {
  t: "welcome";
  id: string;
  org: Org;
  you: Peer;
  spaceId: string;
  space: SpaceDescriptor;
  spaces: SpaceDescriptor[];
  /** Peers in the current space only (excludes self), with positions. */
  peers: Peer[];
  /** Org-wide member list (excludes self), with status. */
  roster: RosterMember[];
  /** Capability flag: this server answers `ping` with `pong`, so sustained
   *  pong silence may be treated as a dead connection. Absent on servers
   *  that predate the heartbeat. */
  heartbeat?: boolean;
}

/** Fresh space view sent to the switching client after `enter_space`. */
export interface SpaceSnapshotMsg {
  t: "space_snapshot";
  spaceId: string;
  space: SpaceDescriptor;
  /** Spawn position in the new space. */
  you: { id: string; x: number; y: number };
  peers: Peer[];
}

/** The org was renamed (`rename_org`) or redecorated (`set_decor`). */
export interface OrgMsg {
  t: "org";
  org: Org;
}

/** Space catalog changed (e.g. after `create_space`). Replace the catalog. */
export interface SpacesMsg {
  t: "spaces";
  spaces: SpaceDescriptor[];
}

/**
 * A space's whole chat, oldest first. Follows `welcome` and `space_snapshot`,
 * and is re-sent to the space on every change. A server that never sends it
 * has no chat.
 */
export interface NotesMsg {
  t: "notes";
  spaceId: string;
  notes: NoteInfo[];
  /** We may `react` (we have an account). A server from before reactions
   *  sends none. */
  canReact?: boolean;
}

/** An attachment on the library's shelves: the file, and the message that
 *  carries it. */
export interface ShelvedFile extends FileInfo {
  spaceId: string;
  /** Who posted it, by the name they had then. */
  by: string;
  /** Unix seconds. */
  ts: number;
}

/** Answer to `list_files`: every attachment in the chats we may read, newest
 *  first. */
export interface FilesMsg {
  t: "files";
  files: ShelvedFile[];
}

/** The server takes chat attachments, within these limits. Follows `welcome`;
 *  a server that never sends it takes none. */
export interface AttachmentsMsg {
  t: "attachments";
  /** Largest file, in bytes. */
  maxBytes: number;
  /** Most files on one message. */
  maxPerNote: number;
}

/** Org roster upsert (a member joined or changed). Upsert by `id`. */
export interface PresenceMsg {
  t: "presence";
  member: RosterMember;
}

/** A member disconnected from the org. */
export interface PresenceLeftMsg {
  t: "presence_left";
  id: string;
}

/** A peer entered your current space. */
export interface SpaceJoinedMsg {
  t: "space_joined";
  peer: Peer;
}

/** A peer left your current space (switched away or disconnected). */
export interface SpaceLeftMsg {
  t: "space_left";
  id: string;
}

/**
 * Batched position snapshot, sent on a tick after a position changed (current space).
 * Contains all peers except the recipient. Only positions are updated here.
 */
export interface StateMsg {
  t: "state";
  peers: Array<{ id: string; x: number; y: number }>;
}

/** A peer in your current space changed their microphone mute state. */
export interface PeerMuteMsg {
  t: "mute";
  id: string;
  muted: boolean;
}

/**
 * Which in-space P2P audio links to open or close (computed per space).
 * Sent only when the recipient's proximity set changes.
 */
export interface ProximityMsg {
  t: "proximity";
  connect: Array<{ id: string; initiator: boolean }>;
  disconnect: string[];
}

/** Incoming page offer (to the callee). No media until they accept. */
export interface PageOfferMsg {
  t: "page_offer";
  from: string;
}

/** `from` waved at us. */
export interface WaveFromMsg {
  t: "wave";
  from: string;
}

/** Our wave reached `to`. A wave the server dropped (they are offline or in
 *  do-not-disturb, or we just waved) is never confirmed. */
export interface WavedMsg {
  t: "waved";
  to: string;
}

/** Someone paged us while we were `dnd` or in a call: nothing rang. */
export interface PageMissedMsg {
  t: "page_missed";
  from: string;
}

/** Outgoing page is ringing (to the caller). */
export interface PageRingingMsg {
  t: "page_ringing";
  to: string;
}

/** Open a 1:1 page link (sent to both peers after accept). Same tie-break as proximity. */
export interface PageConnectMsg {
  t: "page_connect";
  peer: string;
  initiator: boolean;
}

/** A page could not be placed / completed. */
export interface PageRejectedMsg {
  t: "page_rejected";
  to: string;
  reason: "dnd" | "busy" | "offline" | "declined" | "timeout";
}

/** A page link ended, or a pending offer was cancelled / timed out. */
export interface PageEndedMsg {
  t: "page_end";
  from: string;
  reason?: "ended" | "cancelled" | "timeout";
}

/** Our `enter_space` into a locked space is waiting for an answer.
 *  Admission arrives as an ordinary `space_snapshot`. */
export interface KnockingMsg {
  t: "knocking";
  spaceId: string;
}

/** Member `id` is knocking on `spaceId`, and it is ours to answer. */
export interface KnockMsg {
  t: "knock";
  id: string;
  spaceId: string;
}

/** Our knock on `spaceId` was turned away. */
export interface KnockRejectedMsg {
  t: "knock_rejected";
  spaceId: string;
  reason: "declined" | "timeout" | "full";
}

/** The knock by `id` is over (answered, withdrawn, timed out, or they left). */
export interface KnockEndMsg {
  t: "knock_end";
  id: string;
}

/** Our `join_ask` is waiting for an answer from the call `to` is in. Being
 *  let in arrives as a `page_connect` per participant. */
export interface JoinAskingMsg {
  t: "join_asking";
  to: string;
}

/** Member `id` is asking to join the call we are in, and it is ours to answer. */
export interface JoinAskedMsg {
  t: "join_ask";
  id: string;
}

/** Our request to join a call was turned away; `ended` is the call being
 *  over before anyone answered. */
export interface JoinRejectedMsg {
  t: "join_rejected";
  reason: "declined" | "timeout" | "ended" | "dnd";
}

/** The request by `id` is over (answered, withdrawn, timed out, or they left). */
export interface JoinEndMsg {
  t: "join_end";
  id: string;
}

/** Relayed WebRTC signaling from another peer. */
export interface ServerSignalMsg {
  t: "signal";
  from: string;
  data: SignalData;
}

/** Answer to a client `ping`. Servers that predate this message ignore the
 *  ping (unknown types are dropped), so its absence alone proves nothing —
 *  the client only arms its dead-connection check after the first pong. */
export interface PongMsg {
  t: "pong";
}

/** A request failed. */
export interface ErrorMsg {
  t: "error";
  code:
    | "auth_failed"
    | "org_suspended"
    | "space_full"
    | "space_limit"
    | "space_exists"
    | "space_locked"
    | "space_occupied"
    | "unknown_space"
    | "forbidden"
    | "org_name"
    | "note_empty"
    | "note_rate"
    | "note_files"
    | "reaction_rate";
  message: string;
}

/** Union of all messages the server sends to the client. */
export type ServerMsg =
  | WelcomeMsg
  | SpaceSnapshotMsg
  | SpacesMsg
  | OrgMsg
  | NotesMsg
  | AttachmentsMsg
  | FilesMsg
  | PresenceMsg
  | PresenceLeftMsg
  | SpaceJoinedMsg
  | SpaceLeftMsg
  | StateMsg
  | PeerMuteMsg
  | ProximityMsg
  | WaveFromMsg
  | WavedMsg
  | PageOfferMsg
  | PageMissedMsg
  | PageRingingMsg
  | PageConnectMsg
  | PageRejectedMsg
  | PageEndedMsg
  | KnockingMsg
  | KnockMsg
  | KnockRejectedMsg
  | KnockEndMsg
  | JoinAskingMsg
  | JoinAskedMsg
  | JoinRejectedMsg
  | JoinEndMsg
  | ServerSignalMsg
  | PongMsg
  | ErrorMsg;

// ---------------------------------------------------------------------------
// WebRTC signaling payloads (`data` field — client-to-client convention)
// ---------------------------------------------------------------------------

export interface OfferData {
  kind: "offer";
  sdp: string;
}

export interface AnswerData {
  kind: "answer";
  sdp: string;
}

export interface CandidateData {
  kind: "candidate";
  candidate: {
    candidate: string;
    sdpMid: string | null;
    sdpMLineIndex: number | null;
  };
}

/** What a video shows: someone's screen share, or their camera. */
export type VideoKind = "screen" | "camera";

/** Which of the sender's outgoing videos is which. Sent alongside track
 *  add/remove so the receiver can label the panel — WebRTC track events alone
 *  can't distinguish screen-share from camera. */
export interface VideoModeData {
  kind: "video-mode";
  /** What the first video is (the screen when both are on), null when none
   *  is. All that a receiver showing a single video reads. */
  mode: VideoKind | null;
  /** The id of the stream each video arrives under, null while it is off.
   *  Absent from a sender on a version that sends a single video: `mode`
   *  then labels its one track. */
  streams?: Record<VideoKind, string | null>;
}

/** "I can show your screen and your camera at once, and play the screen's
 *  sound", sent once when a link opens. A peer that never says so is sent a
 *  single video and no screen audio. */
export interface TwoVideosData {
  kind: "two-videos";
}

/** Discriminated union for all WebRTC signal payloads. */
export type SignalData = OfferData | AnswerData | CandidateData | VideoModeData | TwoVideosData;
