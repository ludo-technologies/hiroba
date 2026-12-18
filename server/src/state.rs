/// Shared org state — the single source of truth for all connected members.
///
/// v2 generalises v1's single `Room` into an `Org` (tenant) that owns multiple
/// **spaces** (a lobby + team spaces). State splits into two scopes:
///
///   - **Org scope**   → the roster: every member's identity + status + which
///     space they're in. Drives the sidebar; broadcast to the whole org.
///   - **Space scope**  → positions / proximity / entry-exit / audio. Drives
///     the 2D canvas; only sent to members currently in that space.
///
/// The design keeps v1's discipline: a single `tokio::sync::Mutex` over the
/// whole `OrgInner`, held only for brief in-memory work and *never* across a
/// `.await` on a socket. All outbound sends are non-blocking (see `Outbox`).
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tokio::sync::Mutex;

use crate::auth::Role;
use crate::outbox::Outbox;
use crate::protocol::{
    Decor, FileInfo, NoteInfo, OrgInfo, PeerInfo, PeerPos, Reaction, ReactionInfo, Rect, RosterMember, ServerMsg, ShelvedFile,
    SpaceDescriptor, SpaceKind, Status, TeamLayout,
};
use crate::proximity;
use crate::store::{Note, OrgCatalog, Store};

/// Longest org name `rename_org` accepts, in characters.
pub const MAX_ORG_NAME_CHARS: usize = 64;

/// Upper bound on spaces per org (lobby + team spaces). Caps unbounded
/// `create_space` from guests; generous enough for legitimate team use.
pub const MAX_SPACES_PER_ORG: usize = 64;

/// Messages kept per space's chat; posting past this takes the oldest down.
/// The cap is the chat's only expiry: a room's recent conversation, not an
/// archive.
pub const MAX_NOTES_PER_BOARD: usize = 200;

/// Max characters in a message.
pub const MAX_NOTE_CHARS: usize = 500;

/// Minimum gap between one member's posts. Every post is a DB write plus a
/// space-wide broadcast; a second between them is chat pace, not flood pace.
pub const NOTE_COOLDOWN: Duration = Duration::from_secs(1);

/// Minimum gap between one member's reactions. Each is a DB write and a
/// space-wide resend of the whole chat, like a post; shorter than a post's so
/// taking back a mis-tap right away goes through.
pub const REACTION_COOLDOWN: Duration = Duration::from_millis(500);

/// Minimum gap between one member's waves. A wave makes a sound on someone
/// else's computer; a few seconds between them is a greeting, not a buzzer.
pub const WAVE_COOLDOWN: Duration = Duration::from_secs(3);

/// Avatar colour used when a client supplies none, or one that fails
/// validation. Also what a note stored before notes carried a colour shows.
pub const DEFAULT_COLOR: &str = "#8a93a6";

/// True iff `s` is a strict `#RRGGBB` hex colour (the only shape the client
/// emits). The colour is relayed verbatim to every other client and rendered
/// straight into the DOM/canvas, so an unvalidated value is an injection
/// vector — validation lives here, where the value enters [`Member`], so any
/// future message that sets a colour goes through the same gate.
fn is_hex_color(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 7 && b[0] == b'#' && b[1..].iter().all(u8::is_ascii_hexdigit)
}

/// Max length of an avatar data URL in bytes (~48 KB of image). The client
/// downscales to a 128×128 WebP/JPEG (a few KB); this cap bounds broadcast
/// amplification from a hostile client, not legitimate use.
const MAX_AVATAR_LEN: usize = 64 * 1024;

/// How long an unanswered page rings before auto-declining (callee silence =
/// decline). Short enough to avoid long surprise rings on an always-on tool.
const PAGE_RING_TIMEOUT: Duration = Duration::from_secs(25);

/// How long a knock on a locked space waits for an answer before it is
/// turned away. A little longer than a ring: the answer may have to come from
/// someone who has to look up from their work first.
const KNOCK_TIMEOUT: Duration = Duration::from_secs(30);

/// How long a request to join a call waits for an answer before it is turned
/// away. The same wait as a knock: it is put to people busy talking.
const JOIN_TIMEOUT: Duration = Duration::from_secs(30);

/// How long after a connection drops inside a locked space the same account
/// may come back without knocking. Covers the client's reconnect (its offline
/// window is three minutes), so a network blip does not put a knock in front
/// of whoever let them in.
const REJOIN_GRACE: Duration = Duration::from_secs(5 * 60);

/// Connections one account may hold at once: the desktop app, a browser tab,
/// and a reconnect racing the socket it replaces. Past it the oldest is closed —
/// the newest is the one the person is looking at.
const MAX_CONNECTIONS_PER_SUB: usize = 3;

/// True iff `s` is a well-formed `data:image/(png|jpeg|webp);base64,<base64>`
/// URL within [`MAX_AVATAR_LEN`]. Like the colour, the avatar is relayed
/// verbatim to every other client and rendered straight into the canvas/DOM,
/// so anything that is not strictly a small base64 image is rejected here,
/// where the value enters [`Member`].
fn is_valid_avatar(s: &str) -> bool {
    if s.len() > MAX_AVATAR_LEN {
        return false;
    }
    let payload = [
        "data:image/png;base64,",
        "data:image/jpeg;base64,",
        "data:image/webp;base64,",
    ]
    .iter()
    .find_map(|p| s.strip_prefix(p));
    match payload {
        Some(b64) => {
            !b64.is_empty()
                && b64
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/' || c == b'=')
        }
        None => false,
    }
}

/// A profile as it enters [`Member`], from `hello` or `set_profile`: the name
/// trimmed and capped at 32 characters ("Anonymous" when nothing is left), the
/// colour a strict `#RRGGBB` or the default (see [`is_hex_color`]), the avatar
/// a small image data URL or nothing (see [`is_valid_avatar`]).
fn sanitize_profile(
    name: &str,
    color: String,
    avatar: Option<String>,
) -> (String, String, Option<String>) {
    let name = name.trim().chars().take(32).collect::<String>();
    let name = if name.is_empty() {
        "Anonymous".to_string()
    } else {
        name
    };
    let color = if is_hex_color(&color) {
        color
    } else {
        DEFAULT_COLOR.to_string()
    };
    (name, color, avatar.filter(|a| is_valid_avatar(a)))
}

/// A note's text as it goes on the board: one line, trimmed, at most
/// [`MAX_NOTE_CHARS`]. None when nothing is left. Like the colour, the text is
/// relayed to every client, so it is shaped here, where it enters the state.
fn sanitize_note(text: &str) -> Option<String> {
    let line: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let text: String = line.trim().chars().take(MAX_NOTE_CHARS).collect();
    let text = text.trim_end();
    (!text.is_empty()).then(|| text.to_string())
}

/// The ids of every file `notes` carry.
fn file_ids(notes: &[Note]) -> Vec<String> {
    notes
        .iter()
        .flat_map(|n| n.files.iter().map(|f| f.id.clone()))
        .collect()
}

/// Did `member` write `note`? A note without a `sub` has no author to match.
fn is_author(member: &Member, note: &Note) -> bool {
    note.author_sub.is_some() && note.author_sub == member.sub
}

/// May `member` take `note` down? Its author or an admin. The one rule behind
/// both `NoteInfo.removable` and `remove_note`.
fn can_remove(member: &Member, note: &Note) -> bool {
    member.role == Role::Admin || is_author(member, note)
}

// ---------------------------------------------------------------------------
// Per-member data
// ---------------------------------------------------------------------------

/// In-memory member record kept inside `OrgInner`. A member is connected to
/// exactly one org and present in exactly one space at a time; their position
/// is the position *within their current space* (reset on space switch).
#[derive(Debug)]
pub struct Member {
    pub id: String,
    /// Numeric id (equals the string parsed as u64) — used for ordering in the
    /// initiator tie-break and for spawn-ring index.
    pub num_id: u64,
    pub name: String,
    pub color: String,
    /// User-uploaded avatar (validated `data:image/...;base64,` URL), if any.
    pub avatar: Option<String>,
    /// The layouts the client named in `hello` ([`TeamLayout::needs_naming`]).
    pub layouts: Vec<TeamLayout>,
    /// The token's `sub` — what makes a note "mine" across reconnects.
    pub sub: Option<String>,
    pub role: Role,
    /// When this member last posted a note ([`NOTE_COOLDOWN`]).
    pub last_note_at: Option<Instant>,
    /// When this member last reacted ([`REACTION_COOLDOWN`]).
    pub last_reaction_at: Option<Instant>,
    /// When this member last waved ([`WAVE_COOLDOWN`]).
    pub last_wave_at: Option<Instant>,
    /// When this member connected — the stay length on leave.
    pub joined_at: Instant,
    /// The most *other* members in the org at once while this member was
    /// here. Org-wide rather than per space: the question is whether anyone
    /// was around at all, not which room they sat in.
    pub peers_max: usize,
    /// The space the member is currently present in.
    pub space_id: String,
    pub x: f64,
    pub y: f64,
    pub muted: bool,
    /// User-controllable idle flag (NFR-01 dim-on-idle).
    pub away: bool,
    /// User-controllable do-not-disturb flag (FR-11). Blocks incoming pages
    /// AND proximity voice: the tick loop's proximity engine skips any pair
    /// with a DND side (tearing down live links), and `route_signal` drops
    /// non-page signals to/from a DND member.
    pub dnd: bool,
    /// Peers this member currently has an established page (1:1) link with.
    /// Non-empty ⇒ effective status is `in_call`.
    pub paging: HashSet<String>,
    /// Peers we are ringing (outgoing page offers, not yet accepted).
    pub ringing_out: HashSet<String>,
    /// Peers ringing us (incoming page offers awaiting accept/decline).
    pub ringing_in: HashSet<String>,
    /// Queue to the per-connection writer task.
    pub tx: Outbox,
    /// The space's `positions_rev` as of the last `state` queued for this
    /// member; a tick that finds the two equal owes them nothing.
    pub state_rev: Arc<AtomicU64>,
}

impl Member {
    /// Effective status (PROTOCOL.md §"Presence & status"):
    /// `in_call > dnd > away > active`.
    pub fn status(&self) -> Status {
        if !self.paging.is_empty() {
            Status::InCall
        } else if self.dnd {
            Status::Dnd
        } else if self.away {
            Status::Away
        } else {
            Status::Active
        }
    }

    /// Space-scoped descriptor (has position).
    pub fn as_peer_info(&self) -> PeerInfo {
        PeerInfo {
            id: self.id.clone(),
            name: self.name.clone(),
            color: self.color.clone(),
            avatar: self.avatar.clone(),
            x: self.x,
            y: self.y,
            muted: self.muted,
        }
    }

    /// Org-scoped descriptor (has status + spaceId, no position).
    pub fn as_roster_member(&self) -> RosterMember {
        RosterMember {
            id: self.id.clone(),
            name: self.name.clone(),
            color: self.color.clone(),
            avatar: self.avatar.clone(),
            space_id: self.space_id.clone(),
            status: self.status(),
            muted: self.muted,
        }
    }
}

// ---------------------------------------------------------------------------
// Tick snapshot types (consumed by the tick loop)
// ---------------------------------------------------------------------------

/// One member's data as needed by a single tick (state + proximity).
pub struct TickMember {
    pub info: PeerInfo,
    pub num_id: u64,
    /// Raw DND flag — the proximity engine skips (and tears down) any pair
    /// with a DND side.
    pub dnd: bool,
    pub tx: Outbox,
    pub state_rev: Arc<AtomicU64>,
}

/// All the per-space data the tick loop needs, captured under one lock so the
/// `state` broadcast set and the proximity computation observe the same peers.
pub struct SpaceTick {
    pub space_id: String,
    pub near_radius: f64,
    pub far_radius: f64,
    pub meeting_room: Option<Rect>,
    /// Changes whenever a position in the space does (`SpaceState`).
    pub positions_rev: u64,
    pub members: Vec<TickMember>,
}

