/// Hiroba wire-protocol types (v2).
///
/// Every variant's discriminator string ("t") and every field name must match
/// PROTOCOL.md exactly — this file is the Rust mirror of the authoritative doc.
/// We use `#[serde(tag = "t")]` on enums so each message serialises with the
/// `"t"` field inline, exactly as the protocol demands.
///
/// v2 introduces organizations (tenants), multiple spaces (lobby + team),
/// an org-wide roster, presence/status, and paging (cross-space 1:1 voice).
/// State splits into two scopes (PROTOCOL.md §"Two scopes of state"):
///   - Org   scope → the roster (identity + status + which space), org-wide.
///   - Space scope → positions / proximity / entry-exit / audio, per space.
use serde::{Deserialize, Serialize};
use serde_json::Value;

// ---------------------------------------------------------------------------
// Shared sub-types
// ---------------------------------------------------------------------------

/// Organization (tenant) identity, sent in `welcome`.
#[derive(Debug, Clone, Serialize)]
pub struct OrgInfo {
    pub id: String,
    pub name: String,
    /// The decoration set every room wears; `null` for none. Always sent, so
    /// a client knows this server takes `set_decor`.
    pub decor: Option<Decor>,
}

/// A set of seasonal decorations an admin puts up across the org's rooms.
/// What each set looks like, and where it goes, is the client's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Decor {
    Christmas,
    NewYear,
}

impl Decor {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Christmas => "christmas",
            Self::NewYear => "new_year",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        [Self::Christmas, Self::NewYear]
            .into_iter()
            .find(|d| d.as_str() == s)
    }
}

/// What a space is for. `lobby` uses normal proximity; `team` sets its radii
/// ≥ the space diagonal so everyone is always "near" (group call).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpaceKind {
    Lobby,
    Team,
}

/// Furniture plan of a team space, chosen at creation. Floor plan only —
/// radii, capacity and tick rate are the same for every layout.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TeamLayout {
    /// Also what a `create_space` without `layout` gets (pre-layout clients).
    #[default]
    Meeting,
    Desks,
    Lounge,
    Cafe,
    Library,
}

impl TeamLayout {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Meeting => "meeting",
            Self::Desks => "desks",
            Self::Lounge => "lounge",
            Self::Cafe => "cafe",
            Self::Library => "library",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        [Self::Meeting, Self::Desks, Self::Lounge, Self::Cafe, Self::Library]
            .into_iter()
            .find(|l| l.as_str() == s)
    }

    /// Whether a client has to name this layout in `hello.layouts` to be
    /// sent it. Clients from before it cannot draw a room in a layout they
    /// do not know, so they are shown a meeting room instead.
    pub fn needs_naming(self) -> bool {
        matches!(self, Self::Library)
    }
}

/// Effective member status (server-computed). Priority, highest first:
/// `in_call > dnd > away > active` (PROTOCOL.md §"Presence & status").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    InCall,
    Dnd,
    Away,
    Active,
}

/// An axis-aligned rectangle in world units (top-left origin).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    pub fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x <= self.x + self.w && y >= self.y && y <= self.y + self.h
    }
}

