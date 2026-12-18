# Hiroba Wire Protocol v2

This is the **authoritative contract** between the Hiroba server (`server/`) and
client (`client/`). Both implementations MUST match this document exactly. When
in doubt, this file wins.

v2 introduces **organizations (tenants)**, **multiple spaces** (a lobby + team
spaces) switched at runtime, an always-visible **org-wide roster**, and
**paging** (cross-space 1:1 voice with ring → accept). The proximity/WebRTC mechanics
from v1 are **reused**, now scoped to whichever space a client is currently in.

## Transport

- Single **WebSocket** connection per client, endpoint `GET /ws`.
- All frames are **UTF-8 JSON text frames**. No binary frames.
- Every message is a JSON object with a `"t"` field (string) discriminating the
  message type. Unknown message types MUST be ignored (forward-compat).
- Changes are **additive**: a new message type or a new optional field. A type
  or field a released client sends or reads is not removed, renamed or given
  another meaning, so a server always works with clients older than itself.
- The server also serves `GET /health` → `200 OK` body `ok` for liveness checks.
- Chat attachments travel over HTTP on the same host, never the WebSocket:
  see [Attachments](#attachments-http).

## Two scopes of state

The protocol carries two distinct kinds of state. Keeping them separate is the
core of v2:

| Scope     | What it is                                             | Who receives it                     |
|-----------|--------------------------------------------------------|-------------------------------------|
| **Org**   | The roster: every member's identity + status + which space they're in | **all** connected members of the org |
| **Space** | Positions, proximity, per-space peer entry/exit, audio | only members **currently in that space** |

A client is connected to exactly **one org** and present in exactly **one space**
at a time. The sidebar member list is driven by *org* messages; the 2D canvas is
driven by *space* messages.

## Identifiers & units

- `id`: peer identifier assigned by the server, one per connection. JSON
  **string** (e.g. `"7"`). Unique within the lifetime of the server process,
  never reused. Used both for the roster and for in-space positions/WebRTC.
- `org`: organization (tenant) identifier. JSON string.
- `spaceId`: space identifier, unique within an org. JSON string. The lobby has
  the well-known id `"lobby"`.
- Coordinates `x`, `y`: floating-point **world units**, per space. Origin
  top-left. A space is a rectangle `[0, width] × [0, height]`.
- `color`: CSS hex string `"#RRGGBB"`.
- `name`: display name, 1–32 chars after trimming. Server truncates/sanitizes.
- `muted`: boolean. A peer starts **muted** (`true`).
- `status`: one of `"active" | "away" | "dnd" | "in_call"` (server-computed; see
  §Presence & status).

## Authentication

The `token` carried in `hello` is resolved by the server to an org + identity:

- **Hosted**: `token` is a session token the desktop app obtains out-of-band via
  the OAuth/OIDC flow (browser round-trip). The server validates it and derives
  the org, a stable user identity, and a default name/color from the profile.
  The token MUST name its org (`org` claim): one without, or with an empty one,
  is rejected (`auth_failed`).
- **Self-host (guest)**: `token` MAY be empty/absent. The server places the
  client in its single configured org as a guest, using the supplied
  `name`/`color`.

A token MAY carry a `role` claim, which today governs only the space chat
(`post_note` / `remove_note`):

| Mode | Role |
|---|---|
| Hosted, `role` = `admin` / `member` / `guest` | as claimed |
| Hosted, no `role` claim (e.g. a third-party OIDC token) | `member` |
| Hosted, any other `role` value | the token is rejected (`auth_failed`) |
| Self-host (guest) | `admin` for everyone — there are no accounts to tell apart |

The OAuth flow itself is out of scope for the wire protocol; only the resulting
`token` crosses the wire. Auth failure closes the socket after an `error` frame.

## Space configuration (server-authoritative)

Each space carries its own config, sent in `welcome` (current space) and in the
space catalog. Defaults:

| field        | lobby default | team default        | meaning                                              |
|--------------|---------------|---------------------|------------------------------------------------------|
| `width`      | 800           | 800                 | world width in units                                 |
| `height`     | 600           | 600                 | world height in units                                |
| `nearRadius` | 150           | ≥ space diagonal    | distance ≤ this ⇒ peers are "near" ⇒ audio connects  |
| `farRadius`  | 180           | ≥ space diagonal    | distance ≥ this ⇒ peers disconnect (hysteresis)      |
| `tickHz`     | 12            | 12                  | server position-broadcast rate (NFR-04: 10–15 Hz)    |
| `capacity`   | 10            | 10                  | max simultaneous members in the space                |
| `meetingRoom`| `{x,y,w,h}`   | absent              | walled room on the floor, world units (see below)    |

**Team spaces set `nearRadius`/`farRadius` to at least the space diagonal**, so
every member is always "near" everyone else → the space behaves as a single
group call. The **lobby** uses normal radii, so voice fades in by proximity as
in v1. The proximity engine and hysteresis are otherwise identical; only the
radii differ.

Proximity uses **hysteresis**: connect when distance crosses below `nearRadius`,
disconnect only when it rises above `farRadius`. Proximity is computed
**independently within each space**; peers in different spaces never connect.

**Meeting room.** The lobby carries one walled room, `meetingRoom`, as a
rectangle in world units (the lobby's top-right: `{ x: 480, y: 36, w: 280,
h: 228 }` on the default 800×600 floor). Its wall overrides distance: two
peers both inside the rectangle are near however far apart they stand, and a
peer inside is never near a peer outside — the server emits `disconnect` the
tick one of them crosses the wall, and the client plays peers inside at full
gain with no distance falloff. The client draws the walls from this
same rectangle, so the picture and the audio boundary cannot disagree.
Arrivals never spawn inside it.

## Space descriptor

Used in `welcome.spaces`, `welcome.space`, and `spaces` broadcasts:
```json
{ "id": "lobby", "name": "Lobby", "kind": "lobby",
  "width": 800, "height": 600, "nearRadius": 150, "farRadius": 180,
  "tickHz": 12, "capacity": 10,
  "meetingRoom": { "x": 480, "y": 36, "w": 280, "h": 228 } }
```
`kind` is `"lobby"` or `"team"`. `meetingRoom` is present on the lobby only
(§Space configuration — "Meeting room"). A team space carries `layout` — its
floor plan, one of `"meeting"`, `"desks"`, `"lounge"`, `"cafe"`, `"library"`,
fixed at creation. It changes only furniture and seats, never radii or capacity. The
lobby has no `layout`.

A team space may also carry `locked: true` — entering it takes a knock (see
§Locked spaces) — and `mine: true`, computed per recipient: they own it,
which lets them in without knocking and lets them lock and unlock it — and
`removable: true`, also per recipient: they may delete it (`delete_space`).
All three are omitted when false. Whose a space is never crosses the wire otherwise.

## Locked spaces

A team space created by a member with an account (a token `sub`, and a role
other than `guest`) is **owned** by that account; the lobby, the seeded `dev`
and spaces created without an account have no owner and can never be locked.
The owner locks and unlocks it (`set_space_lock`, or `locked` on
`create_space`). A lock only guards the door: whoever is inside stays.

An `enter_space` into a locked space goes straight in for the owner, for an
account already inside (another device), and for an account whose
connection dropped inside it within the last five minutes (the reconnect).
Anyone else **knocks**:

1. The knock is put to the owner — every connection of theirs — while they
   are online, otherwise to everyone inside. With nobody to put it to, the
   `enter_space` is refused with `error` code `space_locked`.
2. Those asked receive `knock{id, spaceId}`; the knocker receives
   `knocking{spaceId}`.
3. The first `knock_answer` from someone asked settles it, and everyone asked
   receives `knock_end{id}`. Admitted, the knocker is moved in exactly as by
   `enter_space` (an ordinary `space_snapshot`, then `notes`) — unless the
   space filled meanwhile, which ends it as `knock_rejected{spaceId, reason:
   "full"}`. Turned away, they receive `knock_rejected{reason: "declined"}`.
4. Unanswered for 30 seconds, it ends with `knock_rejected{reason:
   "timeout"}`. The knocker withdraws it with `knock_cancel`, by entering any
   other space or knocking on one, or by disconnecting; those asked then
   receive `knock_end`. An `enter_space` elsewhere that is refused (full,
   unknown, `space_locked`) leaves it pending.

A member has at most one knock pending; another `enter_space` into the same
space while it is pending is answered with `knocking` again, nothing more.

## Roster member descriptor

Used in `welcome.roster` and `presence`:
```json
{ "id": "3", "name": "Ren", "color": "#e0708a", "avatar": "data:image/webp;base64,…",
  "spaceId": "dev", "status": "active", "muted": false }
```
`spaceId` is the space the member is currently in. `status` is the effective
status (see §Presence & status). `avatar` is an optional user-uploaded profile
photo as a small `data:image/(png|jpeg|webp);base64,` URL (≤ 64 KB; validated
server-side, omitted when the member has none).

## Peer descriptor (space-scoped)

Used in `welcome.peers` and `space_joined`. This is the in-space view (has
position); the roster view (above) has status instead. `avatar` is optional,
same shape and rules as in the roster descriptor.
```json
{ "id": "3", "name": "Ren", "color": "#e0708a", "avatar": "data:image/webp;base64,…",
  "x": 400, "y": 220, "muted": false }
```

---

## Client → Server messages

### `hello` — authenticate and join the org (first message a client sends)
```json
{ "t": "hello", "token": "…opaque session token…", "name": "Aoi", "color": "#4f9dde",
  "avatar": "data:image/webp;base64,…", "layouts": ["library"] }
```
`layouts` names the layouts this client draws beyond the first four (`meeting`,
`desks`, `lounge`, `cafe`). A team space in any other layout is described as
`"meeting"` to a client that did not name it. Unknown names are ignored.

`token` is optional for self-host guests. `name`/`color`/`avatar` are optional
overrides of the profile/defaults. `avatar` is a user-uploaded profile photo as
a `data:image/(png|jpeg|webp);base64,` URL; the server drops it silently unless
it is well-formed and ≤ 64 KB. Server responds with `welcome`, then notifies
the org with `presence`. The client lands in the lobby by default.

### `enter_space` — switch the active space
```json
{ "t": "enter_space", "spaceId": "dev" }
```
Server moves the client out of its current space and into `spaceId`: it tears
down that client's in-space proximity links, sends a fresh space snapshot
(`welcome`-shaped subset, see `space_snapshot`), and broadcasts a `presence`
update (new `spaceId`) to the org. Peers left behind in the old space receive
**both** `space_left` and a `proximity` disconnect for the mover (see
§`proximity` — "Isolation guarantee"). Rejected with `error` if the space is
full or unknown. A locked space the client may not walk into is knocked on
instead (§Locked spaces).

A live **page** link deliberately survives the switch — an explicit 1:1 call is
not hung up by moving rooms (see §`page`).

### `create_space` — create a new team space (FR-14)
```json
{ "t": "create_space", "name": "Design", "layout": "desks", "locked": true }
```
`layout` is optional and defaults to `"meeting"` (clients from before layouts
omit it). `locked` is optional and defaults to `false`. Server creates a team
space owned by the requester's account (§Locked spaces), assigns a `spaceId`,
and broadcasts the updated catalog via `spaces` to the org. A name already in
use is rejected with `error` code `space_exists`; `locked` from a requester
without an account to own the space, with `forbidden`. (Permission to create
may be restricted; see requirements §9.)

### `set_space_lock` — lock or unlock a space (its owner only)
```json
{ "t": "set_space_lock", "spaceId": "team3", "locked": true }
```
The server persists it and broadcasts the catalog via `spaces`. Anyone but the
owner — and any space without one — gets `error` code `forbidden`. Pending
knocks are left to their answer.

### `delete_space` — delete an empty team space (its owner or an admin)
```json
{ "t": "delete_space", "spaceId": "team3" }
```
The server deletes the space and its chat, and broadcasts the catalog via
`spaces`. Only a team space can be deleted — never the lobby — and only by its
owner or an admin (`removable` on the descriptor); anyone else gets `error`
code `forbidden`. A space with somebody inside is refused with
`space_occupied`, an unknown one with `unknown_space`. A knock pending on it
ends as `knock_rejected{reason: "declined"}`.

### `knock_answer` — let in or turn away a knocker
```json
{ "t": "knock_answer", "id": "9", "admit": true }
```
`id` is the knocker. Only someone the knock was put to may answer; anything
else (a knock already settled, or never put to the sender) is ignored.

### `knock_cancel` — withdraw your pending knock
```json
{ "t": "knock_cancel" }
```

### `rename_org` — rename the org (admin only)
```json
{ "t": "rename_org", "name": "Acme Corp" }
```
The trimmed name must be 1–64 characters (else `error` code `org_name`). The
server broadcasts the new name via `org` to the org; anyone but an admin gets
`error` code `forbidden`. The org's `id` never changes.

### `set_decor` — decorate the org's rooms (admin only)
```json
{ "t": "set_decor", "decor": "christmas" }
```
`decor` is `"christmas"`, `"new_year"`, or `null` to take the decorations
down. One set is up at a time, in every space of the org; what it looks like
and where it goes is the client's. The server broadcasts the change via `org`
to the org; anyone but an admin gets `error` code `forbidden`. A server from
before decorations ignores the message, and its `org` carries no `decor`.

### `post_note` — post a message to the current space's chat
```json
{ "t": "post_note", "text": "Back at 15:00", "files": ["991ea4e8221535b2df84cd495dd72beb"] }
```
Every space has one chat. The server flattens `text` to one line, trims it and
cuts it at 500 characters. `files` (optional) attaches uploads by the ids
`POST /files` returned, in this order: up to `attachments.maxPerNote`, each a
pending upload of this org named once, else `error` code `note_files` and
nothing is posted. A message needs text or a file: neither is `error` code
`note_empty`. A chat
keeps its newest 200 messages — posting past that takes the oldest down, and
that is the only expiry. One post per member per second, else `note_rate`. On
success the chat is sent to everyone in the space via `notes` (sender
included).

### `remove_note` — delete a message from the current space's chat
```json
{ "t": "remove_note", "id": 12 }
```
Allowed for the message's author (same token `sub`) and for an `admin`; anyone
else gets `error` code `forbidden`. An `id` that is no longer in the chat is not
an error: the requester is re-sent `notes`. On success `notes` goes to the space.

### `list_files` — ask for the org's attachments
```json
{ "t": "list_files" }
```
Answered with `files`, to the requester only.

### `react` — add or take back a reaction on a message in the current space's chat
```json
{ "t": "react", "id": 12, "emoji": "👍" }
```
`emoji` is one of `👍` `❤️` `😂` `🎉` `👀` `🙏` (the heart with its U+FE0F); any
other value makes the message unparseable, so it is ignored. Adds the
requester's reaction, or removes it if they had already reacted with that
emoji. Reactions belong to the token `sub`, so a requester without one
(a server running without accounts) gets `error` code `forbidden`. One
reaction per member per half second, else `reaction_rate`. An `id` that is no
longer in the chat is treated as in `remove_note`. On success `notes` goes to
the space; a message's reactions go when it does.

### `move` — update own position within the current space (~tickHz, only when moving)
```json
{ "t": "move", "x": 812.0, "y": 430.5 }
```
Server clamps to the current space's bounds. Not echoed back to the sender.

### `mute` — change own mic state
```json
{ "t": "mute", "muted": false }
```
Broadcast to the current space (`mute`, server→client) **and** reflected in the
org roster via `presence`.

### `set_status` — set user-controllable status flags
```json
{ "t": "set_status", "away": true, "dnd": false }
```
Either field MAY be omitted (partial update). The server computes the effective
`status` (§Presence & status) and broadcasts a `presence` update to the org.
Clients SHOULD set `away: true` when they dim themselves on idle (NFR-01).

### `set_profile` — replace own name, colour and avatar
```json
{ "t": "set_profile", "name": "Aoi", "color": "#4f9dde", "avatar": "data:image/webp;base64,…" }
```
The whole profile, validated as in `hello`; a missing `avatar` clears it. The
server broadcasts `presence` to the org — the sender included, as the
confirmation of what was kept — and re-sends `space_joined` to the others in
the sender's space.

### `signal` — relay a WebRTC signaling payload to one peer
```json
{ "t": "signal", "to": "3", "data": { "...": "opaque SDP or ICE" } }
```
`data` is opaque and relayed verbatim. The server fills in `from` and delivers a
server→client `signal` to peer `to`. Used for **both** in-space proximity links
and page links, and relayed **only over a link the server opened**: an
accepted page, or a proximity pair it currently holds linked (§proximity).
Dropped silently otherwise — `to` not connected, the pair not linked (another
space, out of earshot, across the meeting-room wall, or not yet told to
`connect`), or either peer `dnd` without a page link (§Presence & status).

### `wave` — wave at a member
```json
{ "t": "wave", "to": "9" }
```
A greeting across the org: no ring, no media, nothing to answer. `to` receives
`wave{from}` and the sender receives `waved{to}`. Dropped silently — neither
frame is sent — when `to` is offline or `dnd`, when `to` is the sender, or
within 3 seconds of the sender's last wave that went through.

### `page` — start a cross-space 1:1 page (FR-10)
```json
{ "t": "page", "to": "9" }
```
If `to` is offline, `dnd`, or already in a call, the server replies
`page_rejected` (`reason`: `"offline"` | `"dnd"` | `"busy"`); a `dnd` or busy
callee is not rung but receives `page_missed{from}`. Otherwise the
server places a **ring** (no media yet):
- callee receives `page_offer{from}`
- caller receives `page_ringing{to}`

The callee must **accept** (`page_accept`) or **decline** (`page_end`). If they
do neither within ~25s the server auto-declines (`page_rejected` with
`reason: "timeout"` to the caller; `page_end` to the callee).

**A live page survives space switches — by design.** A page is an explicit,
mutually accepted 1:1 call; moving rooms does not hang it up (stepping into a
quiet room to keep talking is a supported flow). It ends only on `page_end`,
disconnect, or ring timeout. Because this is the one path where voice crosses
rooms, clients MUST make a live call unmistakable in the UI (the "in call"
state with one-click hang-up), including after either side changes space.
Decided in issue #2 — option (c): keep the call alive, surface it loudly,
rather than auto-ending on `enter_space`.

### `page_accept` — accept an incoming page offer
```json
{ "t": "page_accept", "to": "3" }
```
`to` is the caller. On success the server instructs **both** peers to open a
1:1 WebRTC link (`page_connect`, with initiator tie-break) and sets both to
`in_call`. The audio link uses the same `signal` relay as proximity. Both
peers' clients SHOULD go voice-live after connect (auto-unmute is a client
policy). The UI shows "in call" with one-click hang-up.

### `page_end` — end a live page, cancel a ring, or decline an offer
```json
{ "t": "page_end", "to": "9" }
```
- **Live link:** server relays `page_end{from}` to the other peer and clears
  both peers' `in_call` (broadcasting `presence`).
- **Outgoing ring (caller cancels):** clears the pending offer; callee gets
  `page_end{from}`.
- **Incoming offer (callee declines):** clears the pending offer; caller gets
  `page_rejected{to, reason: "declined"}`.

### `join_ask` — ask to join a live call
```json
{ "t": "join_ask", "to": "9" }
```
**Joining a live call.** A call is everyone reachable from a member over page
links. Someone in no call asks to join the one `to` is in: every member of
that call receives `join_ask{id}` and the asker `join_asking{to}`. No link is
opened, so nothing is relayed and the asker hears nothing, until one of them
answers. A yes gives the asker a page link to **everyone** in the call
(`page_connect` on both ends of each new link, then `presence` with
`in_call`); from then on it is an ordinary call of page links, each ended with
`page_end`.

If `to` is `dnd` or in no call, the server replies `join_rejected` (`reason`:
`"dnd"` | `"ended"`). A request from a member already in a call, or to an
unknown member, is ignored. One request per member: asking again replaces the
earlier one. Unanswered for ~30s it is turned away (`"timeout"`); it is
withdrawn when the asker enters a call of their own or leaves, and turned away
as `"ended"` when nobody it was put to is in a call any more.

### `join_answer` — let someone into your call, or turn them away
```json
{ "t": "join_answer", "id": "9", "admit": true }
```
`id` is the asker. Only someone the request was put to, and still in a call,
may answer; the first answer settles it for everyone. Anything else is ignored.

### `join_cancel` — withdraw your pending request to join
```json
{ "t": "join_cancel" }
```

### `bye` — leave the org (optional; closing the socket is equivalent)
```json
{ "t": "bye" }
```

### `ping` — liveness probe
```json
{ "t": "ping" }
```
The server answers immediately with `pong`. Lets a client detect a half-open
socket (sleep resume, network switch) that TCP alone would only surface
minutes later, if ever. Servers that predate this message ignore it (unknown
types are dropped), so clients must not treat a missing `pong` as a dead
connection unless the server declared the capability (`heartbeat: true` in
`welcome`) or has already answered a `ping` on that socket.

### `reauth` — renew the connection's credential
```json
{ "t": "reauth", "token": "<fresh JWT>" }
```
With JWT/OIDC auth, the token `hello` carried admits the connection only until
it expires (`exp`, plus the server's 60-second leeway); the server then closes
the socket. To stay connected past that, a client sends a fresh token for the
**same** org, subject and role before then, and the deadline moves to the new
token's expiry. A token that fails verification, or names a different org,
subject or role, closes the socket. Guest mode has no token and no deadline.
Servers that predate this message ignore it, and do not expire connections.

---

## Server → Client messages

### `welcome` — sent once, immediately after a successful `hello`
```json
{
  "t": "welcome",
  "id": "7",
  "org": { "id": "ludo", "name": "Ludo", "decor": null },
  "you":  { "id": "7", "name": "Aoi", "color": "#4f9dde", "x": 800, "y": 600, "muted": true },
  "spaceId": "lobby",
  "space": { "id": "lobby", "name": "Lobby", "kind": "lobby", "width": 800, "height": 600, "nearRadius": 150, "farRadius": 180, "tickHz": 12, "capacity": 10 },
  "spaces": [
    { "id": "lobby", "name": "Lobby", "kind": "lobby", "width": 800, "height": 600, "nearRadius": 150, "farRadius": 180, "tickHz": 12, "capacity": 10 },
    { "id": "dev", "name": "Dev", "kind": "team", "width": 800, "height": 600, "nearRadius": 1100, "farRadius": 1100, "tickHz": 12, "capacity": 10 }
  ],
  "peers": [
    { "id": "3", "name": "Ren", "color": "#e0708a", "x": 400, "y": 220, "muted": false }
  ],
  "roster": [
    { "id": "3", "name": "Ren", "color": "#e0708a", "spaceId": "lobby", "status": "active", "muted": false },
    { "id": "9", "name": "Sora", "color": "#7ac77a", "spaceId": "dev", "status": "in_call", "muted": false }
  ],
  "heartbeat": true
}
```
- `you` is the joiner's own descriptor (with server-chosen spawn coords in the
  current space).
- `space` is the current space's config; `spaces` is the full catalog.
- `peers` is the roster of the **current space only** (excludes self), with
  positions.
- `roster` is the **org-wide** member list (excludes self), with status.
- `heartbeat` is a capability flag: this server answers `ping` with `pong`,
  so the client may treat sustained pong silence as a dead connection. Absent
  on servers that predate the heartbeat.

### `space_snapshot` — fresh space view after `enter_space`
```json
{
  "t": "space_snapshot",
  "spaceId": "dev",
  "space": { "id": "dev", "name": "Dev", "kind": "team", "width": 800, "height": 600, "nearRadius": 1100, "farRadius": 1100, "tickHz": 12, "capacity": 10 },
  "you": { "id": "7", "x": 400, "y": 300 },
  "peers": [ { "id": "9", "name": "Sora", "color": "#7ac77a", "x": 200, "y": 150, "muted": false } ]
}
```
Sent to the switching client only. `you.x/you.y` is the spawn position in the
new space. `peers` is that space's current roster (excluding self).

### `knocking` — your knock on a locked space is waiting
```json
{ "t": "knocking", "spaceId": "team3" }
```
To the knocker (§Locked spaces). Admission arrives as a `space_snapshot` for
that space; anything else as `knock_rejected`.

### `knock` — someone is knocking on a locked space
```json
{ "t": "knock", "id": "9", "spaceId": "team3" }
```
To those it is put to: the owner, or — while the owner is offline — everyone
inside. Answer with `knock_answer`. Clients SHOULD request OS attention, as
for `page_offer`.

### `knock_rejected` — your knock was turned away
```json
{ "t": "knock_rejected", "spaceId": "team3", "reason": "declined" }
```
`reason` is `"declined"`, `"timeout"`, or `"full"` (let in, but the space
filled up meanwhile). To the knocker.

### `knock_end` — a knock is over
```json
{ "t": "knock_end", "id": "9" }
```
To everyone the knock by `id` was put to, the one who answered included: it
was answered, withdrawn, timed out, or the knocker left. Dismiss it.

### `org` — the org was renamed (`rename_org`) or redecorated (`set_decor`)
```json
{ "t": "org", "org": { "id": "acme", "name": "Acme Corp", "decor": "christmas" } }
```
Broadcast to the whole org. `decor` is the set that is up, or `null`; a
client that does not know a set shows none.

### `spaces` — space catalog changed (e.g. after `create_space`)
```json
{ "t": "spaces", "spaces": [ { "id": "lobby", "...": "…" }, { "id": "design", "...": "…" } ] }
```
Broadcast to the whole org. Clients replace their catalog.

### `notes` — a space's chat
```json
{ "t": "notes", "spaceId": "lobby", "canReact": true, "notes": [
  { "id": 12, "authorName": "Aoi", "authorColor": "#7ac77a", "text": "Back at 15:00", "ts": 1789651200, "mine": true, "removable": true,
    "reactions": [ { "emoji": "👍", "count": 2, "mine": true } ],
    "files": [ { "id": "991ea4e8221535b2df84cd495dd72beb", "name": "plan.png", "mime": "image/png", "size": 48213 } ] }
] }
```
Always the whole chat, oldest first; clients replace theirs. Sent to a client
right after `welcome` and after each `space_snapshot`, and to everyone in the
space whenever the chat changes. `authorColor` is the author's avatar colour
when they posted. `ts` is Unix seconds. `mine` and `removable` are computed
per recipient (`mine`: their own message; `removable`: their own, or they are
an admin) — the author's `sub` never crosses the wire. `reactions` lists each
emoji someone reacted with, in the order `react` lists them, with how many
and whether the recipient is among them (`mine`); whose they are never
crosses the wire either. `canReact` says whether the recipient may `react`
(they have a `sub`). Servers from before reactions send neither field.
`files` lists what is attached (absent when nothing is): each is fetched from
`GET /files/{id}`, `name` and `mime` are what the uploader said, `size` is in
bytes. A message with files may have an empty `text`. A client MUST ignore a `notes` whose `spaceId` is not its current
space, and a client that never receives one shows no chat.

### `attachments` — this server takes chat attachments
```json
{ "t": "attachments", "maxBytes": 10485760, "maxPerNote": 4 }
```
Sent once, right after `welcome`, by a server that stores files
(`HIROBA_FILES`). `maxBytes` is the largest file `POST /files` takes and
`maxPerNote` the most `post_note.files` may name. A client that never receives
one MUST NOT offer attaching; messages may still carry `files` from when the
server did.

### `files` — the org's attachments
```json
{ "t": "files", "files": [
  { "id": "9f…", "name": "plan.pdf", "mime": "application/pdf", "size": 48213,
    "spaceId": "dev", "by": "Aoi", "ts": 1766000000 } ] }
```
Answer to `list_files`: every attachment in the chats the recipient may read
(the space they are in, and each one they would enter without a knock), newest
message first. `by` is the author's name when they posted, `ts` the message's
time. Not pushed: a client asks again to see what changed.

### `presence` — org roster upsert (a member joined or changed)
```json
{ "t": "presence", "member": { "id": "9", "name": "Sora", "color": "#7ac77a", "spaceId": "dev", "status": "away", "muted": true } }
```
Broadcast to the whole org whenever a member joins, switches space, changes
mute, changes status, or changes profile. Clients upsert by `id`. A member
receives their own only after `set_profile`.

### `presence_left` — a member disconnected from the org
```json
{ "t": "presence_left", "id": "9" }
```
Remove the member from the roster. (Whether to keep offline members listed is a
client/product choice; the wire simply reports disconnect.)

### `space_joined` — a peer entered **your current space**
```json
{ "t": "space_joined", "peer": { "id": "9", "name": "Sora", "color": "#7ac77a", "x": 520, "y": 320, "muted": true } }
```
Sent again for a peer already present when they change profile (`set_profile`).
Clients upsert by `id`.

### `space_left` — a peer left **your current space** (switched away or disconnected)
```json
{ "t": "space_left", "id": "9" }
```
This concerns the 2D view only. The peer may still be in the org roster (they
switched to another space) — that is reflected separately by `presence`.
Audio teardown does **not** ride on this message: the server delivers a
`proximity` disconnect for the departing peer alongside it (see §`proximity` —
"Isolation guarantee").

### `state` — batched position snapshot for your current space (at most ~tickHz)
```json
{ "t": "state", "peers": [ { "id": "3", "x": 410.0, "y": 225.0 } ] }
```
Contains every peer in your current space **except** the recipient. Positions
only. Sent on a tick only when a position in the space changed since the last
`state` queued for you (someone moved or arrived), so a still space sends
none; one the server had to drop is sent again on the next tick.

### `mute` — a peer in your current space changed mic state
```json
{ "t": "mute", "id": "3", "muted": true }
```

### `proximity` — which in-space P2P audio links to open/close
```json
{
  "t": "proximity",
  "connect":    [ { "id": "3", "initiator": true } ],
  "disconnect": [ "9" ]
}
```
Sent only when the recipient's in-space proximity set changes. For each
`connect` entry, if `initiator` is `true` this client creates the WebRTC offer;
otherwise it waits for one. **Tie-break (server-enforced):** in any near pair the
peer with the **numerically smaller id** is the initiator (avoids glare).
`disconnect` lists peer ids whose link MUST be torn down. Computed per space.
A member with `dnd` set never appears in `connect`, and setting `dnd` while
linked emits `disconnect` for those links to both sides on the next tick
(§Presence & status).

**Isolation guarantee (server-authoritative links).** Proximity voice reaches
exactly the pairs the server linked: `signal` is relayed only between peers
that currently hold a `connect` from it (or an accepted page link), so neither
another space nor the far side of the room — nor a peer that was simply never
told to connect — can open media to a member. Positions and proximity are
computed strictly per space, and when a peer leaves a space (`enter_space` or
disconnect) the server drops its links at once and emits a `proximity`
disconnect for that peer to everyone left behind — in addition to
`space_left`. Clients MUST treat this `disconnect` as the authoritative order
to close the P2P link, and MUST accept it idempotently (a `disconnect` for a
peer with no open link is a no-op). The disconnect may name peers beyond the
recipient's current proximity set; that is intentional, since only the client
knows which links are actually open. Clients MUST NOT open a peer connection
on a `signal` from a peer they hold no link with: a current server never
delivers one (the `connect` is queued first, in the same tick), and answering
one from an older server would hand the microphone to whoever sent it.

### `page_offer` — incoming page (to the callee)
```json
{ "t": "page_offer", "from": "3" }
```
Someone is calling you. Show accept/decline UI; do **not** open WebRTC yet.
Decline with `page_end{to: from}`; accept with `page_accept{to: from}`.
Clients SHOULD play a ringtone and request OS attention (Dock bounce / taskbar
flash) so an unfocused window is not a silent miss — unanswered rings time out
server-side (~25s) as a decline.

### `wave` — someone waved at you
```json
{ "t": "wave", "from": "3" }
```
Nothing is pending and nothing needs answering. Clients SHOULD show who it
was, play a short sound, and offer to wave back.

### `waved` — your wave went through (to the sender)
```json
{ "t": "waved", "to": "9" }
```
Clients SHOULD show a wave as sent only on this frame: a wave the server
dropped (§`wave`) is never confirmed.

### `page_missed` — someone paged you while you could not be rung
```json
{ "t": "page_missed", "from": "3" }
```
To a callee who was `dnd` or in a call when `from` paged them (the caller got
`page_rejected`). Nothing rings and nothing is pending. Clients SHOULD keep it
as a missed call, without sound, so it is found once the focus or the call is
over.

### `page_ringing` — outgoing page is ringing (to the caller)
```json
{ "t": "page_ringing", "to": "9" }
```
Your page to `to` is waiting. Cancel with `page_end{to}`.

### `page_connect` — open a 1:1 page link (sent to both peers after accept)
```json
{ "t": "page_connect", "peer": "3", "initiator": true }
```
Establish a 1:1 WebRTC link to `peer` using the `signal` relay. Same initiator
tie-break as proximity. Mark this as a **page** link (cross-space, shown as "in
call"), distinct from proximity links. Clients SHOULD go voice-live after connect.

### `page_rejected` — a page could not be placed or completed
```json
{ "t": "page_rejected", "to": "9", "reason": "dnd" }
```
`reason` is `"dnd"`, `"busy"`, `"offline"`, `"declined"`, or `"timeout"`. Sent to the
caller only.

### `page_end` — a page link ended or a pending offer was cleared
```json
{ "t": "page_end", "from": "9", "reason": "timeout" }
```

`reason` is `ended` for a live hang-up/disconnect, `cancelled` when the caller
cancels a pending offer, or `timeout` when the callee did not answer. Clients
should surface `timeout` to the callee as a missed call.
Tear down the page link to `from`, or dismiss a pending `page_offer` from
`from`. Sent when the peer hangs up, cancels, disconnects, or the ring times out.

### `join_asking` — your request to join a call is waiting
```json
{ "t": "join_asking", "to": "9" }
```
To the asker. Being let in arrives as `page_connect`, one per member of the
call. Withdraw with `join_cancel`.

### `join_ask` — someone is asking to join your call
```json
{ "t": "join_ask", "id": "3" }
```
To everyone in the call. Answer with `join_answer{id, admit}`. Clients SHOULD
announce it quietly (it is put to people who are talking) rather than ring.

### `join_rejected` — your request to join was turned away
```json
{ "t": "join_rejected", "reason": "declined" }
```
`reason` is `"declined"`, `"timeout"`, `"ended"` (the call was over before
anyone answered), or `"dnd"`. To the asker.

### `join_end` — a request to join is over
```json
{ "t": "join_end", "id": "3" }
```
To everyone the request by `id` was put to, the one who answered included: it
was answered, withdrawn, timed out, or the asker left. Dismiss it.

### `signal` — relayed WebRTC signaling from another peer
```json
{ "t": "signal", "from": "3", "data": { "...": "opaque" } }
```

### `pong` — echo of a client `ping`
```json
{ "t": "pong" }
```

### `error` — a request failed
```json
{ "t": "error", "code": "space_full", "message": "Team is full (5/5)." }
```
Codes: `auth_failed`, `org_suspended`, `space_full`, `space_limit`,
`space_exists`, `space_locked`, `space_occupied`, `unknown_space`, `forbidden`, `org_name`, `note_empty`, `note_rate`,
`note_files`, `reaction_rate`. On
`auth_failed` or `org_suspended`, the server
closes the socket after sending this frame.

---

## Attachments (HTTP)

Files attached to chat messages are uploaded and fetched over HTTP on the
WebSocket's host (`ws://host/ws` → `http://host/files`). A server without
`HIROBA_FILES` answers both with `404`.

### `POST /files?name=<file name>` — upload
The file is the request body, its type the `Content-Type` header, and
`Authorization: Bearer <token>` the same token `hello` carries (none in guest
mode). The upload belongs to the token's org.

```json
{ "id": "991ea4e8221535b2df84cd495dd72beb", "name": "plan.png", "mime": "image/png", "size": 48213 }
```
`name` comes back without path separators or control characters, cut at 120
characters; `mime` lowercased and without parameters, or
`application/octet-stream` when it is not a media type. An upload waits 10
minutes for a `post_note` to attach it and is deleted otherwise.

| Status | Meaning |
|--------|---------|
| `400`  | Empty body, or no `name`. |
| `401`  | The token was refused. |
| `413`  | Larger than `attachments.maxBytes`. |
| `429`  | The org has 32 uploads waiting to be attached. |
| `507`  | The org's files would pass its quota (`HIROBA_FILES_ORG_MB`). |

### `GET /files/{id}` — download
No token: the id is 128 random bits and is only ever sent to members who can
read the message it is attached to. `image/png`, `image/jpeg`, `image/gif` and
`image/webp` are served with their type and `Content-Disposition: inline`;
everything else as `application/octet-stream` with `attachment`, so a browser
saves it rather than running it. Responses never change for an id and may be
cached. `404` once the file is gone.

A file lives as long as its message: deleting the message (`remove_note`, the
200-message cap, `delete_space`) deletes the file.

---

## Presence & status

The server computes each member's **effective** `status` with this priority:

```
in_call  >  dnd  >  away  >  active
```

- `in_call` — set while the member has an **accepted** page link (server-managed).
  Pending rings do not set `in_call`.
- `dnd` / `away` — user-controllable via `set_status`. `dnd` makes the member
  **unreachable** (full isolation, both directions):
  - incoming pages are rejected at offer time (`page_rejected{reason:"dnd"}`);
  - the proximity engine never pairs a DND member — walking within
    `nearRadius` produces no `proximity` connect on either side, and turning
    DND on while linked tears the live links down (both sides receive a
    `proximity` disconnect on the next tick). Turning DND off re-links
    automatically on the next tick while still in range;
  - `signal` frames to **or from** a DND member are dropped unless the pair
    has an accepted page link.

  `away` is a soft idle indicator the client sets on inactivity.
- `active` — present in a space, available.

Any change to status, `spaceId`, or `muted` triggers a `presence` broadcast.

## WebRTC signaling payloads (`data` field)

Produced and consumed only by clients; opaque to the server. Convention:
```json
{ "kind": "offer",     "sdp": "..." }
{ "kind": "answer",    "sdp": "..." }
{ "kind": "candidate", "candidate": { "candidate": "...", "sdpMid": "...", "sdpMLineIndex": 0 } }
{ "kind": "video-mode", "mode": "screen" | "camera" | null,
  "streams": { "screen": "<stream id>" | null, "camera": "<stream id>" | null } }
{ "kind": "two-videos" }
```
`video-mode` labels the sender's outgoing video (screen share vs. camera) —
sent alongside `addTrack`/`removeTrack` renegotiation, since a bare WebRTC
`track` event can't tell the two apart. A sender can have both on at once:
`streams` gives the id of the media stream each one arrives under (`null` =
that video is off).

`two-videos` is sent once when a link opens, by a client that can show a
peer's screen and camera together. A peer that has not sent it (a client
before this signal existed) gets a single video — the screen when both are on
— and reads only `mode`, which says what that one video is (`null` = video
stopped). Such a client sends `video-mode` without `streams`; `mode` then
labels its one track.