impl SpaceTick {
    /// Send each member the positions of all the others, unless the last
    /// `state` they were queued already says the same. A `state` the outbox
    /// dropped leaves the member owed, so the next tick sends it again: a
    /// still room costs nothing, and a client that fell behind still ends up
    /// with where everyone stopped.
    pub fn broadcast_state(&self) {
        for member in &self.members {
            if member.state_rev.load(Ordering::Relaxed) == self.positions_rev {
                continue;
            }
            let others: Vec<PeerPos> = self
                .members
                .iter()
                .filter(|o| o.info.id != member.info.id)
                .map(|o| PeerPos {
                    id: o.info.id.clone(),
                    x: o.info.x,
                    y: o.info.y,
                })
                .collect();
            // Alone in the space: nothing to send (protocol §state).
            if others.is_empty() || member.tx.send_lossy(ServerMsg::State { peers: others }) {
                member.state_rev.store(self.positions_rev, Ordering::Relaxed);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Org internals
// ---------------------------------------------------------------------------

/// A space and which members are currently present in it. Positions live on the
/// `Member` records (a member is only ever in one space at a time).
struct SpaceState {
    desc: SpaceDescriptor,
    member_ids: HashSet<String>,
    /// The chat, oldest first.
    notes: Vec<Note>,
    /// Accounts whose connection dropped while inside, and when — they come
    /// back in without knocking within [`REJOIN_GRACE`].
    dropped: HashMap<String, Instant>,
    /// The org's `positions_rev` when someone here last moved or arrived.
    /// Never the same value in two spaces, so a member who changes space is
    /// owed a `state` there.
    positions_rev: u64,
}

impl SpaceState {
    fn new(desc: SpaceDescriptor) -> Self {
        Self {
            desc,
            member_ids: HashSet::new(),
            notes: Vec::new(),
            dropped: HashMap::new(),
            positions_rev: 0,
        }
    }

    /// No room for one more.
    fn is_full(&self) -> bool {
        self.member_ids.len() as u32 >= self.desc.capacity
    }
}

/// A knock on a locked space, waiting for an answer (PROTOCOL.md §"Locked
/// spaces"). Keyed by the knocker's id in [`OrgInner::knocks`]: one at a time.
struct Knock {
    space_id: String,
    /// Who was sent the `knock`, and so may answer it.
    asked: HashSet<String>,
    /// When it was made, which tells its timeout from a later knock's.
    at: Instant,
}

/// A request to join a call, waiting for an answer (PROTOCOL.md §"Joining a
/// live call"). Keyed by the asker's id in [`OrgInner::joins`]: one at a time.
struct Join {
    /// Who was sent the `join_ask`, and so may answer it.
    asked: HashSet<String>,
    /// When it was made, which tells its timeout from a later request's.
    at: Instant,
}

/// Whether `member` owns the space `desc` describes.
fn owns(desc: &SpaceDescriptor, member: &Member) -> bool {
    desc.owner.is_some() && desc.owner == member.sub
}

/// May `member` delete the space `desc` describes? A team space, by its owner
/// or an admin. The one rule behind both `SpaceDescriptor.removable` and
/// `delete_space`.
fn can_delete(desc: &SpaceDescriptor, member: &Member) -> bool {
    desc.kind == SpaceKind::Team && (member.role == Role::Admin || owns(desc, member))
}

/// `desc` as `member` is shown it: a layout their client did not name is a
/// meeting room to them.
fn view(desc: &SpaceDescriptor, member: &Member) -> SpaceDescriptor {
    let drawn = |l: &TeamLayout| !l.needs_naming() || member.layouts.contains(l);
    SpaceDescriptor {
        mine: owns(desc, member),
        removable: can_delete(desc, member),
        layout: desc.layout.map(|l| if drawn(&l) { l } else { TeamLayout::Meeting }),
        ..desc.clone()
    }
}

/// Interior of the org — always accessed through `Org`'s Mutex.
pub struct OrgInner {
    id: String,
    name: String,
    decor: Option<Decor>,
    members: HashMap<String, Member>,
    spaces: HashMap<String, SpaceState>,
    /// Insertion order of spaces, so the catalog is stable for clients.
    space_order: Vec<String>,
    /// Monotonic counter for auto-named team spaces (FR-14).
    next_space_seq: u64,
    /// Monotonic note id, org-wide.
    next_note_id: u64,
    /// Live proximity links, per space (space id → [`proximity::LinkSets`]).
    /// Written by the tick loop (through [`Org::with_tick`]) and by the space
    /// exits in [`Org::leave`] / [`Org::enter_space`]; read by
    /// [`Org::route_signal`], which relays signaling only over these links
    /// and page links.
    links: HashMap<String, proximity::LinkSets>,
    /// Pending knocks on locked spaces, by knocker id.
    knocks: HashMap<String, Knock>,
    /// Pending requests to join a call, by asker id.
    joins: HashMap<String, Join>,
    /// Counts position changes org-wide; see `SpaceState::positions_rev`.
    positions_rev: u64,
}

/// Choose a spawn position for the n-th member in a space. Index 0 lands
/// dead-centre; subsequent members are placed on a golden-angle (phyllotaxis)
/// spiral so no two ever stack — the old fixed `TAU / 8` ring aliased every
/// 8th member onto an identical coordinate, so later arrivals in a full
/// space all collided with someone already there.
///
/// The spread is capped below `near_radius` so every arrival spawns within
/// earshot of a centre occupant ("you hear the room the moment you walk in"),
/// matching the old fixed-ring behaviour. Past `capacity` the radius stops
/// growing — angles stay unique, so positions remain distinct.
fn spawn_position(space: &SpaceDescriptor, index: u64) -> (f64, f64) {
    let cx = space.width / 2.0;
    let cy = space.height / 2.0;
    if index == 0 {
        return (cx, cy);
    }
    // Golden angle (~137.5°): consecutive points never repeat an angle, and the
    // sqrt radius keeps spawns evenly spread out to `max_r` over the capacity.
    const GOLDEN_ANGLE: f64 = std::f64::consts::PI * (3.0 - 2.236_067_977_499_79); // 5f64.sqrt()
    let max_r = (space.width.min(space.height) * 0.4).min(space.near_radius * 0.9);
    let cap = space.capacity.max(1) as f64;
    let t = index as f64;
    let ring_r = max_r * ((t.min(cap)) / cap).sqrt();
    let angle = t * GOLDEN_ANGLE;
    let x = (cx + ring_r * angle.cos()).clamp(0.0, space.width);
    let y = (cy + ring_r * angle.sin()).clamp(0.0, space.height);
    (x, y)
}

/// Minimum clear distance (world units) between a spawn point and any member
/// already in the space. The client renders person tokens 80 wu across
/// (render.ts PEER_RADIUS = 40 wu), so this keeps an arrival from
/// materialising on top of someone parked at their own spawn point.
const SPAWN_GAP: f64 = 80.0;

impl OrgInner {
    /// Someone in `space_id` moved or arrived: its members are owed a `state`.
    fn positions_changed(&mut self, space_id: &str) {
        self.positions_rev += 1;
        if let Some(space) = self.spaces.get_mut(space_id) {
            space.positions_rev = self.positions_rev;
        }
    }

    /// Whether the proximity engine currently holds `a` and `b` linked in
    /// `space_id`.
    fn linked(&self, space_id: &str, a: &str, b: &str) -> bool {
        self.links
            .get(space_id)
            .and_then(|sets| sets.get(a))
            .is_some_and(|set| set.contains(b))
    }

    /// Forget every link `id` holds in `space_id` — the moment it leaves the
    /// space, so `route_signal` stops relaying for it at once, and a return
    /// within the same tick starts from no links (the engine would otherwise
    /// see the stale pair as still connected and never re-emit `connect`).
    fn unlink(&mut self, space_id: &str, id: &str) {
        if let Some(sets) = self.links.get_mut(space_id) {
            proximity::remove_peer(id, sets);
        }
    }

    /// Choose a spawn position in `space_id`, skipping spiral points within
    /// `SPAWN_GAP` of a current occupant. The occupancy-count index alone is
    /// not collision-free: it is reused after a departure (A, B, C join →
    /// B leaves → the next arrival gets C's old index and lands exactly on C
    /// if they never moved). Scanning forward from the occupancy index keeps
    /// the common case identical to the plain spiral; if every candidate is
    /// crowded (everyone huddled together) we fall back to the candidate
    /// farthest from its nearest occupant.
    fn pick_spawn(&self, space_id: &str) -> (f64, f64) {
        let space = &self.spaces[space_id];
        let desc = &space.desc;
        let occupied: Vec<(f64, f64)> = space
            .member_ids
            .iter()
            .filter_map(|mid| self.members.get(mid).map(|m| (m.x, m.y)))
            .collect();
        let start = occupied.len() as u64;
        let attempts = (desc.capacity.max(8) as u64) * 2;
        let mut best = (desc.width / 2.0, desc.height / 2.0);
        let mut best_clearance = f64::NEG_INFINITY;
        for index in start..start + attempts {
            let (x, y) = spawn_position(desc, index);
            // Nobody materialises inside the meeting room: arriving mid-meeting
            // would be as rude as it is in a real office.
            if desc.meeting_room.is_some_and(|r| r.contains(x, y)) {
                continue;
            }
            let clearance = occupied
                .iter()
                .map(|&(ox, oy)| (ox - x).hypot(oy - y))
                .fold(f64::INFINITY, f64::min);
            if clearance >= SPAWN_GAP {
                return (x, y);
            }
            if clearance > best_clearance {
                best_clearance = clearance;
                best = (x, y);
            }
        }
        best
    }

    fn org_info(&self) -> OrgInfo {
        OrgInfo {
            id: self.id.clone(),
            name: self.name.clone(),
            decor: self.decor,
        }
    }

    /// Space catalog in insertion order, as `member` is shown it.
    fn catalog_for(&self, member: &Member) -> Vec<SpaceDescriptor> {
        self.space_order
            .iter()
            .filter_map(|id| self.spaces.get(id).map(|s| view(&s.desc, member)))
            .collect()
    }

    /// Send everyone in the org the catalog, after it changed.
    fn broadcast_catalog(&self) {
        for m in self.members.values() {
            m.tx.send(ServerMsg::Spaces {
                spaces: self.catalog_for(m),
            });
        }
    }

    /// Whether member `id` enters the locked space `space_id` without
    /// knocking: they own it, their account is already inside (another
    /// device, or a reconnect racing the socket it replaces), or it dropped
    /// out of there within [`REJOIN_GRACE`].
    fn walks_in(&self, id: &str, space_id: &str) -> bool {
        let member = &self.members[id];
        let space = &self.spaces[space_id];
        if owns(&space.desc, member) {
            return true;
        }
        let Some(sub) = &member.sub else {
            return false;
        };
        space
            .member_ids
            .iter()
            .any(|m| self.members[m].sub.as_ref() == Some(sub))
            || space
                .dropped
                .get(sub)
                .is_some_and(|at| at.elapsed() < REJOIN_GRACE)
    }

    /// Who a knock on `space_id` is put to: the owner (every connection of
    /// theirs) while they are online, otherwise whoever is inside.
    fn knock_askees(&self, space_id: &str) -> HashSet<String> {
        let space = &self.spaces[space_id];
        let owners: HashSet<String> = self
            .members
            .values()
            .filter(|m| owns(&space.desc, m))
            .map(|m| m.id.clone())
            .collect();
        if owners.is_empty() {
            space.member_ids.clone()
        } else {
            owners
        }
    }

    /// Take `id`'s pending knock off, telling everyone it was put to.
    fn end_knock(&mut self, id: &str) -> Option<Knock> {
        let knock = self.knocks.remove(id)?;
        for asked in &knock.asked {
            if let Some(m) = self.members.get(asked) {
                m.tx.send(ServerMsg::KnockEnd { id: id.to_string() });
            }
        }
        Some(knock)
    }

    /// Everyone in the call `id` is in, `id` included: the members reachable
    /// from it over page links. Just `id` when it is in no call.
    fn call_of(&self, id: &str) -> HashSet<String> {
        let mut call = HashSet::from([id.to_string()]);
        let mut todo = vec![id.to_string()];
        while let Some(next) = todo.pop() {
            for peer in self.members.get(&next).into_iter().flat_map(|m| &m.paging) {
                if call.insert(peer.clone()) {
                    todo.push(peer.clone());
                }
            }
        }
        call
    }

    /// Open a page link between `a` and `b` and tell both to connect; the
    /// smaller numeric id offers (avoids glare). Being in a call withdraws
    /// either one's own request to join another.
    fn link_page(&mut self, a: &str, b: &str) {
        let (Some(ma), Some(mb)) = (self.members.get(a), self.members.get(b)) else {
            return;
        };
        let a_initiates = ma.num_id < mb.num_id;
        for (id, peer, initiator) in [(a, b, a_initiates), (b, a, !a_initiates)] {
            self.end_join(id);
            let m = self.members.get_mut(id).unwrap();
            m.paging.insert(peer.to_string());
            m.tx.send(ServerMsg::PageConnect {
                peer: peer.to_string(),
                initiator,
            });
        }
    }

    /// Take `id`'s pending request to join a call off, telling everyone it
    /// was put to.
    fn end_join(&mut self, id: &str) -> Option<Join> {
        let join = self.joins.remove(id)?;
        for asked in &join.asked {
            if let Some(m) = self.members.get(asked) {
                m.tx.send(ServerMsg::JoinEnd { id: id.to_string() });
            }
        }
        Some(join)
    }

    /// Turn away, as `ended`, every request nobody asked can still answer:
    /// the call it was put to is over. Run after a page link goes.
    fn end_orphaned_joins(&mut self) {
        let in_call = |id: &String| self.members.get(id).is_some_and(|m| !m.paging.is_empty());
        let orphaned: Vec<String> = self
            .joins
            .iter()
            .filter(|(_, join)| !join.asked.iter().any(in_call))
            .map(|(asker, _)| asker.clone())
            .collect();
        for asker in orphaned {
            self.end_join(&asker);
            self.members[&asker].tx.send(ServerMsg::JoinRejected {
                reason: "ended".to_string(),
            });
        }
    }

    /// Move member `id` from their space into `target`, telling both spaces
    /// and the org, and return the `space_snapshot` for the mover. The
    /// caller has checked that `target` exists and has room.
    fn move_into(&mut self, id: &str, target: &str) -> ServerMsg {
        let current_space_id = self.members[id].space_id.clone();

        // Leave the old space (notify its members). The explicit proximity
        // disconnect makes audio teardown server-authoritative: peers must not
        // depend on interpreting `space_left` to close a live P2P link
        // (idempotent on clients with no link to `id`).
        if let Some(old) = self.spaces.get_mut(&current_space_id) {
            old.member_ids.remove(id);
        }
        self.unlink(&current_space_id, id);
        self.broadcast_space_except(
            &current_space_id,
            id,
            ServerMsg::SpaceLeft { id: id.to_string() },
        );
        self.broadcast_space_except(
            &current_space_id,
            id,
            ServerMsg::Proximity {
                connect: Vec::new(),
                disconnect: vec![id.to_string()],
            },
        );

        // Spawn into the new space. Back inside, a drop out of it is spent.
        let (x, y) = self.pick_spawn(target);
        let member = self.members.get_mut(id).unwrap();
        member.space_id = target.to_string();
        member.x = x;
        member.y = y;
        let space = self.spaces.get_mut(target).unwrap();
        space.member_ids.insert(id.to_string());
        if let Some(sub) = &member.sub {
            space.dropped.remove(sub);
        }
        self.positions_changed(target);

        // Tell the new space + the org.
        let member = &self.members[id];
        let joined = ServerMsg::SpaceJoined {
            peer: member.as_peer_info(),
        };
        self.broadcast_space_except(target, id, joined);
        self.broadcast_presence(id);

        ServerMsg::SpaceSnapshot {
            space_id: target.to_string(),
            space: view(&self.spaces[target].desc, member),
            you: PeerPos {
                id: id.to_string(),
                x,
                y,
            },
            peers: self.peers_in_space_except(target, id),
        }
    }

    /// Send a message to every member of the org except `except`.
    fn broadcast_org_except(&self, except: &str, msg: ServerMsg) {
        for (id, m) in &self.members {
            if id != except {
                m.tx.send(msg.clone());
            }
        }
    }

    /// Send a message to every member present in `space_id` except `except`.
    fn broadcast_space_except(&self, space_id: &str, except: &str, msg: ServerMsg) {
        if let Some(space) = self.spaces.get(space_id) {
            for id in &space.member_ids {
                if id != except {
                    if let Some(m) = self.members.get(id) {
                        m.tx.send(msg.clone());
                    }
                }
            }
        }
    }

    /// The board of `member`'s current space, as `member` sees it.
    fn notes_msg_for(&self, member: &Member) -> ServerMsg {
        let notes = self.spaces[&member.space_id]
            .notes
            .iter()
            .map(|n| NoteInfo {
                id: n.id,
                author_name: n.author_name.clone(),
                author_color: n.author_color.clone(),
                text: n.text.clone(),
                ts: n.ts,
                mine: is_author(member, n),
                removable: can_remove(member, n),
                reactions: Reaction::ALL
                    .into_iter()
                    .filter_map(|r| {
                        let mut by = n.reactions.iter().filter(|(e, _)| *e == r);
                        let count = by.clone().count();
                        (count > 0).then(|| ReactionInfo {
                            emoji: r,
                            count,
                            mine: by.any(|(_, s)| member.sub.as_ref() == Some(s)),
                        })
                    })
                    .collect(),
                files: n.files.clone(),
            })
            .collect();
        ServerMsg::Notes {
            space_id: member.space_id.clone(),
            notes,
            can_react: member.sub.is_some(),
        }
    }

    /// Send the board of `space_id` to everyone in it. Per recipient, because
    /// `removable` differs.
    fn broadcast_notes(&self, space_id: &str) {
        for id in &self.spaces[space_id].member_ids {
            if let Some(m) = self.members.get(id) {
                m.tx.send(self.notes_msg_for(m));
            }
        }
    }

    /// Broadcast the roster entry for `member_id` to the rest of the org.
    fn broadcast_presence(&self, member_id: &str) {
        if let Some(m) = self.members.get(member_id) {
            let msg = ServerMsg::Presence {
                member: m.as_roster_member(),
            };
            self.broadcast_org_except(member_id, msg);
        }
    }

    /// Roster of the whole org excluding `except`.
    fn roster_except(&self, except: &str) -> Vec<RosterMember> {
        self.members
            .values()
            .filter(|m| m.id != except)
            .map(|m| m.as_roster_member())
            .collect()
    }

    /// Peers in `space_id` (with positions) excluding `except`.
    fn peers_in_space_except(&self, space_id: &str, except: &str) -> Vec<PeerInfo> {
        match self.spaces.get(space_id) {
            None => Vec::new(),
            Some(space) => space
                .member_ids
                .iter()
                .filter(|id| id.as_str() != except)
                .filter_map(|id| self.members.get(id).map(|m| m.as_peer_info()))
                .collect(),
        }
    }
}

// ---------------------------------------------------------------------------
// Public Org handle
// ---------------------------------------------------------------------------

/// Outcome of an `enter_space` request.
pub enum EnterOutcome {
    /// Success: the space snapshot to send to the switching member.
    Snapshot(ServerMsg),
    /// The space is locked and the knock went out: the `knocking` to send
    /// to the requester.
    Knocking(ServerMsg),
    /// Failure: the error to send to the requester.
    Error(ServerMsg),
}

/// Why a `rename_org` request was refused.
#[derive(Debug, PartialEq, Eq)]
pub enum RenameOrgError {
    /// The requester is not an admin.
    Forbidden,
    /// The trimmed name is empty or longer than [`MAX_ORG_NAME_CHARS`].
    InvalidName,
}

/// Outcome of a `create_space` request.
#[derive(Debug, PartialEq)]
pub enum CreateSpaceOutcome {
    /// The space was created; the updated catalog was broadcast org-wide
    /// (including to the creator).
    Created,
    /// The org already holds [`MAX_SPACES_PER_ORG`] spaces; nothing was
    /// created. The caller reports this to the requester.
    LimitReached,
    /// A space with the same (trimmed) name already exists; nothing was
    /// created. Guards against runaway duplicate creation from a misbehaving
    /// client. The caller reports this to the requester.
    Duplicate(String),
    /// Asked to start locked by a requester without an account to own it.
    Forbidden,
}

/// Why a `delete_space` was refused.
#[derive(Debug, PartialEq)]
pub enum DeleteSpaceError {
    /// No such space.
    Unknown,
    /// Not a team space, or the requester neither owns it nor is an admin.
    Forbidden,
    /// Somebody is inside.
    Occupied,
}

/// Why a `post_note` / `remove_note` / `react` was refused.
#[derive(Debug, PartialEq)]
pub enum NoteError {
    /// Nothing left of the text after sanitising, and nothing attached.
    Empty,
    /// Posted again within [`NOTE_COOLDOWN`].
    RateLimited,
    /// Neither the note's author nor an admin.
    Forbidden,
    /// No `sub` to hold a reaction (a server without accounts).
    Anonymous,
    /// Reacted again within [`REACTION_COOLDOWN`].
    ReactionRateLimited,
}

/// Outcome of a `page` request.
pub enum PageOutcome {
    /// Offer delivered; callee is ringing (messages already sent).
    Ringing,
    /// Could not place the page; `reason` is "dnd", "busy", or "offline".
    Rejected(String),
}

/// Thread-safe handle to a shared org. Clone cheaply (Arc).
#[derive(Clone)]
pub struct Org {
    /// Tenant id, mirrored outside the lock for cheap synchronous access.
    id: Arc<str>,
    inner: Arc<Mutex<OrgInner>>,
    /// Monotonic member-id counter — never reused (protocol uniqueness). Scoped
    /// per tenant: ids only need to be unique within an org (NFR-12 isolation).
    next_id: Arc<AtomicU64>,
    /// Write-through persistence for the space catalog (§7.5). `None` is the
    /// DB-less self-host profile: everything stays in memory, as always.
    store: Option<Arc<Store>>,
}

impl Org {
    /// Create an org seeded with a lobby plus a default team space ("Dev"),
    /// matching the PROTOCOL.md example catalog. With a store, the new org and
    /// its seed catalog are persisted here, so a restart reloads them via
    /// [`Org::from_catalog`] instead of re-running this constructor.
    pub fn new(id: impl Into<String>, name: impl Into<String>, store: Option<Arc<Store>>) -> Self {
        let id = id.into();
        let name = name.into();
        let lobby = SpaceDescriptor::lobby();
        let dev = SpaceDescriptor::team("dev", "Dev", TeamLayout::Meeting);

        if let Some(s) = &store {
            s.upsert_org(&id, &name);
            s.insert_space(&id, &lobby, 0, 1);
            s.insert_space(&id, &dev, 1, 1);
        }

        let mut spaces = HashMap::new();
        let mut space_order = Vec::new();
        for desc in [lobby, dev] {
            space_order.push(desc.id.clone());
            spaces.insert(desc.id.clone(), SpaceState::new(desc));
        }

        Self {
            id: Arc::from(id.as_str()),
            inner: Arc::new(Mutex::new(OrgInner {
                id,
                name,
                decor: None,
                members: HashMap::new(),
                spaces,
                space_order,
                next_space_seq: 1,
                next_note_id: 1,
                links: HashMap::new(),
                knocks: HashMap::new(),
                joins: HashMap::new(),
                positions_rev: 0,
            })),
            next_id: Arc::new(AtomicU64::new(1)),
            store,
        }
    }

    /// Rebuild an org from its persisted catalog (startup with `HIROBA_DB`).
    /// The persisted catalog wins over the default seed in [`Org::new`] — that
    /// constructor only ever runs for orgs with no persisted record.
    pub fn from_catalog(catalog: OrgCatalog, store: Option<Arc<Store>>) -> Self {
        let mut descs = catalog.spaces;
        // A crash between the org row and its lobby row could leave a catalog
        // without the lobby that `join()` assumes always exists; reseed it.
        if !descs.iter().any(|d| d.id == "lobby") {
            let lobby = SpaceDescriptor::lobby();
            if let Some(s) = &store {
                s.insert_space(&catalog.org_id, &lobby, 0, catalog.next_space_seq);
            }
            descs.insert(0, lobby);
        }

        let mut spaces = HashMap::new();
        let mut space_order = Vec::new();
        for desc in descs {
            space_order.push(desc.id.clone());
            spaces.insert(desc.id.clone(), SpaceState::new(desc));
        }

        let mut next_note_id = 1;
        for (space_id, note) in catalog.notes {
            next_note_id = next_note_id.max(note.id + 1);
            spaces
                .get_mut(&space_id)
                .expect("a note's space is in the catalog (foreign key)")
                .notes
                .push(note);
        }

        Self {
            id: Arc::from(catalog.org_id.as_str()),
            inner: Arc::new(Mutex::new(OrgInner {
                id: catalog.org_id,
                name: catalog.org_name,
                decor: catalog.decor,
                members: HashMap::new(),
                spaces,
                space_order,
                next_space_seq: catalog.next_space_seq,
                next_note_id,
                links: HashMap::new(),
                knocks: HashMap::new(),
                joins: HashMap::new(),
                positions_rev: 0,
            })),
            next_id: Arc::new(AtomicU64::new(1)),
            store,
        }
    }

    /// Tenant id (cheap, lock-free).
    pub fn id(&self) -> &str {
        &self.id
    }

    // -----------------------------------------------------------------------
    // Member lifecycle
    // -----------------------------------------------------------------------

    /// Register a new member (lands in the lobby) and return the full `welcome`.
    ///
    /// Broadcasts `presence` (the new member) to the rest of the org and
    /// `space_joined` to the other members already in the lobby.
    pub async fn join(
        &self,
        name: String,
        color: String,
        avatar: Option<String>,
        layouts: Vec<TeamLayout>,
        sub: Option<String>,
        role: Role,
        tx: impl Into<Outbox>,
    ) -> ServerMsg {
        let tx = tx.into();
        let num_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let id = num_id.to_string();

        let mut guard = self.inner.lock().await;

        let (name, color, avatar) = sanitize_profile(&name, color, avatar);

        let space_id = "lobby".to_string();
        let lobby = guard
            .spaces
            .get("lobby")
            .expect("lobby always exists")
            .desc
            .clone();
        let (x, y) = guard.pick_spawn("lobby");

        if let Some(sub) = &sub {
            let mut same: Vec<&Member> = guard
                .members
                .values()
                .filter(|m| m.sub.as_ref() == Some(sub))
                .collect();
            if same.len() >= MAX_CONNECTIONS_PER_SUB {
                same.sort_by_key(|m| m.joined_at);
                for m in &same[..=same.len() - MAX_CONNECTIONS_PER_SUB] {
                    m.tx.kick();
                }
            }
        }

        // Everyone already here now has one more peer than they had; the
        // newcomer's peers are everyone already here.
        let others = guard.members.len();
        for m in guard.members.values_mut() {
            m.peers_max = m.peers_max.max(others);
        }

        let member = Member {
            id: id.clone(),
            num_id,
            name: name.clone(),
            color: color.clone(),
            avatar,
            layouts,
            sub,
            role,
            last_note_at: None,
            last_reaction_at: None,
            last_wave_at: None,
            joined_at: Instant::now(),
            peers_max: others,
            space_id: space_id.clone(),
            x,
            y,
            muted: true, // FR-12: start muted
            away: false,
            dnd: false,
            paging: HashSet::new(),
            ringing_out: HashSet::new(),
            ringing_in: HashSet::new(),
            tx,
            state_rev: Arc::default(),
        };

        // Snapshots BEFORE inserting so they're "all others".
        let org = guard.org_info();
        let spaces = guard.catalog_for(&member);
        let lobby = view(&lobby, &member);
        let peers = guard.peers_in_space_except("lobby", &id);
        let roster = guard.roster_except(&id);
        let you = member.as_peer_info();

        // Tell existing lobby members + the org about the new member.
        let joined = ServerMsg::SpaceJoined {
            peer: member.as_peer_info(),
        };
        guard.broadcast_space_except("lobby", &id, joined);
        let presence = ServerMsg::Presence {
            member: member.as_roster_member(),
        };
        guard.broadcast_org_except(&id, presence);

        // Insert into the org + lobby.
        guard.members.insert(id.clone(), member);
        guard
            .spaces
            .get_mut("lobby")
            .unwrap()
            .member_ids
            .insert(id.clone());
        guard.positions_changed("lobby");

        ServerMsg::Welcome {
            id,
            org,
            you,
            space_id,
            space: lobby,
            spaces,
            peers,
            roster,
            heartbeat: true,
        }
    }

    /// Remove a member and tear down all of their links.
    ///
    /// Broadcasts `space_left` to their space, `presence_left` to the org, and
    /// ends any active page links (notifying the partner + clearing in_call).
    /// Returns the departed member (its stay and peers), or `None` if already gone.
    pub async fn leave(&self, id: &str) -> Option<Member> {
        let mut guard = self.inner.lock().await;
        guard.end_knock(id);
        guard.end_join(id);
        let member = guard.members.remove(id)?;

        // A drop inside a space that can be locked: the reconnect comes back
        // in without a knock, even if it was locked meanwhile.
        if let (Some(sub), Some(space)) = (&member.sub, guard.spaces.get_mut(&member.space_id)) {
            if space.desc.owner.is_some() {
                space.dropped.retain(|_, at| at.elapsed() < REJOIN_GRACE);
                space.dropped.insert(sub.clone(), Instant::now());
            }
        }

        // Remove from its space + notify that space. The explicit proximity
        // disconnect makes audio teardown server-authoritative: peers must not
        // depend on interpreting `space_left` to close a live P2P link
        // (idempotent on clients with no link to `id`).
        if let Some(space) = guard.spaces.get_mut(&member.space_id) {
            space.member_ids.remove(id);
        }
        guard.unlink(&member.space_id, id);
        guard.broadcast_space_except(
            &member.space_id,
            id,
            ServerMsg::SpaceLeft { id: id.to_string() },
        );
        guard.broadcast_space_except(
            &member.space_id,
            id,
            ServerMsg::Proximity {
                connect: Vec::new(),
                disconnect: vec![id.to_string()],
            },
        );

        // End any established page links: tell the partner, clear in_call.
        for partner_id in &member.paging {
            if let Some(partner) = guard.members.get_mut(partner_id) {
                partner.paging.remove(id);
                partner.tx.send(ServerMsg::PageEnd {
                    from: id.to_string(),
                    reason: "ended".to_string(),
                });
            }
        }
        let partners: Vec<String> = member.paging.iter().cloned().collect();
        for partner_id in partners {
            guard.broadcast_presence(&partner_id);
        }
        guard.end_orphaned_joins();

        // Cancel outgoing rings (caller left) and drop incoming offers.
        for callee_id in &member.ringing_out {
            if let Some(callee) = guard.members.get_mut(callee_id) {
                callee.ringing_in.remove(id);
                callee.tx.send(ServerMsg::PageEnd {
                    from: id.to_string(),
                    reason: "cancelled".to_string(),
                });
            }
        }
        for caller_id in &member.ringing_in {
            if let Some(caller) = guard.members.get_mut(caller_id) {
                caller.ringing_out.remove(id);
                caller.tx.send(ServerMsg::PageRejected {
                    to: id.to_string(),
                    reason: "offline".to_string(),
                });
            }
        }

        // Org-wide: this member left the roster.
        guard.broadcast_org_except(id, ServerMsg::PresenceLeft { id: id.to_string() });
        Some(member)
    }

    // -----------------------------------------------------------------------
    // Space-scoped mutations
    // -----------------------------------------------------------------------

    /// Update a member's position within their current space (clamped).
    pub async fn set_pos(&self, id: &str, x: f64, y: f64) {
        let mut guard = self.inner.lock().await;
        // Look up bounds first (immutable borrow), then mutate the member.
        let bounds = guard
            .members
            .get(id)
            .and_then(|m| guard.spaces.get(&m.space_id))
            .map(|s| (s.desc.width, s.desc.height));
        if let (Some((w, h)), Some(member)) = (bounds, guard.members.get_mut(id)) {
            let (x, y) = (x.clamp(0.0, w), y.clamp(0.0, h));
            if (member.x, member.y) == (x, y) {
                return;
            }
            member.x = x;
            member.y = y;
            let space_id = member.space_id.clone();
            guard.positions_changed(&space_id);
        }
    }

    /// Update a member's mute state. Broadcasts `mute` to their space and
    /// `presence` to the org (mute is reflected in the roster too).
    pub async fn set_mute(&self, id: &str, muted: bool) {
        let mut guard = self.inner.lock().await;
        let space_id = match guard.members.get_mut(id) {
            Some(m) => {
                m.muted = muted;
                m.space_id.clone()
            }
            None => return,
        };
        guard.broadcast_space_except(
            &space_id,
            id,
            ServerMsg::Mute {
                id: id.to_string(),
                muted,
            },
        );
        guard.broadcast_presence(id);
    }

    /// Replace a member's profile (`set_profile`), sanitised as at `hello`.
    /// Everyone learns of it through the messages they already apply: the org
    /// by `presence` — the member too, as the confirmation of what was kept —
    /// and the others in their space by `space_joined`, an upsert there.
    pub async fn set_profile(&self, id: &str, name: &str, color: String, avatar: Option<String>) {
        let mut guard = self.inner.lock().await;
        let Some(m) = guard.members.get_mut(id) else {
            return;
        };
        (m.name, m.color, m.avatar) = sanitize_profile(name, color, avatar);
        let space_id = m.space_id.clone();
        let presence = ServerMsg::Presence {
            member: m.as_roster_member(),
        };
        let joined = ServerMsg::SpaceJoined {
            peer: m.as_peer_info(),
        };
        m.tx.send(presence);
        guard.broadcast_presence(id);
        guard.broadcast_space_except(&space_id, id, joined);
    }

    /// Apply a partial status update (away / dnd) and broadcast `presence`.
    ///
    /// Turning `dnd` on also tears down the member's live proximity links —
    /// not here, but on the next tick (≤ ~83 ms): `update_proximity`
    /// force-disconnects any pair with a DND side, so the teardown is emitted
    /// from the one place that computes links. `route_signal` blocks new
    /// signaling immediately.
    pub async fn set_status(&self, id: &str, away: Option<bool>, dnd: Option<bool>) {
        let mut guard = self.inner.lock().await;
        match guard.members.get_mut(id) {
            Some(m) => {
                if let Some(a) = away {
                    m.away = a;
                }
                if let Some(d) = dnd {
                    m.dnd = d;
                }
            }
            None => return,
        }
        guard.broadcast_presence(id);
    }

    /// Switch a member to another space. On success returns the snapshot to
    /// send to the mover and broadcasts `space_left`/`space_joined`/`presence`.
    ///
    /// A locked space the member may not walk into ([`OrgInner::walks_in`])
    /// gets a knock instead, put to those who may let them in
    /// ([`OrgInner::knock_askees`]); with nobody to put it to, it is refused
    /// (`space_locked`). Any other knock of theirs is withdrawn once this
    /// request goes ahead — one at a time, and walking off somewhere else is
    /// giving up on it — but not when it is refused, which leaves it pending
    /// as the requester's client still shows it.
    pub async fn enter_space(&self, id: &str, target: &str) -> EnterOutcome {
        let mut guard = self.inner.lock().await;

        // Validate the member + target space.
        let Some(current_space_id) = guard.members.get(id).map(|m| m.space_id.clone()) else {
            return EnterOutcome::Error(ServerMsg::Error {
                code: "unknown_space".to_string(),
                message: "Not connected.".to_string(),
            });
        };
        if current_space_id == target {
            // Already here — re-send a snapshot so the client can resync.
            let member = &guard.members[id];
            return EnterOutcome::Snapshot(ServerMsg::SpaceSnapshot {
                space_id: current_space_id.clone(),
                space: view(&guard.spaces[&current_space_id].desc, member),
                you: PeerPos {
                    id: id.to_string(),
                    x: member.x,
                    y: member.y,
                },
                peers: guard.peers_in_space_except(&current_space_id, id),
            });
        }
        let Some(target_space) = guard.spaces.get(target) else {
            return EnterOutcome::Error(ServerMsg::Error {
                code: "unknown_space".to_string(),
                message: format!("No such space: {target}"),
            });
        };
        if target_space.is_full() {
            return EnterOutcome::Error(ServerMsg::Error {
                code: "space_full".to_string(),
                message: format!(
                    "Space is full ({}/{}).",
                    target_space.member_ids.len(),
                    target_space.desc.capacity
                ),
            });
        }
        let knocking = ServerMsg::Knocking {
            space_id: target.to_string(),
        };
        if guard.knocks.get(id).is_some_and(|k| k.space_id == target) {
            return EnterOutcome::Knocking(knocking);
        }
        let asked = if guard.spaces[target].desc.locked && !guard.walks_in(id, target) {
            let asked = guard.knock_askees(target);
            if asked.is_empty() {
                return EnterOutcome::Error(ServerMsg::Error {
                    code: "space_locked".to_string(),
                    message: "This space is locked, and nobody is around to let you in."
                        .to_string(),
                });
            }
            Some(asked)
        } else {
            None
        };
        guard.end_knock(id);

        if let Some(asked) = asked {
            for a in &asked {
                guard.members[a].tx.send(ServerMsg::Knock {
                    id: id.to_string(),
                    space_id: target.to_string(),
                });
            }
            let at = Instant::now();
            guard.knocks.insert(
                id.to_string(),
                Knock {
                    space_id: target.to_string(),
                    asked,
                    at,
                },
            );
            let org = self.clone();
            let knocker = id.to_string();
            tokio::spawn(async move {
                tokio::time::sleep(KNOCK_TIMEOUT).await;
                org.knock_timeout(&knocker, at).await;
            });
            return EnterOutcome::Knocking(knocking);
        }

        EnterOutcome::Snapshot(guard.move_into(id, target))
    }

    /// `answerer` lets in (`admit`) or turns away the member `knocker`. Only
    /// someone the knock was put to may answer it; the first answer settles
    /// it for all of them. Admitted, the knocker is moved in and sent the
    /// space as after `enter_space` — unless it filled up meanwhile, which
    /// turns them away as `full`.
    pub async fn knock_answer(&self, answerer: &str, knocker: &str, admit: bool) {
        let mut guard = self.inner.lock().await;
        if !guard
            .knocks
            .get(knocker)
            .is_some_and(|k| k.asked.contains(answerer))
        {
            return;
        }
        let knock = guard.end_knock(knocker).unwrap();
        let target = knock.space_id;
        let reason = if !admit {
            "declined"
        } else if guard.spaces[&target].is_full() {
            "full"
        } else {
            let snapshot = guard.move_into(knocker, &target);
            let member = &guard.members[knocker];
            member.tx.send(snapshot);
            member.tx.send(guard.notes_msg_for(member));
            return;
        };
        guard.members[knocker].tx.send(ServerMsg::KnockRejected {
            space_id: target,
            reason: reason.to_string(),
        });
    }

    /// Member `id` withdraws their pending knock, if any.
    pub async fn knock_cancel(&self, id: &str) {
        self.inner.lock().await.end_knock(id);
    }

    /// Turn away a knock still unanswered after [`KNOCK_TIMEOUT`] — the one
    /// made `at`, not a later knock by the same member.
    async fn knock_timeout(&self, knocker: &str, at: Instant) {
        let mut guard = self.inner.lock().await;
        if guard.knocks.get(knocker).is_none_or(|k| k.at != at) {
            return;
        }
        let knock = guard.end_knock(knocker).unwrap();
        guard.members[knocker].tx.send(ServerMsg::KnockRejected {
            space_id: knock.space_id,
            reason: "timeout".to_string(),
        });
    }

    /// Rename the org (admin only) and broadcast the new name to everyone in
    /// it. The id — what tokens, the store and the registry key on — stays.
    pub async fn rename(&self, member_id: &str, name: &str) -> Result<(), RenameOrgError> {
        let mut guard = self.inner.lock().await;
        if guard.members.get(member_id).map(|m| m.role) != Some(Role::Admin) {
            return Err(RenameOrgError::Forbidden);
        }
        let name = name.trim();
        if name.is_empty() || name.chars().count() > MAX_ORG_NAME_CHARS {
            return Err(RenameOrgError::InvalidName);
        }
        // Write-through first, as in `create_space`.
        if let Some(s) = &self.store {
            s.rename_org(&self.id, name);
        }
        guard.name = name.to_string();
        let org = guard.org_info();
        for m in guard.members.values() {
            m.tx.send(ServerMsg::Org { org: org.clone() });
        }
        Ok(())
    }

    /// Put a decoration set up across the org's rooms, or take it down (admin
    /// only), and tell everyone in it. `false` when the requester may not.
    pub async fn set_decor(&self, member_id: &str, decor: Option<Decor>) -> bool {
        let mut guard = self.inner.lock().await;
        if guard.members.get(member_id).map(|m| m.role) != Some(Role::Admin) {
            return false;
        }
        // Write-through first, as in `create_space`.
        if let Some(s) = &self.store {
            s.set_decor(&self.id, decor);
        }
        guard.decor = decor;
        let org = guard.org_info();
        for m in guard.members.values() {
            m.tx.send(ServerMsg::Org { org: org.clone() });
        }
        true
    }

    /// Create a new team space (FR-14) for member `id` and broadcast the
    /// updated catalog. Their account owns it — a guest's is minted afresh on
    /// every connect, so a guest's space has no owner and cannot be locked.
    ///
    /// Refuses (creating nothing) when the org already holds
    /// [`MAX_SPACES_PER_ORG`] spaces — otherwise any guest could create spaces
    /// without bound (resource-exhaustion guard).
    pub async fn create_space(
        &self,
        id: &str,
        name: String,
        layout: TeamLayout,
        locked: bool,
    ) -> CreateSpaceOutcome {
        let mut guard = self.inner.lock().await;
        let Some(creator) = guard.members.get(id) else {
            return CreateSpaceOutcome::Forbidden;
        };
        let owner = creator.sub.clone().filter(|_| creator.role != Role::Guest);
        if locked && owner.is_none() {
            return CreateSpaceOutcome::Forbidden;
        }

        if guard.spaces.len() >= MAX_SPACES_PER_ORG {
            return CreateSpaceOutcome::LimitReached;
        }

        let name = name.trim().chars().take(32).collect::<String>();
        let name = if name.is_empty() {
            "Team".to_string()
        } else {
            name
        };
        if guard.spaces.values().any(|s| s.desc.name == name) {
            return CreateSpaceOutcome::Duplicate(name);
        }

        // Allocate a unique space id.
        let seq = guard.next_space_seq;
        guard.next_space_seq += 1;
        let mut space_id = format!("team{seq}");
        while guard.spaces.contains_key(&space_id) {
            let seq = guard.next_space_seq;
            guard.next_space_seq += 1;
            space_id = format!("team{seq}");
        }

        let desc = SpaceDescriptor {
            owner,
            locked,
            ..SpaceDescriptor::team(space_id.clone(), name, layout)
        };
        // Write-through before the in-memory insert: a crash in between leaves
        // the space persisted, which `from_catalog` restores cleanly. The
        // synchronous INSERT inside the tokio mutex is deliberate — space
        // creation is a rare, sub-millisecond, single-row write, so
        // spawn_blocking would add overhead without buying anything.
        if let Some(s) = &self.store {
            s.insert_space(
                &self.id,
                &desc,
                guard.space_order.len() as u64,
                guard.next_space_seq,
            );
        }
        guard.space_order.push(space_id.clone());
        guard.spaces.insert(space_id, SpaceState::new(desc));

        // Broadcast to the whole org (including the creator).
        guard.broadcast_catalog();
        CreateSpaceOutcome::Created
    }

    /// Lock or unlock `space_id` for member `id`, its owner; anyone else is
    /// refused (`false`). Who is inside stays; a lock only stops the door.
    /// Pending knocks stay too, still waiting for their answer.
    pub async fn set_space_lock(&self, id: &str, space_id: &str, locked: bool) -> bool {
        let mut guard = self.inner.lock().await;
        let (Some(member), Some(space)) = (guard.members.get(id), guard.spaces.get(space_id))
        else {
            return false;
        };
        if !owns(&space.desc, member) {
            return false;
        }
        // Write-through first, as in `create_space`.
        if let Some(s) = &self.store {
            s.set_space_locked(&self.id, space_id, locked);
        }
        guard.spaces.get_mut(space_id).unwrap().desc.locked = locked;
        guard.broadcast_catalog();
        true
    }

    /// Delete the empty team space `space_id` for member `id` — its owner or
    /// an admin — with its chat, and broadcast the updated catalog. Anyone
    /// knocking on it is turned away. Returns the ids of the files its chat
    /// carried, for the caller to delete.
    pub async fn delete_space(
        &self,
        id: &str,
        space_id: &str,
    ) -> Result<Vec<String>, DeleteSpaceError> {
        let mut guard = self.inner.lock().await;
        let (Some(member), Some(space)) = (guard.members.get(id), guard.spaces.get(space_id))
        else {
            return Err(DeleteSpaceError::Unknown);
        };
        if !can_delete(&space.desc, member) {
            return Err(DeleteSpaceError::Forbidden);
        }
        if !space.member_ids.is_empty() {
            return Err(DeleteSpaceError::Occupied);
        }
        // Write-through first, as in `create_space`.
        if let Some(s) = &self.store {
            s.delete_space(&self.id, space_id);
        }
        let knockers: Vec<String> = guard
            .knocks
            .iter()
            .filter(|(_, k)| k.space_id == space_id)
            .map(|(knocker, _)| knocker.clone())
            .collect();
        for knocker in knockers {
            guard.end_knock(&knocker);
            guard.members[&knocker].tx.send(ServerMsg::KnockRejected {
                space_id: space_id.to_string(),
                reason: "declined".to_string(),
            });
        }
        let space = guard.spaces.remove(space_id).unwrap();
        guard.space_order.retain(|s| s != space_id);
        guard.links.remove(space_id);
        guard.broadcast_catalog();
        Ok(file_ids(&space.notes))
    }

    // -----------------------------------------------------------------------
    // Chat (one per space)
    // -----------------------------------------------------------------------

    /// Send `id` the attachments of every chat they may read — the space
    /// they are in, and each one they could walk into without a knock —
    /// newest first.
    pub async fn send_files(&self, id: &str) {
        let guard = self.inner.lock().await;
        let Some(m) = guard.members.get(id) else {
            return;
        };
        let mut shelved: Vec<(u64, ShelvedFile)> = guard
            .spaces
            .iter()
            .filter(|(sid, s)| !s.desc.locked || **sid == m.space_id || guard.walks_in(id, sid))
            .flat_map(|(sid, s)| {
                s.notes.iter().flat_map(move |n| {
                    n.files.iter().map(move |f| {
                        let file = ShelvedFile {
                            file: f.clone(),
                            space_id: sid.clone(),
                            by: n.author_name.clone(),
                            ts: n.ts,
                        };
                        (n.id, file)
                    })
                })
            })
            .collect();
        // Note ids are posting order; a message's files keep their own.
        shelved.sort_by_key(|(note, _)| std::cmp::Reverse(*note));
        m.tx.send(ServerMsg::Files {
            files: shelved.into_iter().map(|(_, f)| f).collect(),
        });
    }

    /// Send `id` the board of the space they are in.
    pub async fn send_notes(&self, id: &str) {
        let guard = self.inner.lock().await;
        if let Some(m) = guard.members.get(id) {
            m.tx.send(guard.notes_msg_for(m));
        }
    }

    /// Post a message, with `files` attached, to the chat of `id`'s current
    /// space and broadcast it. The text may be empty when something is
    /// attached. Past [`MAX_NOTES_PER_BOARD`] the oldest comes down. Returns
    /// the ids of the files that no message carries any more, for the caller
    /// to delete.
    pub async fn post_note(
        &self,
        id: &str,
        text: &str,
        files: Vec<FileInfo>,
    ) -> Result<Vec<String>, NoteError> {
        let mut guard = self.inner.lock().await;
        let Some(member) = guard.members.get(id) else {
            // Already gone: nothing is posted, so nothing carries the files.
            return Ok(files.into_iter().map(|f| f.id).collect());
        };
        if member
            .last_note_at
            .is_some_and(|at| at.elapsed() < NOTE_COOLDOWN)
        {
            return Err(NoteError::RateLimited);
        }
        let text = sanitize_note(text).unwrap_or_default();
        if text.is_empty() && files.is_empty() {
            return Err(NoteError::Empty);
        }
        let space_id = member.space_id.clone();
        let note = Note {
            id: guard.next_note_id,
            author_sub: member.sub.clone(),
            author_name: member.name.clone(),
            author_color: member.color.clone(),
            text,
            ts: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("clock after 1970")
                .as_secs(),
            reactions: Vec::new(),
            files,
        };

        let board = &guard.spaces[&space_id].notes;
        let overflow = (board.len() + 1).saturating_sub(MAX_NOTES_PER_BOARD);
        let removed: Vec<u64> = board.iter().map(|n| n.id).take(overflow).collect();
        let dropped = file_ids(&board[..overflow]);

        // Write-through before the in-memory change, as in `create_space`.
        if let Some(s) = &self.store {
            s.apply_note_change(&self.id, &removed, Some((&space_id, &note)));
        }
        guard.next_note_id += 1;
        let board = &mut guard.spaces.get_mut(&space_id).unwrap().notes;
        board.retain(|n| !removed.contains(&n.id));
        board.push(note);
        guard.members.get_mut(id).unwrap().last_note_at = Some(Instant::now());
        guard.broadcast_notes(&space_id);
        Ok(dropped)
    }

    /// Take note `note_id` off the board of `id`'s current space. A note that
    /// is already gone is not an error: the requester's view was stale, so
    /// they get the board again. Returns the ids of the files it carried, for
    /// the caller to delete.
    pub async fn remove_note(&self, id: &str, note_id: u64) -> Result<Vec<String>, NoteError> {
        let mut guard = self.inner.lock().await;
        let Some(member) = guard.members.get(id) else {
            return Ok(Vec::new()); // already gone
        };
        let space_id = member.space_id.clone();
        let Some(note) = guard.spaces[&space_id]
            .notes
            .iter()
            .find(|n| n.id == note_id)
        else {
            member.tx.send(guard.notes_msg_for(member));
            return Ok(Vec::new());
        };
        if !can_remove(member, note) {
            return Err(NoteError::Forbidden);
        }
        let dropped = file_ids(std::slice::from_ref(note));
        if let Some(s) = &self.store {
            s.apply_note_change(&self.id, &[note_id], None);
        }
        guard
            .spaces
            .get_mut(&space_id)
            .unwrap()
            .notes
            .retain(|n| n.id != note_id);
        guard.broadcast_notes(&space_id);
        Ok(dropped)
    }

    /// Toggle `id`'s `reaction` on note `note_id` in their current space. A
    /// note that is already gone is not an error, as in [`Org::remove_note`].
    pub async fn react(&self, id: &str, note_id: u64, reaction: Reaction) -> Result<(), NoteError> {
        let mut guard = self.inner.lock().await;
        let Some(member) = guard.members.get(id) else {
            return Ok(()); // already gone
        };
        let Some(sub) = member.sub.clone() else {
            return Err(NoteError::Anonymous);
        };
        if member
            .last_reaction_at
            .is_some_and(|at| at.elapsed() < REACTION_COOLDOWN)
        {
            return Err(NoteError::ReactionRateLimited);
        }
        let space_id = member.space_id.clone();
        let Some(note) = guard.spaces[&space_id]
            .notes
            .iter()
            .find(|n| n.id == note_id)
        else {
            member.tx.send(guard.notes_msg_for(member));
            return Ok(());
        };
        let entry = (reaction, sub);
        let on = !note.reactions.contains(&entry);
        if let Some(s) = &self.store {
            s.set_reaction(&self.id, note_id, reaction, &entry.1, on);
        }
        let note = guard
            .spaces
            .get_mut(&space_id)
            .unwrap()
            .notes
            .iter_mut()
            .find(|n| n.id == note_id)
            .unwrap();
        if on {
            note.reactions.push(entry);
        } else {
            note.reactions.retain(|r| *r != entry);
        }
        guard.members.get_mut(id).unwrap().last_reaction_at = Some(Instant::now());
        guard.broadcast_notes(&space_id);
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Waving — a greeting across the org, no call
    // -----------------------------------------------------------------------

    /// `from` waves at `to`: `to` receives `wave{from}` and `from` receives
    /// `waved{to}`. Dropped — nobody is told anything — when `to` is offline
    /// or `dnd` (unreachable, as for a page), when it is the sender, or
    /// within [`WAVE_COOLDOWN`] of the sender's last wave.
    pub async fn wave(&self, from: &str, to: &str) {
        let mut guard = self.inner.lock().await;
        if from == to {
            return;
        }
        let Some(target) = guard.members.get(to) else {
            return;
        };
        if target.dnd {
            return;
        }
        let Some(sender) = guard.members.get_mut(from) else {
            return;
        };
        if sender
            .last_wave_at
            .is_some_and(|at| at.elapsed() < WAVE_COOLDOWN)
        {
            return;
        }
        sender.last_wave_at = Some(Instant::now());
        sender.tx.send(ServerMsg::Waved { to: to.to_string() });
        if let Some(target) = guard.members.get(to) {
            target.tx.send(ServerMsg::Wave {
                from: from.to_string(),
            });
        }
    }

    // -----------------------------------------------------------------------
    // Paging (cross-space 1:1) — ring → accept/decline → connect
    // -----------------------------------------------------------------------

    /// Start a page from `from` to `to` (FR-10). Target must be online and not
    /// DND. On success the callee gets `page_offer` and the caller gets
    /// `page_ringing`; media/`in_call` only start after `page_accept`.
    pub async fn page(&self, from: &str, to: &str) -> PageOutcome {
        let mut guard = self.inner.lock().await;

        if from == to {
            return PageOutcome::Rejected("offline".to_string());
        }
        let Some(target) = guard.members.get(to) else {
            return PageOutcome::Rejected("offline".to_string());
        };
        if !guard.members.contains_key(from) {
            return PageOutcome::Rejected("offline".to_string());
        }
        // Not rung, but told: who looked for them is worth knowing once the
        // focus or the call is over.
        let unavailable = if target.dnd {
            Some("dnd")
        } else if !target.paging.is_empty() {
            Some("busy")
        } else {
            None
        };
        if let Some(reason) = unavailable {
            target.tx.send(ServerMsg::PageMissed {
                from: from.to_string(),
            });
            return PageOutcome::Rejected(reason.to_string());
        }
        let Some(caller) = guard.members.get(from) else {
            return PageOutcome::Rejected("offline".to_string());
        };

        // Already live or already ringing this peer → treat as success (idempotent).
        if caller.paging.contains(to)
            || caller.ringing_out.contains(to)
            || caller.ringing_in.contains(to)
        {
            return PageOutcome::Ringing;
        }

        if let Some(a) = guard.members.get_mut(from) {
            a.ringing_out.insert(to.to_string());
        }
        if let Some(b) = guard.members.get_mut(to) {
            b.ringing_in.insert(from.to_string());
        }

        if let Some(a) = guard.members.get(from) {
            a.tx.send(ServerMsg::PageRinging { to: to.to_string() });
        }
        if let Some(b) = guard.members.get(to) {
            b.tx.send(ServerMsg::PageOffer {
                from: from.to_string(),
            });
        }

        // Auto-decline if the callee never answers.
        let org = self.clone();
        let from_id = from.to_string();
        let to_id = to.to_string();
        tokio::spawn(async move {
            tokio::time::sleep(PAGE_RING_TIMEOUT).await;
            org.page_timeout(&from_id, &to_id).await;
        });

        PageOutcome::Ringing
    }

    /// Accept an incoming page offer: `accepter` answers a ring from `caller`.
    /// Establishes the page link and instructs both peers to open WebRTC.
    pub async fn page_accept(&self, accepter: &str, caller: &str) {
        let mut guard = self.inner.lock().await;

        let pending = guard
            .members
            .get(accepter)
            .is_some_and(|m| m.ringing_in.contains(caller))
            && guard
                .members
                .get(caller)
                .is_some_and(|m| m.ringing_out.contains(accepter));
        if !pending {
            return;
        }

        // Clear ring state in both directions (handles simultaneous cross-pages).
        if let Some(a) = guard.members.get_mut(accepter) {
            a.ringing_in.remove(caller);
            a.ringing_out.remove(caller);
        }
        if let Some(c) = guard.members.get_mut(caller) {
            c.ringing_out.remove(accepter);
            c.ringing_in.remove(accepter);
        }

        guard.link_page(caller, accepter);
        guard.broadcast_presence(caller);
        guard.broadcast_presence(accepter);
    }

    /// End a live page, cancel an outgoing ring, or decline an incoming offer.
    pub async fn page_end(&self, from: &str, to: &str) {
        let mut guard = self.inner.lock().await;

        // Live link hang-up.
        let mut changed = Vec::new();
        let was_live = guard
            .members
            .get(from)
            .is_some_and(|m| m.paging.contains(to));
        if was_live {
            if let Some(a) = guard.members.get_mut(from) {
                if a.paging.remove(to) {
                    changed.push(from.to_string());
                }
            }
            if let Some(b) = guard.members.get_mut(to) {
                if b.paging.remove(from) {
                    b.tx.send(ServerMsg::PageEnd {
                        from: from.to_string(),
                        reason: "ended".to_string(),
                    });
                    changed.push(to.to_string());
                }
            }
            for id in changed {
                guard.broadcast_presence(&id);
            }
            guard.end_orphaned_joins();
            return;
        }

        // Caller cancels while ringing.
        let cancelled_out = guard
            .members
            .get(from)
            .is_some_and(|m| m.ringing_out.contains(to));
        if cancelled_out {
            if let Some(a) = guard.members.get_mut(from) {
                a.ringing_out.remove(to);
            }
            if let Some(b) = guard.members.get_mut(to) {
                b.ringing_in.remove(from);
                b.tx.send(ServerMsg::PageEnd {
                    from: from.to_string(),
                    reason: "cancelled".to_string(),
                });
            }
            return;
        }

        // Callee declines while ringing.
        let declined = guard
            .members
            .get(from)
            .is_some_and(|m| m.ringing_in.contains(to));
        if declined {
            if let Some(a) = guard.members.get_mut(from) {
                a.ringing_in.remove(to);
            }
            if let Some(b) = guard.members.get_mut(to) {
                b.ringing_out.remove(from);
                b.tx.send(ServerMsg::PageRejected {
                    to: from.to_string(),
                    reason: "declined".to_string(),
                });
            }
        }
    }

    /// Auto-decline a still-pending ring after [`PAGE_RING_TIMEOUT`].
    async fn page_timeout(&self, caller: &str, callee: &str) {
        let mut guard = self.inner.lock().await;

        let still_pending = guard
            .members
            .get(caller)
            .is_some_and(|m| m.ringing_out.contains(callee))
            && guard
                .members
                .get(callee)
                .is_some_and(|m| m.ringing_in.contains(caller));
        if !still_pending {
            return;
        }

        if let Some(c) = guard.members.get_mut(caller) {
            c.ringing_out.remove(callee);
            c.tx.send(ServerMsg::PageRejected {
                to: callee.to_string(),
                reason: "timeout".to_string(),
            });
        }
        if let Some(a) = guard.members.get_mut(callee) {
            a.ringing_in.remove(caller);
            a.tx.send(ServerMsg::PageEnd {
                from: caller.to_string(),
                reason: "timeout".to_string(),
            });
        }
    }

    // -----------------------------------------------------------------------
    // Joining a live call — ask → let in/turn away → page links to everyone
    // -----------------------------------------------------------------------

    /// `from` asks to join the call `to` is in. Everyone in that call gets
    /// `join_ask` and `from` gets `join_asking`; no link opens, so nothing is
    /// heard, until one of them lets `from` in. Turned away at once when `to`
    /// is DND or in no call; ignored when `from` is already in a call.
    pub async fn join_ask(&self, from: &str, to: &str) {
        let mut guard = self.inner.lock().await;
        let (Some(asker), Some(target)) = (guard.members.get(from), guard.members.get(to)) else {
            return;
        };
        if !asker.paging.is_empty() {
            return;
        }
        let unavailable = if target.dnd {
            Some("dnd")
        } else if target.paging.is_empty() {
            Some("ended")
        } else {
            None
        };
        // Asking anew replaces the earlier request even when the new one is
        // turned away: the asker is shown one request, and now none.
        guard.end_join(from);
        if let Some(reason) = unavailable {
            guard.members[from].tx.send(ServerMsg::JoinRejected {
                reason: reason.to_string(),
            });
            return;
        }

        let asked = guard.call_of(to);
        for id in &asked {
            guard.members[id].tx.send(ServerMsg::JoinAsk {
                id: from.to_string(),
            });
        }
        let at = Instant::now();
        guard.joins.insert(from.to_string(), Join { asked, at });
        guard.members[from]
            .tx
            .send(ServerMsg::JoinAsking { to: to.to_string() });

        let org = self.clone();
        let asker = from.to_string();
        tokio::spawn(async move {
            tokio::time::sleep(JOIN_TIMEOUT).await;
            org.join_timeout(&asker, at).await;
        });
    }

    /// `answerer` lets in (`admit`) or turns away the member `asker`. Only
    /// someone the request was put to, and still in a call, may answer it;
    /// the first answer settles it for all of them. Let in, the asker gets a
    /// page link to everyone in the answerer's call as it is now.
    pub async fn join_answer(&self, answerer: &str, asker: &str, admit: bool) {
        let mut guard = self.inner.lock().await;
        let may_answer = guard
            .joins
            .get(asker)
            .is_some_and(|j| j.asked.contains(answerer))
            && guard
                .members
                .get(answerer)
                .is_some_and(|m| !m.paging.is_empty());
        if !may_answer {
            return;
        }
        guard.end_join(asker);
        if !admit {
            guard.members[asker].tx.send(ServerMsg::JoinRejected {
                reason: "declined".to_string(),
            });
            return;
        }
        for peer in guard.call_of(answerer) {
            guard.link_page(asker, &peer);
        }
        guard.broadcast_presence(asker);
    }

    /// Member `id` withdraws their pending request to join a call, if any.
    pub async fn join_cancel(&self, id: &str) {
        self.inner.lock().await.end_join(id);
    }

    /// Turn away a request still unanswered after [`JOIN_TIMEOUT`] — the one
    /// made `at`, not a later request by the same member.
    async fn join_timeout(&self, asker: &str, at: Instant) {
        let mut guard = self.inner.lock().await;
        if guard.joins.get(asker).is_none_or(|j| j.at != at) {
            return;
        }
        guard.end_join(asker);
        guard.members[asker].tx.send(ServerMsg::JoinRejected {
            reason: "timeout".to_string(),
        });
    }

    // -----------------------------------------------------------------------
    // Signaling
    // -----------------------------------------------------------------------

    /// Relay a WebRTC signaling payload from `from_id` to `to_id`.
    ///
    /// A signal is only relayed over a link the server itself opened: an
    /// active **page** (`from` lists `to` in `paging`), or a **proximity**
    /// pair the engine currently holds linked in their shared space, with
    /// neither side DND (DND makes a member unreachable for proximity —
    /// FR-11; the link itself goes on the next tick). Sharing the space is
    /// not enough: a client allowed to signal anyone in it could hand an
    /// offer to a peer out of earshot or across the meeting-room wall, whose
    /// client would answer with its microphone — distance attenuation lives
    /// on the receiving side, so the offerer would hear them in full
    /// (GHSA-w23x-82p8-437m). Silently drops if disallowed or `to` is not
    /// connected (PROTOCOL.md §signal).
    pub async fn route_signal(&self, from_id: &str, to_id: &str, data: serde_json::Value) {
        let guard = self.inner.lock().await;
        let (Some(from), Some(to)) = (guard.members.get(from_id), guard.members.get(to_id)) else {
            return;
        };
        let allowed = from.paging.contains(to_id)
            || (from.space_id == to.space_id
                && !from.dnd
                && !to.dnd
                && guard.linked(&from.space_id, from_id, to_id));
        if !allowed {
            return;
        }
        to.tx.send_lossy(ServerMsg::Signal {
            from: from_id.to_string(),
            data,
        });
    }

    // -----------------------------------------------------------------------
    // Read-only snapshots
    // -----------------------------------------------------------------------

    /// Run one tick over this tenant: build the per-space view of every
    /// position and writer handle, and hand it to `f` — with the org's live
    /// link sets to update in place — **while the org lock is still held**.
    /// Returns whatever `f` returns.
    ///
    /// A single lock acquisition means the `state` broadcast and the proximity
    /// computation observe the exact same member set (no join/leave race
    /// between two locks). Keeping the lock across `f` extends that guarantee
    /// to the *sends* those computations imply: `enter_space()` and `leave()`
    /// broadcast an authoritative proximity teardown under this same lock, so a
    /// snapshot-derived `connect` can no longer overtake it and re-link a peer
    /// that has already moved to another space — a link the tick loop would
    /// never tear down again, since the mover is gone from the old space's
    /// hysteresis state by then.
    ///
    /// Holding the lock also orders the link sets against `route_signal`: a
    /// pair becomes relayable in the very tick that queued its `connect`, so
    /// a client never receives a signal before the `connect` that explains it.
    ///
    /// `f` must therefore stay synchronous and non-blocking: it walks the
    /// snapshot and queues sends, nothing more.
    pub async fn with_tick<R>(
        &self,
        f: impl FnOnce(&[SpaceTick], &mut HashMap<String, proximity::LinkSets>) -> R,
    ) -> R {
        let mut guard = self.inner.lock().await;
        let ticks = Self::build_ticks(&guard);
        f(&ticks, &mut guard.links)
    }

    /// The tick view itself. Only spaces with at least one member are returned
    /// (idle CPU stays low).
    fn build_ticks(guard: &OrgInner) -> Vec<SpaceTick> {
        let mut ticks = Vec::new();
        for space_id in &guard.space_order {
            let Some(space) = guard.spaces.get(space_id) else {
                continue;
            };
            if space.member_ids.is_empty() {
                continue;
            }
            let members: Vec<TickMember> = space
                .member_ids
                .iter()
                .filter_map(|id| guard.members.get(id))
                .map(|m| TickMember {
                    // The tick loop only reads id/x/y — leave the avatar out so
                    // we don't clone a multi-KB string per member 12×/second.
                    info: PeerInfo {
                        avatar: None,
                        ..m.as_peer_info()
                    },
                    num_id: m.num_id,
                    dnd: m.dnd,
                    tx: m.tx.clone(),
                    state_rev: m.state_rev.clone(),
                })
                .collect();
            ticks.push(SpaceTick {
                space_id: space_id.clone(),
                near_radius: space.desc.near_radius,
                far_radius: space.desc.far_radius,
                meeting_room: space.desc.meeting_room,
                positions_rev: space.positions_rev,
                members,
            });
        }
        ticks
    }

    /// Test-only snapshot: the tick view without the send phase.
    #[cfg(test)]
    pub async fn tick_snapshot(&self) -> Vec<SpaceTick> {
        let guard = self.inner.lock().await;
        Self::build_ticks(&guard)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    #[test]
    fn hex_color_accepts_strict_rrggbb_only() {
        assert!(is_hex_color("#8a93a6"));
        assert!(is_hex_color("#4F9DDE")); // case-insensitive hex digits
        assert!(!is_hex_color("#f00")); // shorthand
        assert!(!is_hex_color("red")); // named
        assert!(!is_hex_color("#8a93a")); // too short
        assert!(!is_hex_color("#8a93a6f")); // too long
        assert!(!is_hex_color("8a93a6f")); // no hash
        assert!(!is_hex_color("#8a93g6")); // non-hex digit
        assert!(!is_hex_color("")); // empty
    }

    #[test]
    fn avatar_accepts_small_base64_image_data_urls_only() {
        assert!(is_valid_avatar("data:image/png;base64,iVBORw0KGgo="));
        assert!(is_valid_avatar("data:image/jpeg;base64,/9j/4AAQ"));
        assert!(is_valid_avatar("data:image/webp;base64,UklGRg+A"));
        assert!(!is_valid_avatar("data:image/svg+xml;base64,PHN2Zz4=")); // scriptable type
        assert!(!is_valid_avatar("data:image/png;base64,")); // empty payload
        assert!(!is_valid_avatar("data:image/png,iVBORw0KGgo=")); // not base64-marked
        assert!(!is_valid_avatar("https://example.com/a.png")); // remote URL
        assert!(!is_valid_avatar("data:image/png;base64,iVBOR<script>")); // non-base64 bytes
        let oversized = format!("data:image/png;base64,{}", "A".repeat(MAX_AVATAR_LEN));
        assert!(!is_valid_avatar(&oversized));
    }

    #[test]
    fn lobby_spawns_are_distinct_and_within_earshot_of_centre() {
        let lobby = SpaceDescriptor::lobby();
        let (cx, cy) = (lobby.width / 2.0, lobby.height / 2.0);
        let positions: Vec<(f64, f64)> = (0..u64::from(lobby.capacity))
            .map(|i| spawn_position(&lobby, i))
            .collect();
        for (i, &(x, y)) in positions.iter().enumerate() {
            // Every spawn is in earshot of a centre occupant (FR-08/FR-09:
            // "hear the room the moment you walk in").
            let d = ((x - cx).powi(2) + (y - cy).powi(2)).sqrt();
            assert!(
                d < lobby.near_radius,
                "spawn {i} at distance {d} ≥ near_radius {}",
                lobby.near_radius
            );
            // …and never stacked on an earlier spawn.
            for (j, &(ox, oy)) in positions[..i].iter().enumerate() {
                let dd = ((x - ox).powi(2) + (y - oy).powi(2)).sqrt();
                assert!(dd > 1.0, "spawns {j} and {i} stack ({dd} apart)");
            }
        }
    }

    /// Join the lobby on a channel of `cap` slots; the member's id and queue.
    async fn joined(org: &Org, name: &str, cap: usize) -> (String, mpsc::Receiver<ServerMsg>) {
        let (tx, rx) = mpsc::channel(cap);
        let welcome = org
            .join(name.into(), "#ffffff".into(), None, Vec::new(), None, Role::Member, tx)
            .await;
        let ServerMsg::Welcome { id, .. } = welcome else {
            panic!("join answers with welcome");
        };
        (id, rx)
    }

    /// Run one tick's `state` phase and count the `state`s it queued on `rx`,
    /// emptying the queue.
    async fn states_after_tick(org: &Org, rx: &mut mpsc::Receiver<ServerMsg>) -> usize {
        org.with_tick(|ticks, _| ticks.iter().for_each(SpaceTick::broadcast_state))
            .await;
        let mut states = 0;
        while let Ok(msg) = rx.try_recv() {
            if matches!(msg, ServerMsg::State { .. }) {
                states += 1;
            }
        }
        states
    }

    #[tokio::test]
    async fn state_is_sent_only_after_a_position_changes() {
        let org = Org::new("org", "Org", None);
        let roomy = crate::outbox::CONTROL_RESERVE + 64;
        let (a, mut rx_a) = joined(&org, "Aoi", roomy).await;
        let (_b, _rx_b) = joined(&org, "Ren", roomy).await;

        assert_eq!(states_after_tick(&org, &mut rx_a).await, 1, "an arrival is a change");
        assert_eq!(states_after_tick(&org, &mut rx_a).await, 0, "a still room is silent");

        org.set_pos(&a, 10.0, 20.0).await;
        assert_eq!(states_after_tick(&org, &mut rx_a).await, 1);
        org.set_pos(&a, 10.0, 20.0).await;
        assert_eq!(states_after_tick(&org, &mut rx_a).await, 0, "the same spot again is no move");
    }

    #[tokio::test]
    async fn a_dropped_state_is_sent_again_on_the_next_tick() {
        use crate::outbox::CONTROL_RESERVE;

        let org = Org::new("org", "Org", None);
        // One slot above the control reserve: lossy traffic fits only while
        // the queue is empty.
        let (_a, mut rx_a) = joined(&org, "Aoi", CONTROL_RESERVE + 1).await;
        let (_b, _rx_b) = joined(&org, "Ren", 64).await;

        // Ren's arrival is still queued for Aoi, so the tick's state is dropped…
        org.with_tick(|ticks, _| ticks.iter().for_each(SpaceTick::broadcast_state))
            .await;
        let mut queued = Vec::new();
        while let Ok(msg) = rx_a.try_recv() {
            queued.push(msg);
        }
        assert!(!queued.is_empty());
        assert!(!queued.iter().any(|m| matches!(m, ServerMsg::State { .. })));

        // …and once Aoi has caught up, the next tick sends it with nobody moving.
        assert_eq!(states_after_tick(&org, &mut rx_a).await, 1);
        assert_eq!(states_after_tick(&org, &mut rx_a).await, 0);
    }

    /// An OrgInner with `n` members parked exactly on spawn points 0..n of
    /// the given space, for spawn-collision tests.
    fn org_with_parked_members(desc: &SpaceDescriptor, n: usize) -> OrgInner {
        let (tx, _rx) = mpsc::channel(1);
        let mut members = HashMap::new();
        let mut member_ids = HashSet::new();
        for i in 0..n {
            let (x, y) = spawn_position(desc, i as u64);
            let id = i.to_string();
            members.insert(
                id.clone(),
                Member {
                    id: id.clone(),
                    num_id: i as u64,
                    name: format!("m{i}"),
                    color: DEFAULT_COLOR.to_string(),
                    avatar: None,
                    layouts: Vec::new(),
                    sub: None,
                    role: Role::Member,
                    last_note_at: None,
                    last_reaction_at: None,
                    last_wave_at: None,
                    joined_at: Instant::now(),
                    peers_max: 0,
                    space_id: desc.id.clone(),
                    x,
                    y,
                    muted: true,
                    away: false,
                    dnd: false,
                    paging: HashSet::new(),
                    ringing_out: HashSet::new(),
                    ringing_in: HashSet::new(),
                    tx: Outbox::from(tx.clone()),
                    state_rev: Arc::default(),
                },
            );
            member_ids.insert(id);
        }
        let mut spaces = HashMap::new();
        spaces.insert(
            desc.id.clone(),
            SpaceState {
                member_ids,
                ..SpaceState::new(desc.clone())
            },
        );
        OrgInner {
            id: "org".to_string(),
            name: "Org".to_string(),
            decor: None,
            members,
            spaces,
            space_order: vec![desc.id.clone()],
            next_space_seq: 0,
            next_note_id: 1,
            links: HashMap::new(),
            knocks: HashMap::new(),
            joins: HashMap::new(),
                positions_rev: 0,
        }
    }

    #[test]
    fn pick_spawn_in_empty_space_is_centre() {
        let desc = SpaceDescriptor::team("t1", "Team", TeamLayout::Meeting);
        let org = org_with_parked_members(&desc, 0);
        assert_eq!(org.pick_spawn("t1"), (desc.width / 2.0, desc.height / 2.0));
    }

    #[test]
    fn respawn_after_departure_clears_parked_members() {
        let desc = SpaceDescriptor::team("t1", "Team", TeamLayout::Meeting);
        let mut org = org_with_parked_members(&desc, 3);
        // The middle member leaves: the next arrival reuses occupancy index 2,
        // whose plain spiral point is exactly where member "2" is parked.
        org.spaces.get_mut("t1").unwrap().member_ids.remove("1");
        org.members.remove("1");
        let (x, y) = org.pick_spawn("t1");
        for m in org.members.values() {
            let d = (m.x - x).hypot(m.y - y);
            assert!(
                d >= SPAWN_GAP,
                "spawn ({x:.0},{y:.0}) only {d:.0} wu from member {}",
                m.id
            );
        }
    }

    /// The spiral's sixth point falls inside the meeting room; the picker must
    /// step over it rather than drop an arrival into someone's meeting.
    #[test]
    fn spawns_skip_the_meeting_room() {
        let lobby = SpaceDescriptor::lobby();
        let room = lobby.meeting_room.expect("the lobby has a meeting room");
        let (x, y) = spawn_position(&lobby, 5);
        assert!(
            room.contains(x, y),
            "precondition: spiral point 5 lies in the room"
        );

        let org = org_with_parked_members(&lobby, 5);
        let (x, y) = org.pick_spawn(&lobby.id);
        assert!(
            !room.contains(x, y),
            "spawn ({x:.0},{y:.0}) landed inside the meeting room"
        );
    }

    #[test]
    fn spawns_past_capacity_stay_in_bounds_and_distinct() {
        let lobby = SpaceDescriptor::lobby();
        let a = spawn_position(&lobby, u64::from(lobby.capacity) + 1);
        let b = spawn_position(&lobby, u64::from(lobby.capacity) + 2);
        for &(x, y) in [&a, &b] {
            assert!((0.0..=lobby.width).contains(&x));
            assert!((0.0..=lobby.height).contains(&y));
            let d = ((x - lobby.width / 2.0).powi(2) + (y - lobby.height / 2.0).powi(2)).sqrt();
            assert!(d < lobby.near_radius);
        }
        assert!(a != b, "past-capacity spawns must not stack");
    }

    // -- Chat ---------------------------------------------------------------

    #[test]
    fn note_text_is_one_trimmed_line_capped_by_chars() {
        assert_eq!(sanitize_note("  hi\nthere\t ").as_deref(), Some("hi there"));
        assert_eq!(sanitize_note(" \n\t "), None);
        // Counted in characters, not bytes.
        let long = "あ".repeat(MAX_NOTE_CHARS + 10);
        assert_eq!(
            sanitize_note(&long).unwrap().chars().count(),
            MAX_NOTE_CHARS
        );
    }

    struct Conn {
        id: String,
        rx: mpsc::Receiver<ServerMsg>,
    }

    async fn connect(org: &Org, name: &str, sub: Option<&str>, role: Role) -> Conn {
        // Room for one `notes` per post when a test fills a whole chat.
        let (tx, rx) = mpsc::channel(MAX_NOTES_PER_BOARD * 2);
        let welcome = org
            .join(
                name.to_string(),
                String::new(),
                None,
                Vec::new(),
                sub.map(str::to_string),
                role,
                tx,
            )
            .await;
        let ServerMsg::Welcome { id, .. } = welcome else {
            unreachable!()
        };
        Conn { id, rx }
    }

    impl Conn {
        /// Every relayed `signal` payload received so far, draining the channel.
        fn signals(&mut self) -> Vec<serde_json::Value> {
            let mut out = Vec::new();
            while let Ok(msg) = self.rx.try_recv() {
                if let ServerMsg::Signal { data, .. } = msg {
                    out.push(data);
                }
            }
            out
        }

        /// The most recent `notes` message received, draining the channel.
        fn board(&mut self) -> Vec<NoteInfo> {
            let mut last = None;
            while let Ok(msg) = self.rx.try_recv() {
                if let ServerMsg::Notes { notes, .. } = msg {
                    last = Some(notes);
                }
            }
            last.expect("a notes message")
        }
    }

    /// Post as if the member's cooldown had already passed.
    async fn post(org: &Org, conn: &Conn, text: &str) {
        org.inner
            .lock()
            .await
            .members
            .get_mut(&conn.id)
            .unwrap()
            .last_note_at = None;
        org.post_note(&conn.id, text, Vec::new()).await.unwrap();
    }

    /// Hold `a` and `b` linked in `space`, as the proximity engine would.
    async fn link(org: &Org, space: &str, a: &str, b: &str) {
        let mut guard = org.inner.lock().await;
        let sets = guard.links.entry(space.to_string()).or_default();
        sets.entry(a.to_string()).or_default().insert(b.to_string());
        sets.entry(b.to_string()).or_default().insert(a.to_string());
    }

    #[tokio::test]
    async fn signaling_is_relayed_only_over_a_link_the_server_opened() {
        let org = Org::new("o", "O", None);
        let a = connect(&org, "A", None, Role::Member).await;
        let mut b = connect(&org, "B", None, Role::Member).await;
        let offer = serde_json::json!({ "kind": "offer", "sdp": "x" });

        // Same space, neither DND, in earshot by position — but not linked:
        // nothing is relayed, so B's client never sees an offer it would
        // answer with its microphone.
        org.route_signal(&a.id, &b.id, offer.clone()).await;
        assert!(b.signals().is_empty());

        link(&org, "lobby", &a.id, &b.id).await;
        org.route_signal(&a.id, &b.id, offer.clone()).await;
        assert_eq!(b.signals(), vec![offer.clone()]);

        // Leaving the space drops the link at once, and coming straight back
        // does not revive it — the engine emits a fresh `connect` instead.
        assert!(matches!(
            org.enter_space(&b.id, "dev").await,
            EnterOutcome::Snapshot(_)
        ));
        assert!(matches!(
            org.enter_space(&b.id, "lobby").await,
            EnterOutcome::Snapshot(_)
        ));
        assert!(!org.inner.lock().await.linked("lobby", &a.id, &b.id));
        org.route_signal(&a.id, &b.id, offer).await;
        assert!(b.signals().is_empty());
    }

    #[tokio::test]
    async fn posting_past_the_cap_takes_the_oldest_down() {
        let org = Org::new("o", "O", None);
        let mut a = connect(&org, "A", Some("a"), Role::Member).await;
        for i in 0..=MAX_NOTES_PER_BOARD {
            post(&org, &a, &format!("n{i}")).await;
        }
        let board = a.board();
        assert_eq!(board.len(), MAX_NOTES_PER_BOARD);
        assert_eq!(board[0].text, "n1");
        assert_eq!(
            board.last().unwrap().text,
            format!("n{MAX_NOTES_PER_BOARD}")
        );
    }

    #[tokio::test]
    async fn a_profile_change_reaches_the_org_the_space_and_the_member() {
        let org = Org::new("o", "O", None);
        let mut a = connect(&org, "A", Some("a"), Role::Member).await;
        let mut same_space = connect(&org, "B", Some("b"), Role::Member).await;
        let mut elsewhere = connect(&org, "C", Some("c"), Role::Member).await;
        assert!(matches!(
            org.enter_space(&elsewhere.id, "dev").await,
            EnterOutcome::Snapshot(_)
        ));
        for c in [&mut a, &mut same_space, &mut elsewhere] {
            while c.rx.try_recv().is_ok() {}
        }

        let avatar = "data:image/png;base64,iVBORw0KGgo=".to_string();
        org.set_profile(&a.id, "  Alice ", "#112233".into(), Some(avatar.clone()))
            .await;

        // (roster names, canvas names) each connection was told.
        let told = |c: &mut Conn| {
            let (mut roster, mut canvas) = (Vec::new(), Vec::new());
            while let Ok(msg) = c.rx.try_recv() {
                match msg {
                    ServerMsg::Presence { member } => {
                        assert_eq!(member.color, "#112233");
                        assert_eq!(member.avatar.as_ref(), Some(&avatar));
                        roster.push(member.name);
                    }
                    ServerMsg::SpaceJoined { peer } => canvas.push(peer.name),
                    _ => {}
                }
            }
            (roster, canvas)
        };
        let alice = vec!["Alice".to_string()];
        assert_eq!(told(&mut a), (alice.clone(), vec![]));
        assert_eq!(told(&mut same_space), (alice.clone(), alice.clone()));
        assert_eq!(told(&mut elsewhere), (alice, vec![]));

        // What fails validation falls back exactly as it does at `hello`.
        org.set_profile(&a.id, " ", "red".into(), Some("https://x/a.png".into()))
            .await;
        let Some(ServerMsg::Presence { member }) = a.rx.try_recv().ok() else {
            unreachable!()
        };
        assert_eq!(
            (member.name.as_str(), member.color.as_str(), member.avatar),
            ("Anonymous", DEFAULT_COLOR, None)
        );
    }

    #[tokio::test]
    async fn only_an_admin_decorates_the_org() {
        let org = Org::new("o", "O", None);
        let mut member = connect(&org, "A", Some("a"), Role::Member).await;
        let admin = connect(&org, "B", Some("b"), Role::Admin).await;

        assert!(!org.set_decor(&member.id, Some(Decor::Christmas)).await);
        assert!(org.set_decor(&admin.id, Some(Decor::Christmas)).await);
        assert!(org.set_decor(&admin.id, None).await);

        let mut seen = Vec::new();
        while let Ok(msg) = member.rx.try_recv() {
            if let ServerMsg::Org { org } = msg {
                seen.push(org.decor);
            }
        }
        assert_eq!(seen, vec![Some(Decor::Christmas), None]);

        // Whoever joins next finds the rooms as they were left.
        assert!(org.set_decor(&admin.id, Some(Decor::NewYear)).await);
        let (tx, _rx) = mpsc::channel(8);
        let welcome = org
            .join("C".into(), String::new(), None, Vec::new(), None, Role::Member, tx)
            .await;
        let ServerMsg::Welcome { org: info, .. } = welcome else {
            unreachable!()
        };
        assert_eq!(info.decor, Some(Decor::NewYear));
    }

    #[tokio::test]
    async fn only_an_admin_renames_the_org() {
        let org = Org::new("o", "O", None);
        let mut member = connect(&org, "A", Some("a"), Role::Member).await;
        let admin = connect(&org, "B", Some("b"), Role::Admin).await;

        assert_eq!(
            org.rename(&member.id, "Mine").await,
            Err(RenameOrgError::Forbidden)
        );
        assert_eq!(
            org.rename(&admin.id, "  ").await,
            Err(RenameOrgError::InvalidName)
        );
        assert_eq!(
            org.rename(&admin.id, &"x".repeat(MAX_ORG_NAME_CHARS + 1))
                .await,
            Err(RenameOrgError::InvalidName)
        );
        assert_eq!(org.rename(&admin.id, " Acme Corp ").await, Ok(()));

        let mut renamed = Vec::new();
        while let Ok(msg) = member.rx.try_recv() {
            if let ServerMsg::Org { org } = msg {
                renamed.push(org.name);
            }
        }
        assert_eq!(renamed, vec!["Acme Corp".to_string()]);

        // Whoever joins next is welcomed into the renamed org.
        let (tx, _rx) = mpsc::channel(8);
        let welcome = org
            .join("C".into(), String::new(), None, Vec::new(), None, Role::Member, tx)
            .await;
        let ServerMsg::Welcome { org: info, .. } = welcome else {
            unreachable!()
        };
        assert_eq!(info.name, "Acme Corp");
    }

    #[tokio::test]
    async fn only_the_author_or_an_admin_removes_a_note() {
        let org = Org::new("o", "O", None);
        let mut author = connect(&org, "A", Some("a"), Role::Member).await;
        let mut other = connect(&org, "B", Some("b"), Role::Member).await;
        let mut admin = connect(&org, "C", Some("c"), Role::Admin).await;
        post(&org, &author, "mine").await;

        let mine = author.board().remove(0);
        let id = mine.id;
        assert!(mine.removable);
        assert!(!other.board()[0].removable);
        assert!(admin.board()[0].removable);

        assert_eq!(
            org.remove_note(&other.id, id).await,
            Err(NoteError::Forbidden)
        );
        assert_eq!(org.remove_note(&admin.id, id).await, Ok(Vec::new()));
        assert!(other.board().is_empty());

        // Already gone: not an error, the requester is resynced.
        assert_eq!(org.remove_note(&author.id, id).await, Ok(Vec::new()));
        assert!(author.board().is_empty());
    }

    #[tokio::test]
    async fn a_note_without_a_sub_belongs_to_nobody() {
        let org = Org::new("o", "O", None);
        let mut a = connect(&org, "A", None, Role::Member).await;
        post(&org, &a, "anonymous").await;
        let note = a.board().remove(0);
        assert!(!note.removable);
        assert_eq!(
            org.remove_note(&a.id, note.id).await,
            Err(NoteError::Forbidden)
        );
    }

    #[tokio::test]
    async fn posts_are_rate_limited_and_empty_ones_refused() {
        let org = Org::new("o", "O", None);
        let a = connect(&org, "A", Some("a"), Role::Member).await;
        assert_eq!(
            org.post_note(&a.id, "   ", Vec::new()).await,
            Err(NoteError::Empty)
        );
        assert_eq!(org.post_note(&a.id, "one", Vec::new()).await, Ok(Vec::new()));
        assert_eq!(
            org.post_note(&a.id, "two", Vec::new()).await,
            Err(NoteError::RateLimited)
        );
    }

    fn file(id: &str) -> FileInfo {
        FileInfo {
            id: id.to_string(),
            name: format!("{id}.png"),
            mime: "image/png".to_string(),
            size: 3,
        }
    }

    /// Post with `files` as if the member's cooldown had already passed.
    async fn attach(org: &Org, conn: &Conn, text: &str, files: &[&str]) -> Vec<String> {
        org.inner
            .lock()
            .await
            .members
            .get_mut(&conn.id)
            .unwrap()
            .last_note_at = None;
        let files = files.iter().map(|id| file(id)).collect();
        org.post_note(&conn.id, text, files).await.unwrap()
    }

    #[tokio::test]
    async fn a_message_carries_its_files_and_gives_them_up_when_it_goes() {
        let org = Org::new("o", "O", None);
        let mut a = connect(&org, "A", Some("a"), Role::Member).await;

        // Nothing but a file is still a message.
        assert!(attach(&org, &a, "  ", &["f1", "f2"]).await.is_empty());
        let note = a.board().remove(0);
        assert_eq!(note.text, "");
        assert_eq!(note.files, [file("f1"), file("f2")]);

        assert_eq!(org.remove_note(&a.id, note.id).await, Ok(vec!["f1".into(), "f2".into()]));

        // The message the cap takes down gives up its files too.
        attach(&org, &a, "oldest", &["f3"]).await;
        for _ in 1..MAX_NOTES_PER_BOARD {
            assert!(attach(&org, &a, "filler", &[]).await.is_empty());
        }
        assert_eq!(attach(&org, &a, "one too many", &[]).await, ["f3"]);
    }

    #[tokio::test]
    async fn a_refused_post_keeps_nothing() {
        let org = Org::new("o", "O", None);
        let a = connect(&org, "A", Some("a"), Role::Member).await;
        attach(&org, &a, "one", &[]).await;
        assert_eq!(
            org.post_note(&a.id, "two", vec![file("f1")]).await,
            Err(NoteError::RateLimited)
        );
        // From someone who has left, the files come straight back.
        org.leave(&a.id).await;
        assert_eq!(org.post_note(&a.id, "x", vec![file("f1")]).await, Ok(vec!["f1".into()]));
    }

    /// React as if the member's cooldown had already passed.
    async fn react(org: &Org, conn: &Conn, note_id: u64, reaction: Reaction) {
        org.inner
            .lock()
            .await
            .members
            .get_mut(&conn.id)
            .unwrap()
            .last_reaction_at = None;
        org.react(&conn.id, note_id, reaction).await.unwrap();
    }

    /// `(emoji, count, mine)` per reaction on the first note of `conn`'s board.
    fn reactions(conn: &mut Conn) -> Vec<(Reaction, usize, bool)> {
        conn.board()[0]
            .reactions
            .iter()
            .map(|r| (r.emoji, r.count, r.mine))
            .collect()
    }

    #[tokio::test]
    async fn a_reaction_toggles_and_is_counted_per_emoji() {
        let org = Org::new("o", "O", None);
        let mut a = connect(&org, "A", Some("a"), Role::Member).await;
        let mut b = connect(&org, "B", Some("b"), Role::Member).await;
        post(&org, &a, "lunch?").await;
        let id = a.board()[0].id;

        react(&org, &b, id, Reaction::Heart).await;
        react(&org, &a, id, Reaction::ThumbsUp).await;
        react(&org, &b, id, Reaction::ThumbsUp).await;
        // In the fixed order, not the order they came in.
        assert_eq!(
            reactions(&mut a),
            [(Reaction::ThumbsUp, 2, true), (Reaction::Heart, 1, false)]
        );
        assert_eq!(
            reactions(&mut b),
            [(Reaction::ThumbsUp, 2, true), (Reaction::Heart, 1, true)]
        );

        react(&org, &a, id, Reaction::ThumbsUp).await;
        react(&org, &b, id, Reaction::Heart).await;
        assert_eq!(reactions(&mut a), [(Reaction::ThumbsUp, 1, false)]);
    }

    #[tokio::test]
    async fn reacting_needs_a_sub() {
        let org = Org::new("o", "O", None);
        let mut a = connect(&org, "A", None, Role::Admin).await;
        post(&org, &a, "anonymous").await;
        let mut can_react = None;
        while let Ok(msg) = a.rx.try_recv() {
            if let ServerMsg::Notes { can_react: c, .. } = msg {
                can_react = Some(c);
            }
        }
        assert_eq!(can_react, Some(false));
        assert_eq!(
            org.react(&a.id, 1, Reaction::ThumbsUp).await,
            Err(NoteError::Anonymous)
        );
    }

    #[tokio::test]
    async fn reactions_are_rate_limited_and_a_gone_note_resyncs() {
        let org = Org::new("o", "O", None);
        let mut a = connect(&org, "A", Some("a"), Role::Member).await;
        post(&org, &a, "hi").await;
        let id = a.board()[0].id;
        assert_eq!(org.react(&a.id, id, Reaction::Eyes).await, Ok(()));
        assert_eq!(
            org.react(&a.id, id, Reaction::Eyes).await,
            Err(NoteError::ReactionRateLimited)
        );

        org.remove_note(&a.id, id).await.unwrap();
        react(&org, &a, id, Reaction::Eyes).await;
        assert!(a.board().is_empty());
    }

    #[tokio::test]
    async fn reactions_survive_a_restart() {
        let store = Arc::new(Store::open_in_memory());
        let org = Org::new("o", "O", Some(store.clone()));
        let mut a = connect(&org, "A", Some("a"), Role::Member).await;
        post(&org, &a, "keep me").await;
        let id = a.board()[0].id;
        react(&org, &a, id, Reaction::Tada).await;

        let org = Org::from_catalog(store.load_all().remove(0), Some(store));
        let mut a = connect(&org, "A", Some("a"), Role::Member).await;
        org.send_notes(&a.id).await;
        assert_eq!(reactions(&mut a), [(Reaction::Tada, 1, true)]);
    }

    #[tokio::test]
    async fn notes_survive_a_restart() {
        let store = Arc::new(Store::open_in_memory());
        let org = Org::new("o", "O", Some(store.clone()));
        let a = connect(&org, "A", Some("a"), Role::Member).await;
        post(&org, &a, "keep me").await;

        let org = Org::from_catalog(store.load_all().remove(0), Some(store));
        let mut a = connect(&org, "A", Some("a"), Role::Member).await;
        org.send_notes(&a.id).await;
        let board = a.board();
        assert_eq!(board[0].text, "keep me");
        assert!(board[0].removable);
        // Ids carry on after the reload instead of colliding.
        post(&org, &a, "next").await;
        assert!(a.board()[1].id > board[0].id);
    }

    #[tokio::test]
    async fn an_account_past_its_connection_cap_loses_the_oldest() {
        let org = Org::new("o", "O", None);
        let mut outs = Vec::new();
        for _ in 0..=MAX_CONNECTIONS_PER_SUB {
            let (tx, _rx) = mpsc::channel(64);
            let out = Outbox::from(tx);
            org.join(
                "Aoi".into(),
                String::new(),
                None,
                Vec::new(),
                Some("u".into()),
                Role::Member,
                out.clone(),
            )
            .await;
            outs.push(out);
        }
        let kicked = |out: &Outbox| {
            let out = out.clone();
            async move {
                tokio::time::timeout(Duration::from_millis(10), out.kicked())
                    .await
                    .is_ok()
            }
        };
        assert!(kicked(&outs[0]).await, "the oldest connection is closed");
        for out in &outs[1..] {
            assert!(!kicked(out).await, "the newer ones stay");
        }
        // Another account is not counted against this one.
        let (tx, _rx) = mpsc::channel(64);
        let other = Outbox::from(tx);
        org.join(
            "Bo".into(),
            String::new(),
            None,
            Vec::new(),
            Some("v".into()),
            Role::Member,
            other.clone(),
        )
        .await;
        assert!(!kicked(&other).await);
    }

    impl Conn {
        /// Everything received so far, draining the channel.
        fn drain(&mut self) -> Vec<ServerMsg> {
            let mut out = Vec::new();
            while let Ok(msg) = self.rx.try_recv() {
                out.push(msg);
            }
            out
        }

        /// Who knocked on us, in the messages received so far (draining).
        fn knocks(&mut self) -> Vec<String> {
            self.drain()
                .into_iter()
                .filter_map(|m| match m {
                    ServerMsg::Knock { id, .. } => Some(id),
                    _ => None,
                })
                .collect()
        }
    }

    /// Member `a` creates a space named `name` (locked or not) and gets its id.
    async fn create(org: &Org, a: &Conn, name: &str, locked: bool) -> String {
        assert_eq!(
            org.create_space(&a.id, name.into(), TeamLayout::Meeting, locked)
                .await,
            CreateSpaceOutcome::Created
        );
        let guard = org.inner.lock().await;
        guard
            .spaces
            .values()
            .find(|s| s.desc.name == name)
            .unwrap()
            .desc
            .id
            .clone()
    }

    async fn space_of(org: &Org, conn: &Conn) -> String {
        org.inner.lock().await.members[&conn.id].space_id.clone()
    }

    #[tokio::test]
    async fn a_knock_on_a_locked_space_goes_to_its_owner_who_lets_them_in() {
        let org = Org::new("o", "O", None);
        let mut owner = connect(&org, "A", Some("a"), Role::Member).await;
        let mut other = connect(&org, "B", Some("b"), Role::Member).await;
        let mut bystander = connect(&org, "C", Some("c"), Role::Member).await;
        let room = create(&org, &owner, "Focus", true).await;

        // The owner walks in; anyone else knocks, and only the owner hears it.
        assert!(matches!(
            org.enter_space(&owner.id, &room).await,
            EnterOutcome::Snapshot(_)
        ));
        bystander.drain();
        assert!(matches!(
            org.enter_space(&other.id, &room).await,
            EnterOutcome::Knocking(_)
        ));
        assert_eq!(owner.knocks(), vec![other.id.clone()]);
        assert!(bystander.knocks().is_empty());
        assert_eq!(space_of(&org, &other).await, "lobby");
        // Asking again is the same knock, not a second one.
        assert!(matches!(
            org.enter_space(&other.id, &room).await,
            EnterOutcome::Knocking(_)
        ));
        assert!(owner.knocks().is_empty());

        // Nobody it was not put to can answer it.
        org.knock_answer(&bystander.id, &other.id, true).await;
        assert_eq!(space_of(&org, &other).await, "lobby");

        other.drain();
        org.knock_answer(&owner.id, &other.id, true).await;
        assert_eq!(space_of(&org, &other).await, room);
        let got = other.drain();
        assert!(
            matches!(&got[..], [.., ServerMsg::SpaceSnapshot { space_id, .. }, ServerMsg::Notes { .. }] if *space_id == room)
        );
        assert!(owner
            .drain()
            .iter()
            .any(|m| matches!(m, ServerMsg::KnockEnd { id } if *id == other.id)));
    }

    #[tokio::test]
    async fn a_wave_reaches_its_target_once_per_cooldown_and_never_a_dnd_member() {
        let org = Org::new("o", "O", None);
        let mut a = connect(&org, "A", Some("a"), Role::Member).await;
        let mut b = connect(&org, "B", Some("b"), Role::Member).await;
        let waves = |c: &mut Conn| {
            c.drain()
                .into_iter()
                .filter_map(|m| match m {
                    ServerMsg::Wave { from } => Some(format!("from {from}")),
                    ServerMsg::Waved { to } => Some(format!("to {to}")),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        let rearm = |id: String| {
            let org = org.clone();
            async move {
                org.inner
                    .lock()
                    .await
                    .members
                    .get_mut(&id)
                    .unwrap()
                    .last_wave_at = None
            }
        };
        a.drain();
        b.drain();

        org.wave(&a.id, &b.id).await;
        assert_eq!(waves(&mut b), [format!("from {}", a.id)]);
        assert_eq!(waves(&mut a), [format!("to {}", b.id)]);

        // Again at once, and at oneself: dropped, and not confirmed.
        org.wave(&a.id, &b.id).await;
        rearm(b.id.clone()).await;
        org.wave(&b.id, &b.id).await;
        assert!(waves(&mut b).is_empty());
        assert!(waves(&mut a).is_empty());

        // A dnd member is not waved at, and the sender is not told it landed.
        rearm(a.id.clone()).await;
        org.set_status(&b.id, None, Some(true)).await;
        org.wave(&a.id, &b.id).await;
        assert!(waves(&mut b).is_empty());
        assert!(waves(&mut a).is_empty());

        // The dropped wave did not start a cooldown.
        org.set_status(&b.id, None, Some(false)).await;
        org.wave(&a.id, &b.id).await;
        assert_eq!(waves(&mut b), [format!("from {}", a.id)]);
    }

    #[tokio::test]
    async fn a_knock_is_turned_away_by_a_no_by_time_and_by_walking_off() {
        let org = Org::new("o", "O", None);
        let mut owner = connect(&org, "A", Some("a"), Role::Member).await;
        let mut other = connect(&org, "B", Some("b"), Role::Member).await;
        let room = create(&org, &owner, "Focus", true).await;
        let rejected = |c: &mut Conn| {
            c.drain().into_iter().find_map(|m| match m {
                ServerMsg::KnockRejected { reason, .. } => Some(reason),
                _ => None,
            })
        };

        org.enter_space(&other.id, &room).await;
        org.knock_answer(&owner.id, &other.id, false).await;
        assert_eq!(rejected(&mut other).as_deref(), Some("declined"));
        assert_eq!(space_of(&org, &other).await, "lobby");

        org.enter_space(&other.id, &room).await;
        let at = org.inner.lock().await.knocks[&other.id].at;
        org.knock_timeout(&other.id, at).await;
        assert_eq!(rejected(&mut other).as_deref(), Some("timeout"));

        // Walking off elsewhere withdraws it; the owner's banner goes.
        org.enter_space(&other.id, &room).await;
        owner.drain();
        assert!(matches!(
            org.enter_space(&other.id, "dev").await,
            EnterOutcome::Snapshot(_)
        ));
        assert!(owner
            .drain()
            .iter()
            .any(|m| matches!(m, ServerMsg::KnockEnd { .. })));
        org.knock_answer(&owner.id, &other.id, true).await;
        assert_eq!(space_of(&org, &other).await, "dev");

        // Let in after it filled up with others let in meanwhile.
        org.enter_space(&owner.id, &room).await;
        org.enter_space(&other.id, &room).await;
        for i in 1..SpaceDescriptor::team("x", "x", TeamLayout::Meeting).capacity {
            let c = connect(&org, "M", Some(&format!("m{i}")), Role::Member).await;
            org.enter_space(&c.id, &room).await;
            org.knock_answer(&owner.id, &c.id, true).await;
            assert_eq!(space_of(&org, &c).await, room);
        }
        org.knock_answer(&owner.id, &other.id, true).await;
        assert_eq!(rejected(&mut other).as_deref(), Some("full"));
        assert_eq!(space_of(&org, &other).await, "dev");
    }

    #[tokio::test]
    async fn without_the_owner_those_inside_answer_and_with_nobody_it_is_refused() {
        let org = Org::new("o", "O", None);
        let owner = connect(&org, "A", Some("a"), Role::Member).await;
        let mut inside = connect(&org, "B", Some("b"), Role::Member).await;
        let other = connect(&org, "C", Some("c"), Role::Member).await;
        let room = create(&org, &owner, "Focus", false).await;
        org.enter_space(&inside.id, &room).await;
        assert!(org.set_space_lock(&owner.id, &room, true).await);
        org.leave(&owner.id).await;

        inside.drain();
        assert!(matches!(
            org.enter_space(&other.id, &room).await,
            EnterOutcome::Knocking(_)
        ));
        assert_eq!(inside.knocks(), vec![other.id.clone()]);
        org.knock_answer(&inside.id, &other.id, true).await;
        assert_eq!(space_of(&org, &other).await, room);

        // Everyone gone, owner offline: no one to knock to.
        org.enter_space(&inside.id, "lobby").await;
        org.enter_space(&other.id, "lobby").await;
        let EnterOutcome::Error(ServerMsg::Error { code, .. }) =
            org.enter_space(&other.id, &room).await
        else {
            panic!("expected a refusal")
        };
        assert_eq!(code, "space_locked");

        // A refusal there leaves a knock pending elsewhere as it was: the
        // knocker's client still shows it, and it can still be answered.
        let owner2 = connect(&org, "D", Some("d"), Role::Member).await;
        let open = create(&org, &owner2, "Open", true).await;
        assert!(matches!(
            org.enter_space(&other.id, &open).await,
            EnterOutcome::Knocking(_)
        ));
        assert!(matches!(
            org.enter_space(&other.id, &room).await,
            EnterOutcome::Error(_)
        ));
        org.knock_answer(&owner2.id, &other.id, true).await;
        assert_eq!(space_of(&org, &other).await, open);
    }

    #[tokio::test]
    async fn only_the_owner_locks_and_only_an_account_owns() {
        let org = Org::new("o", "O", None);
        let mut owner = connect(&org, "A", Some("a"), Role::Member).await;
        let mut other = connect(&org, "B", Some("b"), Role::Member).await;
        let guest = connect(&org, "G", Some("g"), Role::Guest).await;
        let anonymous = connect(&org, "N", None, Role::Admin).await;
        let room = create(&org, &owner, "Focus", false).await;

        // `mine` is per recipient.
        let mine = |c: &mut Conn| {
            c.drain()
                .into_iter()
                .rev()
                .find_map(|m| match m {
                    ServerMsg::Spaces { spaces } => Some(spaces),
                    _ => None,
                })
                .unwrap()
                .into_iter()
                .find(|s| s.id == room)
                .map(|s| (s.mine, s.locked))
                .unwrap()
        };
        assert_eq!(mine(&mut owner), (true, false));
        assert_eq!(mine(&mut other), (false, false));

        assert!(!org.set_space_lock(&other.id, &room, true).await);
        assert!(!org.set_space_lock(&owner.id, "dev", true).await);
        assert!(org.set_space_lock(&owner.id, &room, true).await);
        assert_eq!(mine(&mut other), (false, true));

        for c in [&guest, &anonymous] {
            assert_eq!(
                org.create_space(&c.id, "Mine".into(), TeamLayout::Meeting, true)
                    .await,
                CreateSpaceOutcome::Forbidden
            );
        }
    }

    #[tokio::test]
    async fn the_shelves_hold_the_files_of_every_chat_the_asker_may_read() {
        let org = Org::new("o", "O", None);
        let mut owner = connect(&org, "A", Some("a"), Role::Member).await;
        let mut other = connect(&org, "B", Some("b"), Role::Member).await;
        attach(&org, &owner, "", &["lobby1"]).await;
        let room = create(&org, &owner, "Private", true).await;
        org.enter_space(&owner.id, &room).await;
        attach(&org, &owner, "", &["locked1", "locked2"]).await;
        org.enter_space(&owner.id, "dev").await;

        let shelves = |msgs: Vec<ServerMsg>| {
            msgs.into_iter()
                .find_map(|m| match m {
                    ServerMsg::Files { files } => Some(files),
                    _ => None,
                })
                .unwrap()
                .into_iter()
                .map(|f| (f.file.id, f.space_id, f.by))
                .collect::<Vec<_>>()
        };
        let lobby1 = ("lobby1".to_string(), "lobby".to_string(), "A".to_string());
        // Newest message first, its files in their own order.
        org.send_files(&owner.id).await;
        assert_eq!(
            shelves(owner.drain()),
            [
                ("locked1".to_string(), room.clone(), "A".to_string()),
                ("locked2".to_string(), room.clone(), "A".to_string()),
                lobby1.clone(),
            ]
        );
        // A locked room's chat is for those who get in without a knock.
        org.send_files(&other.id).await;
        assert_eq!(shelves(other.drain()), [lobby1]);
    }

    #[tokio::test]
    async fn a_library_is_a_meeting_room_to_a_client_that_did_not_name_it() {
        let org = Org::new("o", "O", None);
        let mut old = connect(&org, "Old", Some("a"), Role::Member).await;
        let (tx, mut rx) = mpsc::channel(8);
        org.join(
            "New".into(),
            String::new(),
            None,
            vec![TeamLayout::Library],
            Some("b".into()),
            Role::Member,
            tx,
        )
        .await;
        org.create_space(&old.id, "Archive".into(), TeamLayout::Library, false)
            .await;

        let layout = |msgs: Vec<ServerMsg>| {
            msgs.into_iter()
                .rev()
                .find_map(|m| match m {
                    ServerMsg::Spaces { spaces } => Some(spaces),
                    _ => None,
                })
                .unwrap()
                .into_iter()
                .find(|s| s.name == "Archive")
                .unwrap()
                .layout
        };
        assert_eq!(layout(old.drain()), Some(TeamLayout::Meeting));
        let mut new = Vec::new();
        while let Ok(m) = rx.try_recv() {
            new.push(m);
        }
        assert_eq!(layout(new), Some(TeamLayout::Library));
    }

    #[tokio::test]
    async fn an_empty_team_space_is_deleted_by_its_owner_or_an_admin() {
        let store = Arc::new(Store::open_in_memory());
        let org = Org::new("o", "O", Some(store.clone()));
        let mut owner = connect(&org, "A", Some("a"), Role::Member).await;
        let mut other = connect(&org, "B", Some("b"), Role::Member).await;
        let admin = connect(&org, "C", Some("c"), Role::Admin).await;
        let room = create(&org, &owner, "Focus", true).await;

        // `removable` is per recipient.
        let removable = |c: &mut Conn, id: &str| {
            c.drain()
                .into_iter()
                .rev()
                .find_map(|m| match m {
                    ServerMsg::Spaces { spaces } => Some(spaces),
                    _ => None,
                })
                .unwrap()
                .into_iter()
                .find(|s| s.id == id)
                .map(|s| s.removable)
        };
        assert_eq!(removable(&mut owner, &room), Some(true));
        assert_eq!(removable(&mut other, &room), Some(false));

        use DeleteSpaceError::*;
        assert_eq!(org.delete_space(&other.id, &room).await, Err(Forbidden));
        assert_eq!(org.delete_space(&admin.id, "lobby").await, Err(Forbidden));
        assert_eq!(org.delete_space(&admin.id, "nope").await, Err(Unknown));

        // Not while somebody is inside.
        org.enter_space(&owner.id, &room).await;
        org.post_note(&owner.id, "hi", vec![file("f1")]).await.unwrap();
        assert_eq!(org.delete_space(&owner.id, &room).await, Err(Occupied));
        org.enter_space(&owner.id, "lobby").await;

        // A knock on it is turned away as it goes.
        org.enter_space(&other.id, &room).await;
        other.drain();
        assert_eq!(
            org.delete_space(&owner.id, &room).await,
            Ok(vec!["f1".to_string()]),
            "its chat's files are the caller's to delete"
        );
        assert_eq!(removable(&mut other, &room), None);
        assert!(org.inner.lock().await.knocks.is_empty());

        // An admin deletes a space that is not theirs; the seeded one has no owner.
        assert_eq!(org.delete_space(&admin.id, "dev").await, Ok(Vec::new()));

        // Gone from the store too, chat included, and the next one appends.
        create(&org, &owner, "Next", false).await;
        let cat = &store.load_all()[0];
        let names: Vec<&str> = cat.spaces.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["Lobby", "Next"]);
        assert!(cat.notes.is_empty());
    }

    #[tokio::test]
    async fn a_dropped_connection_comes_back_in_without_knocking() {
        let org = Org::new("o", "O", None);
        let owner = connect(&org, "A", Some("a"), Role::Member).await;
        let other = connect(&org, "B", Some("b"), Role::Member).await;
        let room = create(&org, &owner, "Focus", true).await;
        org.enter_space(&other.id, &room).await;
        org.knock_answer(&owner.id, &other.id, true).await;

        // A second device of an account already inside walks in too.
        let second = connect(&org, "B", Some("b"), Role::Member).await;
        assert!(matches!(
            org.enter_space(&second.id, &room).await,
            EnterOutcome::Snapshot(_)
        ));
        org.leave(&second.id).await;

        // The connection drops; the reconnect walks back in, once.
        org.leave(&other.id).await;
        let back = connect(&org, "B", Some("b"), Role::Member).await;
        assert!(matches!(
            org.enter_space(&back.id, &room).await,
            EnterOutcome::Snapshot(_)
        ));
        // Walking out on purpose is leaving: coming back is a knock.
        org.enter_space(&back.id, "lobby").await;
        assert!(matches!(
            org.enter_space(&back.id, &room).await,
            EnterOutcome::Knocking(_)
        ));
    }

    /// Put `a` and `b` in a call: `a` pages, `b` accepts.
    async fn call(org: &Org, a: &Conn, b: &Conn) {
        assert!(matches!(org.page(&a.id, &b.id).await, PageOutcome::Ringing));
        org.page_accept(&b.id, &a.id).await;
    }

    async fn paging_of(org: &Org, conn: &Conn) -> HashSet<String> {
        org.inner.lock().await.members[&conn.id].paging.clone()
    }

    fn join_rejected(conn: &mut Conn) -> Option<String> {
        conn.drain().into_iter().find_map(|m| match m {
            ServerMsg::JoinRejected { reason } => Some(reason),
            _ => None,
        })
    }

    #[tokio::test]
    async fn asking_to_join_a_call_is_put_to_everyone_in_it_and_one_yes_links_them_all() {
        let org = Org::new("o", "O", None);
        let mut a = connect(&org, "A", Some("a"), Role::Member).await;
        let mut b = connect(&org, "B", Some("b"), Role::Member).await;
        let mut c = connect(&org, "C", Some("c"), Role::Member).await;
        let mut bystander = connect(&org, "D", Some("d"), Role::Member).await;
        call(&org, &a, &b).await;
        for conn in [&mut a, &mut b, &mut c, &mut bystander] {
            conn.drain();
        }
        let asks = |conn: &mut Conn| {
            conn.drain()
                .into_iter()
                .filter_map(|m| match m {
                    ServerMsg::JoinAsk { id } => Some(id),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };

        org.join_ask(&c.id, &a.id).await;
        assert_eq!(asks(&mut a), vec![c.id.clone()]);
        assert_eq!(asks(&mut b), vec![c.id.clone()]);
        assert!(bystander.drain().is_empty());
        assert!(matches!(&c.drain()[..], [ServerMsg::JoinAsking { to }] if *to == a.id));

        // Until someone says yes there is no link: nothing C sends reaches
        // the call, so nobody in it answers with their microphone.
        org.route_signal(&c.id, &a.id, serde_json::json!({ "kind": "offer" }))
            .await;
        assert!(a.signals().is_empty());
        assert!(paging_of(&org, &c).await.is_empty());

        // Nobody it was not put to can answer it.
        org.join_answer(&bystander.id, &c.id, true).await;
        assert!(paging_of(&org, &c).await.is_empty());

        // B, who was not the one asked by name, lets C in: a full mesh.
        org.join_answer(&b.id, &c.id, true).await;
        let ids = |conns: [&Conn; 2]| {
            conns
                .map(|x| x.id.clone())
                .into_iter()
                .collect::<HashSet<_>>()
        };
        assert_eq!(paging_of(&org, &c).await, ids([&a, &b]));
        assert_eq!(paging_of(&org, &a).await, ids([&b, &c]));
        assert_eq!(paging_of(&org, &b).await, ids([&a, &c]));
        let connects = |conn: &mut Conn| {
            conn.drain()
                .into_iter()
                .filter_map(|m| match m {
                    ServerMsg::PageConnect { peer, .. } => Some(peer),
                    _ => None,
                })
                .collect::<HashSet<_>>()
        };
        assert_eq!(connects(&mut c), ids([&a, &b]));
        let got = a.drain();
        assert!(got
            .iter()
            .any(|m| matches!(m, ServerMsg::JoinEnd { id } if *id == c.id)));
        assert!(got
            .iter()
            .any(|m| matches!(m, ServerMsg::PageConnect { peer, .. } if *peer == c.id)));

        // One of three hanging up leaves the other two talking.
        org.page_end(&a.id, &b.id).await;
        org.page_end(&a.id, &c.id).await;
        assert_eq!(paging_of(&org, &b).await, HashSet::from([c.id.clone()]));
    }

    #[tokio::test]
    async fn a_request_to_join_is_turned_away_by_a_no_by_time_and_by_the_call_ending() {
        let org = Org::new("o", "O", None);
        let mut a = connect(&org, "A", Some("a"), Role::Member).await;
        let b = connect(&org, "B", Some("b"), Role::Member).await;
        let mut c = connect(&org, "C", Some("c"), Role::Member).await;

        // Nobody to ask: `to` is in no call.
        org.join_ask(&c.id, &a.id).await;
        assert_eq!(join_rejected(&mut c).as_deref(), Some("ended"));

        call(&org, &a, &b).await;
        org.join_ask(&c.id, &a.id).await;
        org.join_answer(&a.id, &c.id, false).await;
        assert_eq!(join_rejected(&mut c).as_deref(), Some("declined"));
        // Settled: a late yes from the other one changes nothing.
        org.join_answer(&b.id, &c.id, true).await;
        assert!(paging_of(&org, &c).await.is_empty());

        org.join_ask(&c.id, &a.id).await;
        let at = org.inner.lock().await.joins[&c.id].at;
        org.join_timeout(&c.id, at).await;
        assert_eq!(join_rejected(&mut c).as_deref(), Some("timeout"));

        // Withdrawn: the banner goes, and a yes after it does nothing.
        org.join_ask(&c.id, &a.id).await;
        a.drain();
        org.join_cancel(&c.id).await;
        assert!(a
            .drain()
            .iter()
            .any(|m| matches!(m, ServerMsg::JoinEnd { id } if *id == c.id)));
        org.join_answer(&a.id, &c.id, true).await;
        assert!(paging_of(&org, &c).await.is_empty());

        // Asking someone in no call is turned away, and takes the earlier
        // request with it: nobody can let C in from a banner C no longer has.
        org.join_ask(&c.id, &a.id).await;
        c.drain();
        org.join_ask(&c.id, &c.id).await;
        assert_eq!(join_rejected(&mut c).as_deref(), Some("ended"));
        org.join_answer(&a.id, &c.id, true).await;
        assert!(paging_of(&org, &c).await.is_empty());

        // Do-not-disturb is not asked.
        org.set_status(&a.id, None, Some(true)).await;
        org.join_ask(&c.id, &a.id).await;
        assert_eq!(join_rejected(&mut c).as_deref(), Some("dnd"));
        org.set_status(&a.id, None, Some(false)).await;

        // The call ends while the request waits.
        org.join_ask(&c.id, &a.id).await;
        c.drain();
        org.page_end(&a.id, &b.id).await;
        assert_eq!(join_rejected(&mut c).as_deref(), Some("ended"));
        assert!(org.inner.lock().await.joins.is_empty());

        // So does it when the last one asked drops instead of hanging up.
        call(&org, &a, &b).await;
        org.join_ask(&c.id, &a.id).await;
        c.drain();
        org.leave(&b.id).await;
        assert_eq!(join_rejected(&mut c).as_deref(), Some("ended"));
    }

    #[tokio::test]
    async fn a_request_to_join_goes_when_the_asker_leaves_or_takes_another_call() {
        let org = Org::new("o", "O", None);
        let mut a = connect(&org, "A", Some("a"), Role::Member).await;
        let b = connect(&org, "B", Some("b"), Role::Member).await;
        let c = connect(&org, "C", Some("c"), Role::Member).await;
        let d = connect(&org, "D", Some("d"), Role::Member).await;
        call(&org, &a, &b).await;
        let ended = |conn: &mut Conn| {
            conn.drain()
                .iter()
                .any(|m| matches!(m, ServerMsg::JoinEnd { .. }))
        };

        // Someone already in a call cannot ask to join another.
        org.join_ask(&a.id, &b.id).await;
        assert!(org.inner.lock().await.joins.is_empty());

        // Picking up a call of their own withdraws the request.
        org.join_ask(&c.id, &a.id).await;
        a.drain();
        call(&org, &d, &c).await;
        assert!(ended(&mut a));
        org.join_answer(&a.id, &c.id, true).await;
        assert_eq!(paging_of(&org, &c).await, HashSet::from([d.id.clone()]));
        org.page_end(&c.id, &d.id).await;

        org.join_ask(&c.id, &a.id).await;
        a.drain();
        org.leave(&c.id).await;
        assert!(ended(&mut a));
    }
}