/// Per-space configuration + identity. Sent in `welcome.space`,
/// `welcome.spaces`, `space_snapshot.space`, and `spaces` broadcasts.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpaceDescriptor {
    pub id: String,
    pub name: String,
    pub kind: SpaceKind,
    /// Set on team spaces only; the lobby has its own fixed floor.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub layout: Option<TeamLayout>,
    pub width: f64,
    pub height: f64,
    /// Distance ≤ nearRadius → peers become NEAR (audio connects).
    #[serde(rename = "nearRadius")]
    pub near_radius: f64,
    /// Distance ≥ farRadius → peers disconnect (hysteresis upper bound).
    #[serde(rename = "farRadius")]
    pub far_radius: f64,
    /// Server position-broadcast rate in Hz (NFR-04: 10–15 Hz).
    #[serde(rename = "tickHz")]
    pub tick_hz: u32,
    /// Max simultaneous members in the space.
    pub capacity: u32,
    /// Walled meeting room on the lobby floor (PROTOCOL.md §proximity —
    /// "Meeting room"): everyone inside is near everyone inside, and nobody
    /// inside is near anybody outside. Absent on team spaces.
    #[serde(
        rename = "meetingRoom",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub meeting_room: Option<Rect>,
    /// Entering takes a knock answered from inside (PROTOCOL.md §"Locked
    /// spaces"). Only a space with an owner can be locked.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub locked: bool,
    /// The `sub` of the account that created it, which enters without
    /// knocking and locks and unlocks it. `None` for the seeded spaces and
    /// those created without an account. Never on the wire: `mine` says it
    /// per recipient.
    #[serde(skip)]
    pub owner: Option<String>,
    /// The recipient owns it. Per recipient, set where a descriptor goes out
    /// (`OrgInner::view`); always false in the org's own copy.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mine: bool,
    /// The recipient may delete it (`delete_space`): a team space they own,
    /// or any team space for an admin. Per recipient, like `mine`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub removable: bool,
}

/// How many members a space holds at once. The voice is a mesh, so every
/// member holds a link to each of the others.
pub const SPACE_CAPACITY: u32 = 10;

impl SpaceDescriptor {
    /// The well-known lobby: org-wide plaza, normal proximity voice.
    /// Same 800×600 footprint as team spaces so avatars render at the same
    /// on-screen size; radii are half the old 1600×1200 defaults so proximity
    /// voice keeps the same feel in the smaller room.
    pub fn lobby() -> Self {
        let (width, height) = (800.0, 600.0);
        Self {
            id: "lobby".to_string(),
            name: "Lobby".to_string(),
            kind: SpaceKind::Lobby,
            layout: None,
            width,
            height,
            near_radius: 150.0,
            far_radius: 180.0,
            tick_hz: 12,
            capacity: SPACE_CAPACITY,
            meeting_room: meeting_room_for(SpaceKind::Lobby, width, height),
            locked: false,
            owner: None,
            mine: false,
            removable: false,
        }
    }

    /// A team space: radii ≥ diagonal so the whole space is one group call.
    /// 800×600 → diagonal = 1000; we use 1100 so everyone is always near.
    /// Unlocked and without an owner; `create_space` sets both.
    pub fn team(id: impl Into<String>, name: impl Into<String>, layout: TeamLayout) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            kind: SpaceKind::Team,
            layout: Some(layout),
            width: 800.0,
            height: 600.0,
            near_radius: 1100.0,
            far_radius: 1100.0,
            tick_hz: 12,
            capacity: SPACE_CAPACITY,
            meeting_room: None,
            locked: false,
            owner: None,
            mine: false,
            removable: false,
        }
    }
}

/// Where the meeting room stands on a floor of this kind and size: the lobby's
/// top-right corner, clear of the board (top centre) and the commons (centre).
/// The client draws the walls from the same rectangle it receives, so the
/// picture and the audio boundary cannot drift apart.
pub fn meeting_room_for(kind: SpaceKind, width: f64, height: f64) -> Option<Rect> {
    match kind {
        SpaceKind::Lobby => Some(Rect {
            x: 0.6 * width,
            y: 0.06 * height,
            w: 0.35 * width,
            h: 0.38 * height,
        }),
        SpaceKind::Team => None,
    }
}

/// Full peer descriptor — the in-space view (has position). Used in
/// `welcome.peers`, `space_snapshot.peers`, and `space_joined`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerInfo {
    pub id: String,
    pub name: String,
    pub color: String,
    /// Optional user-uploaded avatar as a small `data:image/...;base64,` URL
    /// (validated + size-capped in state.rs). Omitted when the member has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    pub x: f64,
    pub y: f64,
    pub muted: bool,
}