Who receives video is decided by the sender, by what the video was started
for:
- **During a page** — page peers only. It ends when the last page does; it
  never carries on to proximity peers.
- **Outside a page** — a screen share or camera goes to the *group place* the
  sender stands in: every proximity peer anywhere in a team space, or, in the
  lobby, the peers inside the meeting room with them. It ends when the sender
  leaves the place (walks out of the room, switches space) or a page goes
  live.

No server change is involved: these are ordinary proximity links, and
`signal` already relays over them.

**ICE servers:** self-host clients use public STUN
(`stun:stun.l.google.com:19302`) by default. **Hosted clients MUST also use a
TURN server** (delivered via the desktop app's config, not this wire protocol),
so connections succeed behind symmetric NAT / corporate firewalls. The same
signaling applies to both proximity and page links.

## Spatial audio (client-side)

For each connected peer the client knows the peer's position (from `state`,
within the current space) and its own. It sets the remote audio **gain** by
distance `d`:
```
gain = clamp(1 - d / nearRadius, 0, 1)   // 1.0 at d=0, 0 at d ≥ nearRadius
```
In team spaces `nearRadius ≥ diagonal`, so gain ≈ 1 for everyone (group call).
In the lobby, gain falls off with distance (proximity voice). Page links are
1:1 and always full-gain (no spatialization). Applied via a Web Audio
`GainNode`; updates every animation frame (cheap).