/// Lightweight position snapshot (used inside `state` and `space_snapshot.you`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerPos {
    pub id: String,
    pub x: f64,
    pub y: f64,
}

/// What a chat message can be reacted with: a fixed set, so the server never
/// has to judge what counts as one emoji. Anything else fails to parse.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Reaction {
    #[serde(rename = "\u{1f44d}")]
    ThumbsUp,
    #[serde(rename = "\u{2764}\u{fe0f}")]
    Heart,
    #[serde(rename = "\u{1f602}")]
    Joy,
    #[serde(rename = "\u{1f389}")]
    Tada,
    #[serde(rename = "\u{1f440}")]
    Eyes,
    #[serde(rename = "\u{1f64f}")]
    Pray,
}

impl Reaction {
    /// The order a message shows its reactions in.
    pub const ALL: [Self; 6] = [
        Self::ThumbsUp,
        Self::Heart,
        Self::Joy,
        Self::Tada,
        Self::Eyes,
        Self::Pray,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ThumbsUp => "\u{1f44d}",
            Self::Heart => "\u{2764}\u{fe0f}",
            Self::Joy => "\u{1f602}",
            Self::Tada => "\u{1f389}",
            Self::Eyes => "\u{1f440}",
            Self::Pray => "\u{1f64f}",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|r| r.as_str() == s)
    }
}

/// One emoji's reactions on a message, as seen by one recipient. Like the
/// author's, the reactors' `sub`s never go on the wire.
#[derive(Debug, Clone, Serialize)]
pub struct ReactionInfo {
    pub emoji: Reaction,
    pub count: usize,
    /// The recipient is among them.
    pub mine: bool,
}

/// A file attached to a chat message. `id` is what `GET /files/{id}` serves:
/// unguessable, so knowing it is the right to read the file.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FileInfo {
    pub id: String,
    pub name: String,
    /// What the uploader's `Content-Type` said it is.
    pub mime: String,
    /// Bytes.
    pub size: u64,
}

/// An attachment on the library's shelves (`files`): the file, and the
/// message that carries it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ShelvedFile {
    #[serde(flatten)]
    pub file: FileInfo,
    #[serde(rename = "spaceId")]
    pub space_id: String,
    /// Who posted it, by the name they had then.
    pub by: String,
    pub ts: u64,
}

/// One message in a space's chat, as seen by one recipient. The author's
/// `sub` never goes on the wire: `mine` says whether it is the recipient's,
/// and `removable` whether they may delete it (author or admin).
#[derive(Debug, Clone, Serialize)]
pub struct NoteInfo {
    pub id: u64,
    #[serde(rename = "authorName")]
    pub author_name: String,
    /// The author's avatar colour (`#RRGGBB`) when they posted.
    #[serde(rename = "authorColor")]
    pub author_color: String,
    pub text: String,
    /// Unix seconds, server clock.
    pub ts: u64,
    /// The recipient wrote it.
    pub mine: bool,
    pub removable: bool,
    /// In [`Reaction::ALL`] order; an emoji nobody chose is left out.
    pub reactions: Vec<ReactionInfo>,
    /// What is attached, in the order the author gave.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<FileInfo>,
}

/// Roster (org-scoped) member descriptor — the sidebar view. Has `spaceId` +
/// `status` instead of a position. Used in `welcome.roster` and `presence`.
#[derive(Debug, Clone, Serialize)]
pub struct RosterMember {
    pub id: String,
    pub name: String,
    pub color: String,
    /// Same uploaded-avatar data URL as [`PeerInfo::avatar`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    #[serde(rename = "spaceId")]
    pub space_id: String,
    pub status: Status,
    pub muted: bool,
}

/// Entry in a `proximity`/`page_connect` connect list.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProximityConnect {
    pub id: String,
    /// true = this client is the WebRTC offerer (numeric id < other's id).
    pub initiator: bool,
}

// ---------------------------------------------------------------------------
// Client → Server messages
// ---------------------------------------------------------------------------

/// Every message a client may send. Unknown `"t"` values are ignored (see
/// ws.rs) for forward-compatibility as the protocol requires.
#[derive(Debug, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ClientMsg {
    /// First message after connecting: authenticate + join the org.
    /// `token` resolves to an org + identity (absent/empty → self-host guest).
    /// `name`/`color`/`avatar` are optional overrides of the profile/defaults.
    Hello {
        #[serde(default)]
        token: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        color: Option<String>,
        /// User-uploaded avatar as a small `data:image/...;base64,` URL.
        #[serde(default)]
        avatar: Option<String>,
        /// The layouts this client draws beyond the first four (see
        /// [`TeamLayout::needs_naming`]). Names the server does not know
        /// are ignored.
        #[serde(default)]
        layouts: Vec<String>,
    },

    /// Switch the active space.
    EnterSpace {
        #[serde(rename = "spaceId")]
        space_id: String,
    },

    /// Create a new team space (FR-14), owned by the creator's account.
    CreateSpace {
        name: String,
        #[serde(default)]
        layout: TeamLayout,
        /// Start it locked (needs an account to own it).
        #[serde(default)]
        locked: bool,
    },

    /// Lock or unlock a space (its owner only).
    SetSpaceLock {
        #[serde(rename = "spaceId")]
        space_id: String,
        locked: bool,
    },

    /// Delete an empty team space and its chat (its owner or an admin).
    DeleteSpace {
        #[serde(rename = "spaceId")]
        space_id: String,
    },

    /// Let in (`admit`) or turn away the member `id` knocking on a locked
    /// space — asked of whoever received the `knock`.
    KnockAnswer { id: String, admit: bool },

    /// Withdraw the caller's pending knock.
    KnockCancel,

    /// Ask to join the call `to` is in. Everyone in that call is asked; the
    /// asker is linked to nobody until one of them lets them in.
    JoinAsk { to: String },

    /// Let in (`admit`) or turn away the member `id` asking to join the
    /// call — asked of whoever received the `join_ask`.
    JoinAnswer { id: String, admit: bool },

    /// Withdraw the caller's pending request to join a call.
    JoinCancel,

    /// Rename the org (admin only).
    RenameOrg { name: String },

    /// Put a decoration set up across the org's rooms, or (`null`) take it
    /// down (admin only).
    SetDecor { decor: Option<Decor> },

    /// Position update — sent at ~tickHz only when moving (current space).
    Move { x: f64, y: f64 },

    /// Mic mute toggle.
    Mute { muted: bool },

    /// Replace the caller's profile; same fields and validation as `hello`.
    SetProfile {
        name: String,
        color: String,
        #[serde(default)]
        avatar: Option<String>,
    },

    /// Set user-controllable status flags. Either field may be omitted.
    SetStatus {
        #[serde(default)]
        away: Option<bool>,
        #[serde(default)]
        dnd: Option<bool>,
    },

    /// Relay a WebRTC signaling payload to one peer (proximity OR page link).
    Signal {
        to: String,
        /// Opaque SDP / ICE payload; server relays verbatim.
        data: Value,
    },

    /// Ask for the org's attachments (answered with `files`).
    ListFiles,

    /// Wave at a member anywhere in the org — a greeting, no call.
    Wave { to: String },

    /// Start a cross-space 1:1 page (ring the target; they accept or decline).
    Page { to: String },

    /// Accept an incoming page offer from `to` (the caller).
    PageAccept { to: String },

    /// End a page link, cancel an outgoing ring, or decline an incoming offer.
    PageEnd { to: String },

    /// Post a message to the current space's chat, with the uploads
    /// (`POST /files` ids) to attach to it.
    PostNote {
        #[serde(default)]
        text: String,
        #[serde(default)]
        files: Vec<String>,
    },

    /// Delete a message from the current space's chat (author or admin only).
    RemoveNote { id: u64 },

    /// Add the caller's `emoji` to a message in the current space's chat, or
    /// take it back if already there.
    React { id: u64, emoji: Reaction },

    /// Explicit leave (optional — closing the socket is equivalent).
    Bye,

    /// Liveness probe; answered immediately with `pong`. Lets clients detect
    /// half-open sockets that TCP alone reports minutes late, if ever.
    Ping,

    /// Renew the connection's credential: a fresh token for the same org,
    /// subject and role. The token `hello` carried admits the connection only
    /// until it expires; without a renewal the server closes it then.
    Reauth { token: String },
}