**A live page is private, both ways.** While a client has a page link up, it
plays proximity peers at gain 0 **and sends its microphone to page peers
only**: proximity links stay open (so voice resumes the moment the call ends)
but carry none of the call. A client MUST NOT send call audio to anyone it is
not paging.

## Connection limits

The server closes a connection that:
- sends no `hello` within 10 seconds of connecting;
- sends a message larger than 128 KiB (a `hello` with its avatar is the largest
  legitimate one);
- sends faster than its inbound allowance (on the order of 200 messages and
  512 KiB per second, with bursts of 1000 messages / 2 MiB for opening links to
  a full space at once);
- falls so far behind reading that a control message (presence, proximity,
  space, page, chat) cannot be queued for it. Control messages are never
  replayed, so the client starts again from a fresh `welcome` rather than carry
  on with a view the server no longer shares. Positions (`state`) and relayed
  `signal`s are dropped first and never crowd a control message out.

One account (`sub`) holds at most 3 connections at once; a fourth closes the
oldest.

## Lifecycle summary

```
client                         server
  |  ── WS connect ──────────────▶ |
  |  ── hello{token,name,color,avatar} ─▶ |  (validate token → org + identity)
  |  ◀──────── welcome{...}        |  (current space + catalog + org roster)
  |  ◀──────── notes{...}          |  (the current space's chat)
  |                                |  (broadcast presence to the org)
  |  ── move/mute/signal ────────▶ |  (within current space; signal over live links only)
  |  ◀── state (on movement) ───── |
  |  ◀── proximity (on change) ─── |
  |  ◀── space_joined/space_left ─ |  (your space's 2D view)
  |  ◀── presence/presence_left ── |  (org roster updates)
  |                                |
  |  ── enter_space{spaceId} ────▶ |
  |  ◀── space_snapshot{...}       |  (+ presence broadcast: new spaceId)
  |  ◀── notes{...}                |  (the new space's chat)
  |                                |
  |  ── post_note / remove_note ─▶ |
  |  ── react ───────────────────▶ |
  |  ◀── notes{...}                |  (to everyone in the space)
  |                                |
  |  ── page{to} ────────────────▶ |  (DND/offline → page_rejected)
  |  ◀── page_ringing{to}          |  (caller)
  |  ◀── page_offer{from}          |  (callee; no media yet)
  |  ── page_accept{to} ─────────▶ |  (callee answers)
  |  ◀── page_connect{peer,init}   |  (to both peers; in_call)
  |  ── signal ⇄ signal ─────────▶ |  (establish 1:1 link)
  |  ── page_end{to} ────────────▶ |  (hang up / cancel / decline)
  |  ◀── page_end{from}            |  (+ presence: clear in_call if live)
  |                                |
  |  ── join_ask{to} ────────────▶ |  (to is in a call; asker is in none)
  |  ◀── join_asking{to}           |  (asker; no link, nothing heard)
  |  ◀── join_ask{id}              |  (everyone in the call)
  |  ── join_answer{id,admit} ───▶ |  (any one of them; first answer wins)
  |  ◀── page_connect{peer,init}   |  (asker ⇄ each member; or join_rejected)
  |                                |
  |  ── bye / close ─────────────▶ |  (broadcast presence_left to the org)
```