// ---------------------------------------------------------------------------
// Server → Client messages
// ---------------------------------------------------------------------------

/// Every message the server may send to a client.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ServerMsg {
    /// Sent once immediately after a successful `hello`. Carries both scopes:
    /// the current space (+ catalog + in-space peers) and the org roster.
    Welcome {
        id: String,
        org: OrgInfo,
        /// The joining peer's own descriptor (with server-chosen spawn coords).
        you: PeerInfo,
        #[serde(rename = "spaceId")]
        space_id: String,
        /// The current space's config.
        space: SpaceDescriptor,
        /// The full space catalog.
        spaces: Vec<SpaceDescriptor>,
        /// Peers in the *current space only* (excludes self), with positions.
        peers: Vec<PeerInfo>,
        /// The *org-wide* member list (excludes self), with status.
        roster: Vec<RosterMember>,
        /// Capability flag: this server answers `ping` with `pong`, so the
        /// client may treat sustained pong silence as a dead connection.
        heartbeat: bool,
    },

    /// Fresh space view sent to the switching client after `enter_space`.
    SpaceSnapshot {
        #[serde(rename = "spaceId")]
        space_id: String,
        space: SpaceDescriptor,
        /// Spawn position in the new space.
        you: PeerPos,
        peers: Vec<PeerInfo>,
    },

    /// Space catalog changed (e.g. after `create_space`). Broadcast to the org.
    Spaces { spaces: Vec<SpaceDescriptor> },

    /// The org was renamed (`rename_org`) or redecorated (`set_decor`).
    /// Broadcast to the org.
    Org { org: OrgInfo },

    /// Org roster upsert (a member joined or changed). Broadcast to the org.
    Presence { member: RosterMember },

    /// A member disconnected from the org. Broadcast to the org.
    PresenceLeft { id: String },

    /// A peer entered *your current space*.
    SpaceJoined { peer: PeerInfo },

    /// A peer left *your current space* (switched away or disconnected).
    SpaceLeft { id: String },

    /// Batched position snapshot for your current space, sent on a tick after
    /// a position in it changed.
    /// Contains every peer in your space *except* the recipient.
    State { peers: Vec<PeerPos> },

    /// A peer in your current space changed its mic state.
    Mute { id: String, muted: bool },

    /// Which in-space P2P audio links to open or close (computed per space).
    /// Sent only when the recipient's proximity set changes.
    Proximity {
        connect: Vec<ProximityConnect>,
        disconnect: Vec<String>,
    },

    /// `from` waved at you.
    Wave { from: String },

    /// Your wave reached `to` (to the sender). A wave that was dropped is
    /// never confirmed.
    Waved { to: String },

    /// Incoming page offer (to the callee). No media until they accept.
    PageOffer { from: String },

    /// Outgoing page is ringing (to the caller). Awaits accept / decline / timeout.
    PageRinging { to: String },

    /// Someone paged you while you were `dnd` or in a call (to the callee).
    /// Nothing rang; the caller got `page_rejected`.
    PageMissed { from: String },

    /// Open a 1:1 page link (sent to both peers after accept). Same tie-break
    /// as proximity.
    PageConnect { peer: String, initiator: bool },

    /// A page could not be placed / completed. `reason` is "dnd", "busy",
    /// "offline", "declined", or "timeout". To the caller.
    PageRejected { to: String, reason: String },

    /// A page link ended, or a pending offer was cancelled / timed out.
    PageEnd {
        from: String,
        /// Machine-readable cause for receiver-side feedback.
        reason: String,
    },

    /// Your `enter_space` into a locked space is waiting for an answer (to
    /// the knocker). Admission arrives as an ordinary `space_snapshot`.
    Knocking {
        #[serde(rename = "spaceId")]
        space_id: String,
    },

    /// Member `id` is knocking on `spaceId` (to whoever may let them in).
    Knock {
        id: String,
        #[serde(rename = "spaceId")]
        space_id: String,
    },

    /// Your knock on `spaceId` was turned away. `reason` is "declined",
    /// "timeout", or "full" (let in, but it filled up meanwhile). To the
    /// knocker.
    KnockRejected {
        #[serde(rename = "spaceId")]
        space_id: String,
        reason: String,
    },

    /// The knock by `id` is over — answered (by you or someone else),
    /// withdrawn, timed out, or the knocker left. To everyone it was asked of.
    KnockEnd { id: String },

    /// Your `join_ask` is waiting for an answer from the call `to` is in (to
    /// the asker). Being let in arrives as a `page_connect` per participant.
    JoinAsking { to: String },

    /// Member `id` is asking to join the call you are in (to everyone in it).
    JoinAsk { id: String },

    /// Your request to join a call was turned away. `reason` is "declined",
    /// "timeout", "ended" (nobody asked is in a call any more), or "dnd".
    /// To the asker.
    JoinRejected { reason: String },

    /// The request by `id` is over — answered (by you or someone else),
    /// withdrawn, timed out, or the asker left. To everyone it was asked of.
    JoinEnd { id: String },

    /// Relayed WebRTC signaling from another peer.
    Signal { from: String, data: Value },

    /// The full chat of a space, oldest first. Sent after `welcome` and
    /// `space_snapshot`, and to everyone in the space on every change.
    Notes {
        #[serde(rename = "spaceId")]
        space_id: String,
        notes: Vec<NoteInfo>,
        /// The recipient may react: they have a `sub` to hold a reaction.
        #[serde(rename = "canReact")]
        can_react: bool,
    },

    /// Answer to `list_files`: every attachment in the chats the recipient
    /// may read, newest first.
    Files { files: Vec<ShelvedFile> },

    /// This server takes attachments (`HIROBA_FILES`), within these limits.
    /// Sent once, right after `welcome`.
    Attachments {
        #[serde(rename = "maxBytes")]
        max_bytes: u64,
        #[serde(rename = "maxPerNote")]
        max_per_note: usize,
    },

    /// Echo of a client `ping`.
    Pong,

    /// A request failed. Codes: auth_failed, org_suspended, space_full,
    /// space_limit, space_exists, space_locked, space_occupied, unknown_space, forbidden,
    /// note_empty, note_rate, reaction_rate. On auth_failed or org_suspended the server closes the socket
    /// after this frame.
    Error { code: String, message: String },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reaction_is_its_emoji_on_the_wire_and_in_the_db() {
        for r in Reaction::ALL {
            assert_eq!(serde_json::to_value(r).unwrap(), r.as_str());
            assert_eq!(Reaction::parse(r.as_str()), Some(r));
        }
        let msg: ClientMsg =
            serde_json::from_str(r#"{ "t": "react", "id": 1, "emoji": "❤️" }"#).unwrap();
        assert!(matches!(
            msg,
            ClientMsg::React {
                emoji: Reaction::Heart,
                ..
            }
        ));
        // The heart without its variation selector is not the heart.
        assert!(
            serde_json::from_str::<ClientMsg>(r#"{ "t": "react", "id": 1, "emoji": "❤" }"#)
                .is_err()
        );
    }
}
