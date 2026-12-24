/**
 * main.ts — Application entry point for the Hiroba client (v2).
 *
 * This module owns global app state and acts as the integration layer:
 *  - Bootstraps the UI (join form → space + sidebar + tabs).
 *  - Opens the WebSocket via net.ts and handles all server messages, across
 *    BOTH scopes: the org roster (sidebar) and the current space (canvas).
 *  - Routes messages to render.ts, audio.ts, and input.ts.
 *  - Switches spaces (tabs), pages members (cross-space 1:1), and reflects
 *    presence/status in the sidebar.
 *  - Drives ONE demand-driven rAF loop that ticks input, updates audio gains
 *    and levels, and renders — then sleeps when the space is still and silent
 *    so idle CPU stays ≈ 0% (NFR-01). An idle timer also flips the user to
 *    `away` so others see it and the loop can rest.
 *  - Recovers from unexpected disconnects with bounded auto-reconnect.
 *
 * Invariant: while in the "space" state, `session` is non-null.
 */

import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { relaunch } from "@tauri-apps/plugin-process";
import { captureSystemAudio } from "./sysaudio.js";
import { HirobaNet } from "./net.js";
import { Renderer, type FrameLevels, type RenderActivity } from "./render.js";
import { InputHandler, isTypingTarget } from "./input.js";
import { AudioEngine, BackgroundEffectError, inGroupPlace, spatialGain } from "./audio.js";
import type { CameraBackground } from "./background.js";
import {
  BUILT_IN_ENDPOINTS,
  DESKTOP_APP_FOR_THIS_OS,
  UIManager,
  type InviteEntry,
  type InviteSource,
  type JoinFormValues,
  type MemberEntry,
  type PanelVideo,
  type Profile,
  type RosterEntry,
  type ShareTarget,
} from "./ui.js";
import {
  isLowRateFrameDue,
  LOW_RATE_FRAME_MS,
  shouldDraw,
  shouldKeepAwake,
} from "./loop.js";
import { startUpdateChecks } from "./updater.js";
import { layoutVideos, type LaidOutVideo } from "./videolayout.js";
import {
  installedAppInvite,
  inviteFromLocation,
  openAppIfPreferred,
  returnFromLocation,
  setPrefersApp,
  startDeepLinkListener,
  webSignInFromLocation,
} from "./deeplink.js";
import { filesEndpointFromWs, resolveIceServers, type IceResolution } from "./config.js";
import { locale, spaceLabel, t } from "./i18n.js";
import {
  askToJoin,
  clearSession,
  CodeRejectedError,
  type ColleagueOrg,
  colleagueOrgs,
  createOrg,
  CodeThrottledError,
  decodeClaims,
  emailStart,
  emailVerify,
  guestLogin,
  HandoffRejectedError,
  loadGuestId,
  InviteRejectedError,
  inviteLinkUrl,
  isLive,
  isTauri,
  listOrgs,
  renameOrg,
  sendSupport,
  loadSession,
  oauthLogin,
  openExternal,
  OrgCreateRefusedError,
  redeemHandoff,
  saveSession,
  startWebLogin,
  supersedeRestore,
  switchOrg,
  type AuthSession,
  type OAuthProvider,
  type SessionClaims,
  type OAuthResult,
  type OrgSummary,
  type RestoreResult,
} from "./auth.js";
import { boardGeometry, boardOpen } from "./board.js";
import { bringsNews, unreadNotes } from "./chat.js";
import {
  isDecor,
  rectContains,
  type NoteInfo,
  type Org,
  type Peer,
  type RosterMember,
  type SpaceDescriptor,
  type Status,
  type TeamLayout,
  type VideoKind,
  type WelcomeMsg,
  NAMED_LAYOUTS,
} from "./protocol.js";

// ---------------------------------------------------------------------------
// Active session state (null when on the join / reconnect screen)
// ---------------------------------------------------------------------------

interface Session {
  net: HirobaNet;
  input: InputHandler;
  audio: AudioEngine;

  /** Our own identity (id is server-assigned, name/color/avatar from the join form). */
  self: { id: string; name: string; color: string; avatar?: string };
  /** The org we are signed into; keys the per-space chat read marks. */
  orgId: string;

  /** Current space we're present in (the 2D canvas scope). */
  spaceId: string;
  space: SpaceDescriptor;
  /** Full space catalog (drives the tabs). */
  spaces: SpaceDescriptor[];
  /** The current space's chat; null until the server sends it. */
  notes: NoteInfo[] | null;
  /** We may react to its messages (the server holds our reactions by account). */
  canReact: boolean;
  /** The chat panel is open. */
  chatOpen: boolean;
  /** It opened because we walked up to the board (so walking off closes it). */
  chatByWalk: boolean;
  /** We are standing by the board (with hysteresis, see board.ts). */
  nearBoard: boolean;
  /** The newest message id seen with the chat open and the window focused;
   *  newer ones are unread.
   *  Persisted per space (see `LS_CHAT_SEEN`), so what came in while the app
   *  was closed still counts as new. */
  chatSeenId: number;
  /** While open: the first message that was unread when it opened, for the
   *  "new" rule. Null when it opened on nothing new. */
  chatNewFrom: number | null;

  /** Org roster, excluding self (drives the sidebar). */
  roster: Map<string, RosterMember>;
  /** Members reported disconnected — kept greyed in the roster. */
  offline: Set<string>;

  /** Latest known positions for peers in the *current space*. */
  peerPositions: Map<string, { x: number; y: number }>;

  /** Established page links: peer id → display name (for the call banner). */
  pages: Map<string, string>;
  /** Outgoing rings awaiting accept: peer id → display name. */
  ringingOut: Map<string, string>;
  /** Incoming offers awaiting accept/decline: peer id → display name. */
  ringingIn: Map<string, string>;
  /** Knocks on a locked space put to us: knocker id → space id. */
  knocksIn: Map<string, string>;
  /** The locked space we are knocking on, waiting to be let in. */
  knockingAt: string | null;
  /** Who is asking to join the call we are in. */
  joinsIn: Set<string>;
  /** Whose call we are asking to join, waiting to be let in. */
  joiningTo: string | null;
  /** Each peer's live screen share and camera, keyed by peer id. */
  remoteVideos: Map<string, Record<VideoKind, MediaStream | null>>;
  /** True when the user dismissed the remote video panel (minimize). */
  screenDismissed: boolean;
  /** The video the user clicked onto the stage (a ShownVideo key),
   *  overriding videolayout.ts's default; cleared once it goes away. */
  pickedVideo: string | null;

  /** User-controllable status flags (effective status is server-computed). */
  away: boolean;
  dnd: boolean;

  /** True if we auto-unmuted for a page so we can restore mute when it ends. */
  pageAutoUnmuted: boolean;
}

let session: Session | null = null;

// Audio device preference, persisted across sessions (mirrors ui.ts's LS_*
// convention; this module owns AudioEngine, so it owns these two keys).
const LS_MIC_DEVICE = "hiroba_mic_device";
const LS_SPEAKER_DEVICE = "hiroba_speaker_device";
/** Set once the movement hint has done its job. It teaches WASD/click-to-walk,
 *  which nobody needs to be told twice — a hint that returns on every join
 *  stops reading as onboarding and starts reading as clutter. */
const LS_MOVE_HINT_SEEN = "hiroba_move_hint_seen";
/** A call we did not take: it rang out or was withdrawn, or it came while we
 *  were in do-not-disturb or in a call. */
interface MissedCall {
  name: string;
  /** When the last one came, ms epoch. */
  at: number;
  count: number;
}

/** Missed calls by caller id, in the org `missedOrg`. Outside the session so
 *  they are still there after a reconnect (a laptop that slept). */
const missedCalls = new Map<string, MissedCall>();
let missedOrg = "";
/** The count the Dock / taskbar badge was last set to. */
let appBadge = 0;
/** The Dock / taskbar was already asked to point at new chat messages since
 *  the window lost focus: one alert per absence, the badge counts the rest. */
let chatAlerted = false;

/** `{ "<orgId>/<spaceId>": <newest message id seen> }`. Note ids are org-wide
 *  and monotonic on the server, so a stored id stays meaningful across
 *  restarts of either side. */
const LS_CHAT_SEEN = "hiroba_chat_seen";

function readChatSeen(): Record<string, number> {
  try {
    const raw = localStorage.getItem(LS_CHAT_SEEN);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function chatSeenKey(s: Session): string {
  return `${s.orgId}/${s.spaceId}`;
}

// Reconnect bookkeeping.
const MAX_RECONNECT = 6;
/** Retry cadence while the OS reports no network (these attempts are free —
 *  see {@link scheduleReconnect}). The "online" event is the fast path; this is
 *  the floor under it. */
const OFFLINE_RETRY_MS = 5000;
/** Free (offline) attempts still get a ceiling: Windows can report `onLine`
 *  false with the network up (VPNs, virtual adapters), and without a cap that
 *  misreport turns an unreachable server into reconnecting forever. Wall-clock
 *  from the drop (attempt counts would stretch with per-phase timeouts), long
 *  enough for any awake network outage worth riding out. */
const OFFLINE_WINDOW_MS = 3 * 60_000;
/** A retry timer firing this far past its delay means the machine was
 *  suspended, not waiting — the offline window restarts on resume. */
const SUSPEND_GAP_MS = 30_000;
let lastJoin: JoinFormValues | null = null;
let userLeaving = false; // suppresses reconnect when the user left on purpose
let reconnectAttempts = 0;
/** When the current reconnect sequence stops being worth offline retries.
 *  Anchored once per drop ({@link onSessionDropped}); deliberately NOT
 *  extended by online/offline flapping. */
let offlineDeadline = 0;
let reconnectTimer = 0;
/** Where auto-reconnect stands. `waiting` means a retry is on the clock and a
 *  returning network should cut that wait short; `connecting` means an attempt
 *  is already in flight and must be left to finish. */
let reconnectState: "idle" | "waiting" | "connecting" = "idle";
/** The drop we're recovering from killed a live call. Both sides just go quiet
 *  (the peer is told no differently than a hang-up), so the least we can do is
 *  say so on the way back in. */
let droppedInCall = false;
/** Where the drop left us. The server lands every connect at the lobby's
 *  spawn point, so the reconnect after a sleep would otherwise move us there
 *  (see {@link resumeWelcome}). Only the auto-reconnect reads it: a fresh
 *  join still starts in the lobby. */
let resumeAt: { spaceId: string; x: number; y: number } | null = null;

// Heartbeat: the client pings, the server echoes `pong`. A half-open socket
// (sleep resume, network switch — routine on Windows) fires no close event
// until TCP gives up, minutes later or never; missed pongs turn that into a
// prompt drop + reconnect. The dead check is armed by the `heartbeat`
// capability flag in `welcome` — servers that predate `pong` (they ignore
// unknown messages) never get a healthy connection killed. A pong also arms
// it, covering servers built in the window where `pong` existed but the
// welcome flag didn't.
const HEARTBEAT_MS = 15_000;
/** Unanswered pings tolerated before the connection is declared dead. */
const HEARTBEAT_MISSED_LIMIT = 2;
let heartbeatTimer = 0;
let heartbeatMissed = 0;
let heartbeatCapable = false;

/** TURN credentials from `/ice` expire (server-reported ttl); re-resolve at
 *  half-life so peer connections opened hours into a session still relay.
 *  A failed refresh keeps the current list and retries shortly — a blip must
 *  not quietly downgrade the rest of the day to STUN. */
const ICE_REFRESH_RETRY_MS = 60_000;
let iceRefreshTimer = 0;

/** The server closes a connection when the token it was opened with expires
 *  (`exp` plus its 60s leeway) unless `reauth` hands it a fresh one. That
 *  minute past `exp` is the window to renew in; a failed attempt retries
 *  inside it, and past it the reconnect path takes over. */
const REAUTH_LEEWAY_MS = 60_000;
const REAUTH_RETRY_MS = 15_000;
let reauthTimer = 0;

// Loop bookkeeping.
let rafId = 0;
let rafScheduled = false;
let frameRunning = false;
let dirty = false;
let renderActivity: RenderActivity = { highRate: false, lowRate: false };
let audioActive = false;
let lastLowRateFrame = Number.NEGATIVE_INFINITY;
let effectsNow = 0;

// Audio-settings panel: a small dedicated timer drives the level meter while
// the main demand-driven loop may be asleep (e.g. testing the mic alone).
let audioSettingsTimer = 0;

// Ambient-prompt state.
let moveHintActive = false;
let nudgeShown = false;
let inMeetingRoom = false;
let shareTargetShown: ShareTarget = null;
let connectAbort: AbortController | null = null;

// Idle → away (NFR-01: dim + go quiet after inactivity).
// Keep IDLE_MINUTES in sync with the "5 minutes" copy in i18n activeTitle/awayTitle.
const IDLE_MINUTES = 5;
const IDLE_MS = IDLE_MINUTES * 60 * 1000;
let idleTimer = 0;

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

const canvas = document.getElementById("space") as HTMLCanvasElement;
if (!canvas) throw new Error("Missing <canvas id='space'>");

const renderer = new Renderer(canvas);
renderer.setWakeCallback(wake);

const ui = new UIManager(
  {
    onJoin: handleJoin,
    onCancelConnect: handleCancelConnect,
    onLogin: handleLogin,
    onEmailStart: handleEmailStart,
    onEmailVerify: handleEmailVerify,
    onLogout: handleLogout,
    onNewOrg: handleNewOrg,
    onProfileChange: handleProfileChange,
    onEndpointsChange: handleEndpointsChange,
    onSwitchOrg: (orgSlug) => void handleSwitchOrg(orgSlug, session !== null),
    onCreateOrg: handleCreateOrg,
    onCancelOrgSetup: handleCancelOrgSetup,
    onAskToJoin: (orgSlug) => void handleAskToJoin(orgSlug),
    onSendInviteEmails: handleSendInviteEmails,
    onCopyInviteLink: handleCopyInviteLink,
    onHeardFrom: (source) => void handleHeardFrom(source),
    onOpenInvitePanel: handleOpenInvitePanel,
    onIssueInvite: handleIssueInvite,
    onRevokeInvite: handleRevokeInvite,
    onPostNote: handlePostNote,
    onRemoveNote: (id) => session?.net.send({ t: "remove_note", id }),
    onReact: (id, emoji) => session?.net.send({ t: "react", id, emoji }),
    onSetChatOpen: (open) => setChatOpen(open, false, open),
    onFill: (fill) => {
      renderer.setFill(fill);
      syncVideoViews(); // the phone layout keeps the video panel in one place
    },
    onVideoDockChange: syncVideoViews,
    onRoomInset: (inset) => renderer.setInset(inset),
    onOpenMembersPanel: handleOpenMembersPanel,
    onRemoveMember: handleRemoveMember,
    onSetMemberRole: handleSetMemberRole,
    onSetDecor: (decor) => session?.net.send({ t: "set_decor", decor }),
    onRenameOrg: handleRenameOrg,
    onSendSupport: handleSendSupport,
    onOpenBilling: handleOpenBilling,
    onMicToggle: handleMicToggle,
    onSetAutostart: (enabled) => void handleSetAutostart(enabled),
    onOpenAudioSettings: handleOpenAudioSettings,
    onCloseAudioSettings: handleCloseAudioSettings,
    onMicDeviceChange: handleMicDeviceChange,
    onSpeakerDeviceChange: handleSpeakerDeviceChange,
    onCameraBackgroundChange: handleCameraBackgroundChange,
    onLeave: handleLeave,
    onCancelReconnect: handleCancelReconnect,
    onEnterSpace: handleEnterSpace,
    onCreateSpace: handleCreateSpace,
    onSetSpaceLock: handleSetSpaceLock,
    onDeleteSpace: handleDeleteSpace,
    onWave: handleWave,
    onPage: handlePage,
    onDismissMissed: clearMissedCall,
    onPageAccept: handlePageAccept,
    onHangUp: handleHangUp,
    onScreenShareToggle: handleScreenShareToggle,
    onCameraToggle: handleCameraToggle,
    onCloseScreenShare: handleCloseScreenShare,
    onReopenScreenShare: handleReopenScreenShare,
    onVideoClick: handleVideoClick,
    onSetStatus: handleSetStatus,
    onLocaleChange: handleLocaleChange,
  },
  { tauri: isTauri() },
);

const frameLevels: FrameLevels = {
  selfLevel: 0,
  levelOf: (id) => (session ? session.audio.getLevel(id) : 0),
};

ui.showJoin();

// Desktop auto-update: periodic check → banner → install + relaunch.
// No-op in plain-browser sessions.
startUpdateChecks(ui);

// Sign-in handoff deep links (hiroba://auth/<code>): the invite page's "open
// in Hiroba" button, after the invitee signed in and joined there. No-op
// outside Tauri. Open links (hiroba://open[/<org>]) come from a member who
// followed an invite link with the app installed: they carry no session, the
// app just walks into its office.
startDeepLinkListener(
  (code) => void handleHandoff(code, true),
  (orgSlug) => {
    openLinkPending = orgSlug;
    void enterOpenedOrg();
  },
);

// Browser guest: the web build opened from an invite link (?invite=…). The
// invite stands in for a sign-in — `effectiveToken` trades it for a guest
// session on every connect, so a re-entry hours later needs no new link.
// Such a tab is the guest's choice on the invite page, so it offers no member
// sign-in (see `offerSignIn`).
const urlInvite = inviteFromLocation();
// The installed app opens without one; it enters with the invite its browser
// was last opened with — unless a member is signed in.
const installedInvite = urlInvite ? "" : installedAppInvite();
// The page that sent the guest here (the landing page's demo button): leaving
// goes back to it instead of stranding them on the join form.
const guestReturnUrl = urlInvite ? returnFromLocation() : "";

/** The invite a browser guest enters with right now, or `""` (a member, or
 *  no invite at all). A guest's own session doesn't count as a member: it is
 *  minted afresh from the invite on every connect. */
function guestInvite(): string {
  const member = authSession !== null && authSession.claims.role !== "guest";
  return urlInvite || (member ? "" : installedInvite);
}
/** A guest entry a member may have reached with the app installed: a tab
 *  opened on an invite link of a real org (the demo's link names a page to go
 *  back to, and has no members). */
const offerOpenApp = urlInvite !== "" && guestReturnUrl === "";
// Nobody is signed in yet; `reflectAuthSession` keeps this current from here.
ui.setGuestMode(urlInvite !== "" || installedInvite !== "", offerOpenApp);
if (offerOpenApp && DESKTOP_APP_FOR_THIS_OS) openAppIfPreferred();

// Warm the connections a join will open — auth (`/guest`, session restore)
// and the signaling host (`/ice`) — while the user is still typing a name.
// A cold origin otherwise pays DNS + TCP + TLS in front of its first request,
// and the join chain is sequential, so that showed up as ~1s of the wait.
// A hint only: an unparseable Advanced URL just goes without one (the join
// itself reports it).
function preconnect(url: string): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return;
  }
  // The hint wants the HTTP(S) origin; `/ice` lives on the WS host anyway.
  if (u.protocol === "wss:") u.protocol = "https:";
  else if (u.protocol === "ws:") u.protocol = "http:";
  const link = document.createElement("link");
  link.rel = "preconnect";
  link.href = u.origin;
  document.head.append(link);
}
preconnect(ui.getAuthUrl());
preconnect(ui.getServerUrl());

// The browser build installs as an app (manifest.webmanifest). Chrome offers
// that only under a service worker with a fetch handler (public/sw.js), and
// its prompt is held back here so the phone layout can offer it in its own
// words instead of Chrome's mini-infobar.
if (!isTauri()) {
  void navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`);
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    ui.offerInstall(e);
  });
}

if (isTauri()) {
  const appWindow = getCurrentWindow();
  void appWindow
    .onCloseRequested(async (event) => {
      try {
        leaveSession();
        await appWindow.hide();
        event.preventDefault();
      } catch (error) {
        console.error("[window] close cleanup failed:", error);
      }
    })
    .then(() => invoke("mark_close_handler_ready"))
    .catch((error) => { throw error; });
}

// Push-to-toggle mute shortcut (M) — standard in voice tools. Ignores typing
// contexts and modifier chords so it never hijacks text input or app shortcuts.
window.addEventListener("keydown", (e) => {
  if (!session) return;
  if (e.code !== "KeyM" || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
  if (isTypingTarget(e.target)) return;
  void handleMicToggle();
});

// Click-to-walk / click-to-sit: a click on a seat walks to that stool and
// settles into the seated pose; a click on open floor sets a free walk target.
// Dragging with the button held steers free walk (seats are only snap-picked
// on pointerdown so dragging across furniture doesn't re-target every stool).
// Keyboard input still wins — input.ts drops the target on the first key.
function walkTo(clientX: number, clientY: number): void {
  if (!session) return;
  const world = renderer.screenToWorld(clientX, clientY);
  if (!world) return;
  session.input.setMoveTarget(world.x, world.y);
}

// Where a seat click went down, in client px. A normal click wobbles a pixel
// or two before pointerup; without this anchor that wobble would re-target
// off the seat centre and the walk would no longer settle into the seat.
let seatClickAnchor: { x: number; y: number } | null = null;
const SEAT_DRAG_SLOP_PX = 8;

/** Open / close the chat. `byWalk` opens are undone by walking off the
 *  board; a button open stays until closed on purpose. */
function setChatOpen(open: boolean, byWalk: boolean, focus = false): void {
  if (!session) return;
  session.chatByWalk = open && byWalk;
  if (open === session.chatOpen) return;
  session.chatOpen = open;
  if (open) {
    session.chatNewFrom = unreadNotes(session.notes, session.chatSeenId)[0]?.id ?? null;
    renderChatPanel();
    syncChatRead();
  } else {
    session.chatNewFrom = null;
  }
  ui.setChatVisible(open, focus);
}

function renderChatPanel(): void {
  if (!session?.notes) return;
  ui.renderChat(session.notes, spaceName(session.spaceId), session.chatNewFrom, session.canReact);
}

/** Take the chat as read if it is in front of the user — open, in a focused
 *  window — and bring the unread badges up to date either way. */
function syncChatRead(): void {
  if (!session) return;
  if (session.notes && session.chatOpen && document.hasFocus()) {
    session.chatSeenId = Math.max(session.chatSeenId, ...session.notes.map((n) => n.id));
    const seen = readChatSeen();
    seen[chatSeenKey(session)] = session.chatSeenId;
    localStorage.setItem(LS_CHAT_SEEN, JSON.stringify(seen));
  }
  const unread = unreadNotes(session.notes, session.chatSeenId).length;
  renderer.setBoardNotes(session.notes === null ? null : unread);
  ui.setChatUnread(unread);
  syncAppBadge();
}

/**
 * Open the chat when we walk up to the board, close it again when we walk
 * off — unless it was opened from the button meanwhile. Without a chat
 * (`notes` null: between spaces, or a server that has none) it stays closed.
 */
function updateBoardProximity(x: number, y: number): void {
  if (!session) return;
  const board = boardGeometry(session.space);
  const near =
    session.notes !== null &&
    boardOpen(session.nearBoard, Math.hypot(x - board.standX, y - board.standY));
  if (near === session.nearBoard) return;
  session.nearBoard = near;
  if (near) {
    // On a phone the chat takes the screen: walking past the board must not
    // pull the user out of the office (a tap on the board still opens it).
    if (!session.chatOpen && !ui.phoneLayout()) setChatOpen(true, true);
  } else if (session.chatByWalk) {
    setChatOpen(false, false);
  }
}

/** Whether a roster member can be paged (same rules as the sidebar button). */
function canPagePeer(id: string): boolean {
  if (!session) return false;
  if (id === session.self.id) return false;
  if (session.offline.has(id)) return false;
  if (session.pages.has(id)) return false;
  if (session.ringingOut.has(id) || session.ringingIn.has(id)) return false;
  return session.roster.has(id);
}

/** Whether calling `id` means asking to join a call: they are in one, and we
 *  are in none (PROTOCOL.md §"Joining a live call"). */
function joinsCall(id: string): boolean {
  if (!session || session.pages.size > 0 || session.offline.has(id)) return false;
  return session.roster.get(id)?.status === "in_call";
}

/** Whether client px (x, y) is on a shelf that opens: on a server that
 *  takes no attachments the shelves are furniture. */
function onShelf(x: number, y: number): boolean {
  return ui.takesFiles && renderer.shelfAtScreen(x, y);
}

/** A click (or tap) on the floor at client px (x, y). */
function pressFloor(x: number, y: number): void {
  if (!session) return;

  // Peers first: clicking someone sitting on a stool should page them, not re-sit.
  const peerId = renderer.peerAtScreen(x, y);
  if (peerId && canPagePeer(peerId)) {
    handlePage(peerId);
    renderer.setPageHover(null);
    renderer.setSeatHover(null);
    canvas.classList.remove("can-page", "can-sit", "can-read");
    return;
  }

  // The board opens the chat from wherever we stand; no walk needed.
  if (renderer.boardAtScreen(x, y)) {
    setChatOpen(true, false, true);
    return;
  }

  // A library's shelves hold what every room's chat has attached.
  if (onShelf(x, y)) {
    session.net.send({ t: "list_files" });
    return;
  }

  const seat = renderer.seatAtScreen(x, y);
  if (seat) {
    session.input.setMoveTarget(seat.x, seat.y);
    seatClickAnchor = { x, y };
    return;
  }

  seatClickAnchor = null;
  walkTo(x, y);
}

// On a room wider than the viewport (a phone held upright) a drag looks
// around instead of steering, so a press waits to learn which it is: past
// the slop it pans, else its release acts as the click it was.
let panPress: { x: number; y: number; lastX: number; panning: boolean } | null = null;
const PAN_SLOP_PX = 8;

canvas.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  if (!session || !e.isPrimary) return;
  if (renderer.pannable()) {
    panPress = { x: e.clientX, y: e.clientY, lastX: e.clientX, panning: false };
    return;
  }
  pressFloor(e.clientX, e.clientY);
});

canvas.addEventListener("pointermove", (e) => {
  if (panPress && e.isPrimary) {
    if (!panPress.panning && Math.hypot(e.clientX - panPress.x, e.clientY - panPress.y) >= PAN_SLOP_PX) {
      panPress.panning = true;
    }
    if (panPress.panning) renderer.panBy(e.clientX - panPress.lastX);
    panPress.lastX = e.clientX;
    return;
  }
  if (e.buttons === 1) {
    if (!session || !e.isPrimary) return;
    // Free-steer while dragging; don't snap to every seat under the path.
    // A seat click keeps its snap until the pointer clearly drags away.
    if (seatClickAnchor) {
      const moved = Math.hypot(e.clientX - seatClickAnchor.x, e.clientY - seatClickAnchor.y);
      if (moved < SEAT_DRAG_SLOP_PX) return;
      seatClickAnchor = null;
    }
    walkTo(e.clientX, e.clientY);
    return;
  }
  if (!session) return;
  const peerId = renderer.peerAtScreen(e.clientX, e.clientY);
  const pageable = !!(peerId && canPagePeer(peerId));
  renderer.setPageHover(pageable ? peerId : null);
  canvas.classList.toggle("can-page", pageable);

  if (pageable) {
    renderer.setSeatHover(null);
    canvas.classList.remove("can-sit", "can-read");
    return;
  }

  canvas.classList.toggle(
    "can-read",
    renderer.boardAtScreen(e.clientX, e.clientY) || onShelf(e.clientX, e.clientY),
  );

  const seat = renderer.seatAtScreen(e.clientX, e.clientY);
  renderer.setSeatHover(seat);
  canvas.classList.toggle("can-sit", !!seat);
});

canvas.addEventListener("pointerup", (e) => {
  seatClickAnchor = null;
  const press = panPress;
  panPress = null;
  if (press && !press.panning && e.isPrimary) pressFloor(press.x, press.y);
});

canvas.addEventListener("pointercancel", () => {
  panPress = null;
});

canvas.addEventListener("pointerleave", () => {
  seatClickAnchor = null;
  panPress = null;
  renderer.setPageHover(null);
  renderer.setSeatHover(null);
  canvas.classList.remove("can-page", "can-sit");
});

// Closing the window is an intentional leave: tell the server so peers see us
// go immediately instead of waiting out the server's disconnect timeout.
window.addEventListener("pagehide", () => {
  leaveSession();
});

// ---------------------------------------------------------------------------
// OAuth session (FR-13 / AUTH_PLAN §2)
// ---------------------------------------------------------------------------

/** The signed-in session, restored from the OS keychain at boot. Its JWT is
 *  what `hello.token` / `GET /ice` carry; a manual token in the Advanced
 *  section (self-host edge cases) still takes precedence if typed. */
let authSession: AuthSession | null = null;

/** Backoff for a restore the auth server was merely unreachable for. A launch
 *  with no network must not end up looking like a signed-out one, so the stored
 *  session stays on screen while the renewal is retried in the background. The
 *  last delay repeats for as long as the app is open. */
const RESTORE_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
let restoreAttempt = 0;
let restoreTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Adopt whatever the keychain still holds. Only a session the auth server has
 * actually disowned (or one that was never there) puts the sign-in form back on
 * screen — a keychain we can't read or a server we can't reach says so instead,
 * because "sign in again" is the one instruction that doesn't fix either.
 */
async function restoreAuthSession(): Promise<void> {
  if (!signInOffered) return;
  // Signed in for other servers than the ones configured: the stored session
  // stays put (it comes back when the settings do) but is neither renewed
  // here nor used.
  if (!sessionUsableWith(ui.getServerUrl())) return stepSessionAside();
  // A live session in hand beats anything on disk — and a retry that fired
  // after an interactive sign-in must not undo it.
  if (authSession && isLive(authSession.claims)) return cancelRestoreRetry();
  // loadSession is written not to throw; should it ever manage to, the sign-in
  // form still has to come back — a stuck placeholder leaves no way in at all.
  const { session, problem } = await loadSession(ui.getAuthUrl()).catch(
    (): RestoreResult => ({ session: null }),
  );
  // Anything the user did while that was in flight outranks its answer: a fresh
  // sign-in must not be overwritten by a restore that started before it. (A
  // sign-out is handled a layer down — loadSession comes back empty for one.)
  if (authSession && isLive(authSession.claims)) return cancelRestoreRetry();
  authSession = session;
  reflectAuthSession();
  if (problem === "keychain") ui.showError(session ? t.errSessionNotSaved : t.errKeychain);
  if (problem === "network") scheduleRestoreRetry();
  else cancelRestoreRetry();
  enterAtLogin();
  // An open link that launched the app waited for this; signed out, it has
  // done all it can by putting the sign-in form on screen.
  await enterOpenedOrg();
  openLinkPending = null;
}

// ---------------------------------------------------------------------------
// Open at login
// ---------------------------------------------------------------------------
// An office has people in it only while their apps are open, so the desktop
// app starts with the computer (src-tauri/src/autostart.rs): on from the first
// signed-in entry, off again from the settings panel. A launch at login comes
// up minimised and walks into the office by itself — muted like every entry,
// and away after the usual idle minutes if nobody is at the keyboard.

/** Set once opening at login has been decided on this device, by the first
 *  signed-in entry or by the user's own hand in settings — so it is turned on
 *  once, and never back on after they turned it off. */
const LS_AUTOSTART_SET = "hiroba_autostart_set";

/** The OS started this launch at login and it has yet to enter the office. */
let enterAtLoginPending = false;

if (isTauri()) {
  void invoke<boolean>("autostart_enabled").then((on) => ui.setAutostart(on));
  void invoke<boolean>("launched_at_login").then((atLogin) => {
    enterAtLoginPending = atLogin;
    enterAtLogin();
  });
  // Login often beats the network: the entry waits for it.
  window.addEventListener("online", enterAtLogin);
}

/** Enter the office on a launch at login, once: when the restored session is
 *  in hand and the network is up. Without a session the sign-in form waits
 *  in the minimised window, as on any launch. */
function enterAtLogin(): void {
  if (!enterAtLoginPending || session || !navigator.onLine) return;
  if (!authSession || !isLive(authSession.claims)) return;
  enterAtLoginPending = false;
  ui.submitJoin();
}

/** The org an open link (hiroba://open[/<org>], `""` for whichever the session
 *  is in) asked for and that has yet to be entered. */
let openLinkPending: string | null = null;

/** Walk into the office an open link pointed at, once a session is in hand:
 *  the session's own org as it is, another of the account's orgs by switching
 *  to it. An org the account is not in leaves everything where it was. */
async function enterOpenedOrg(): Promise<void> {
  if (openLinkPending === null || !authSession) return;
  const orgSlug = openLinkPending;
  openLinkPending = null;
  if (orgSlug === "" || orgSlug === authSession.claims.org) {
    if (!session) ui.submitJoin();
    return;
  }
  await syncOrgList();
  if (orgList.some((o) => o.slug === orgSlug)) await handleSwitchOrg(orgSlug, true);
}

/** The first signed-in entry on this device turns opening at login on and
 *  says so. Not under `tauri dev`, which would register the debug binary. */
async function enableAutostartOnce(): Promise<void> {
  if (!isTauri() || import.meta.env.DEV || !authSession) return;
  if (localStorage.getItem(LS_AUTOSTART_SET)) return;
  localStorage.setItem(LS_AUTOSTART_SET, "1");
  const on = await invoke<boolean>("set_autostart", { enabled: true });
  ui.setAutostart(on);
  if (on) ui.showToast(t.autostartEnabled);
}

async function handleSetAutostart(enabled: boolean): Promise<void> {
  localStorage.setItem(LS_AUTOSTART_SET, "1");
  let on: boolean;
  try {
    on = await invoke<boolean>("set_autostart", { enabled });
  } catch (err) {
    console.error("[autostart]", err);
    on = !enabled;
  }
  ui.setAutostart(on);
  // Windows keeps a startup entry the user disabled there disabled.
  if (on !== enabled) ui.showToast(t.autostartFailed, "error");
}

// ---------------------------------------------------------------------------
// Session endpoints
// ---------------------------------------------------------------------------

/** Where the signed-in session may be used: the auth server that issued it
 *  and the Hiroba server it was signed in for. Its tokens go nowhere else — a
 *  server URL edited to point at someone else's server must not hand that
 *  server a JWT good on ours, nor an edited auth URL a refresh token. */
interface SessionEndpoints {
  auth: string;
  server: string;
}

const LS_SESSION_ENDPOINTS = "hiroba_session_endpoints";

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/** Record the configured servers as the ones the session just adopted is for. */
function bindSessionEndpoints(): void {
  const bound: SessionEndpoints = { auth: ui.getAuthUrl(), server: ui.getServerUrl() };
  localStorage.setItem(LS_SESSION_ENDPOINTS, JSON.stringify(bound));
}

/** Whether the session may be used with the configured auth server and with
 *  the Hiroba server at `serverUrl`. A session stored before endpoints were
 *  recorded was signed in with the built-in pair. */
function sessionUsableWith(serverUrl: string): boolean {
  const raw = localStorage.getItem(LS_SESSION_ENDPOINTS);
  const bound: SessionEndpoints = raw ? JSON.parse(raw) : BUILT_IN_ENDPOINTS;
  return (
    normalizeUrl(bound.auth) === normalizeUrl(ui.getAuthUrl()) &&
    normalizeUrl(bound.server) === normalizeUrl(serverUrl)
  );
}

/** Stop using the session in memory without forgetting the stored one. */
function stepSessionAside(): void {
  cancelRestoreRetry();
  if (!authSession) return;
  authSession = null;
  reflectAuthSession();
}

/** The server settings closed: a session bound elsewhere steps aside, and one
 *  bound to what is configured now comes back. */
function handleEndpointsChange(): void {
  if (!sessionUsableWith(ui.getServerUrl())) stepSessionAside();
  else if (!authSession) void restoreAuthSession();
}

function scheduleRestoreRetry(): void {
  if (restoreTimer) return;
  const delay =
    RESTORE_RETRY_DELAYS_MS[Math.min(restoreAttempt, RESTORE_RETRY_DELAYS_MS.length - 1)];
  restoreAttempt += 1;
  restoreTimer = setTimeout(() => {
    restoreTimer = null;
    void restoreAuthSession();
  }, delay);
}

function cancelRestoreRetry(): void {
  if (restoreTimer) clearTimeout(restoreTimer);
  restoreTimer = null;
  restoreAttempt = 0;
}

/** Whether members sign in here: always under Tauri; in the browser build
 *  only where its auth server offers it (`web` in GET /providers — a self-host
 *  without web sign-in stays guest-only), and never in a tab opened as a
 *  guest. */
let signInOffered = isTauri();

async function offerSignIn(): Promise<boolean> {
  if (signInOffered || urlInvite) return signInOffered;
  try {
    const resp = await fetch(`${ui.getAuthUrl()}/providers`);
    const data: { web?: string[] } = resp.ok ? await resp.json() : {};
    signInOffered = (data.web?.length ?? 0) > 0;
  } catch {
    return false; // offline: asked again on the way back online
  }
  if (signInOffered) ui.enableWebSignIn();
  return signInOffered;
}

// A web sign-in (browser build) comes back to this page with its outcome in
// the fragment: a session to collect, or a first sign-in naming its org.
const webSignIn = webSignInFromLocation();

void (async () => {
  if (!(await offerSignIn())) return;
  if (webSignIn?.kind === "handoff") await handleHandoff(webSignIn.code, false);
  else if (webSignIn?.kind === "setup") {
    await adoptLogin({ kind: "pending_org", provisionalToken: webSignIn.token });
  }
  await restoreAuthSession();
})();

// Coming back online is the one signal worth more than the backoff clock.
window.addEventListener("online", () => {
  if (authSession && isLive(authSession.claims)) return;
  cancelRestoreRetry();
  void offerSignIn().then(() => restoreAuthSession());
});

/** Provisional token held while the org-setup step is on screen (a first
 *  sign-in by someone who belongs to no org; `POST /orgs` upgrades it to a
 *  full session). */
let pendingProvisionalToken: string | null = null;

function reflectAuthSession(): void {
  if (authSession) {
    const c = authSession.claims;
    ui.setAuthSession({ name: c.name, org: c.org_name || c.org, role: c.role });
    ui.setAdminVisible(c.role === "admin");
    ui.prefillName(c.name);
  } else {
    ui.setAuthSession(null);
    ui.setAdminVisible(false);
  }
  ui.setGuestMode(guestInvite() !== "", offerOpenApp);
  // Learn about a billing lock before a join attempt bounces off it (the
  // lock screen carries the fix — the admin's subscribe CTA).
  void syncBillingLock();
  void syncOrgList();
  reflectSupport();
  if (authSession) void syncMailFeatures();
}

/** Auth URL the last `GET /providers` answered for; the answer is static per
 *  backend, so one probe per URL is enough. */
let mailFeaturesProbedFor: string | null = null;

/** Does the probed backend take support messages (`support` in GET /providers)? */
let supportOffered = false;

/** What can this backend mail? Invites when it offers e-mail login — both
 *  ride the same mailer — and support messages when it has an address for
 *  them. Unreachable → keep the invite default (the send itself reports a
 *  real failure) and leave support unoffered. */
async function syncMailFeatures(): Promise<void> {
  const authUrl = ui.getAuthUrl();
  if (!authUrl || mailFeaturesProbedFor === authUrl) return;
  try {
    const resp = await fetch(`${authUrl}/providers`);
    if (!resp.ok) return;
    const data: { providers?: string[]; support?: boolean } = await resp.json();
    mailFeaturesProbedFor = authUrl;
    ui.setEmailInvitesAvailable(data.providers?.includes("email") ?? false);
    supportOffered = data.support === true;
    reflectSupport();
  } catch {
    /* offline — leave the defaults */
  }
}

/** "Contact support" is for members: a guest has no account to be answered
 *  at, and `POST /support` would refuse them. */
function reflectSupport(): void {
  ui.setSupportAvailable(
    supportOffered && authSession !== null && authSession.claims.role !== "guest",
  );
}

// ---------------------------------------------------------------------------
// Org switching (multi-org accounts; the chip dropdown and the billing-lock
// escape hatch both land here)
// ---------------------------------------------------------------------------

/** Memberships behind the chip's org switcher (empty until GET /orgs answers). */
let orgList: OrgSummary[] = [];

/** Fetch the session's memberships and hand them to the UI. Any failure —
 *  offline, expired JWT, a pre-multi-org backend — just means no switcher,
 *  which is the plain single-org chip, never an error. */
async function syncOrgList(): Promise<void> {
  const session = authSession;
  if (!session) {
    orgList = [];
    ui.setOrgList([], "");
    return;
  }
  let orgs: OrgSummary[] = [];
  let email: string | null = null;
  try {
    ({ orgs, email } = await listOrgs(ui.getAuthUrl(), session.token));
  } catch {
    // No list, no address: the chip shows the name and the one org.
  }
  // The session may have moved (sign-out, switch) while the list was in
  // flight; whatever caused that runs its own sync against the new claims.
  if (authSession !== session) return;
  orgList = orgs;
  ui.setOrgList(orgs, session.claims.org);
  ui.setAccountEmail(email ?? "");
}

/** The in-flight org switch, if any. One at a time: the refresh token is
 *  single-use, so a second rotation alongside the first would 401. Joining
 *  waits on this too (see `effectiveToken`) — between the dropdown showing
 *  org B and the switch settling, the held token still says org A. Never
 *  rejects (failures are handled inside). */
let orgSwitchPending: Promise<void> | null = null;

/** Re-anchor the session in another org. On failure nothing moved — the old
 *  refresh token is only consumed by a successful switch — so keep the current
 *  session and say so. */
async function handleSwitchOrg(orgSlug: string, enter = false): Promise<void> {
  const session = authSession;
  if (orgSwitchPending || !session || orgSlug === session.claims.org) return;
  const run = (async () => {
    try {
      const switched = await switchOrg(ui.getAuthUrl(), session, orgSlug);
      // A sign-out (or any other session change) while the switch was in
      // flight owns the state now — adopting the answer would resurrect
      // exactly what the user just discarded.
      if (authSession !== session) return;
      cancelRestoreRetry();
      supersedeRestore();
      authSession = switched;
      reflectAuthSession();
      if ((await saveSession(switched)) === "failed") ui.showError(t.errSessionNotSaved);
    } catch {
      if (authSession !== session) return;
      ui.showToast(t.errOrgSwitch, "error");
      // Snap the dropdown back to the org we actually still hold.
      ui.setOrgList(orgList, session.claims.org);
    }
  })();
  orgSwitchPending = run;
  ui.setOrgSwitchBusy(true);
  try {
    await run;
  } finally {
    orgSwitchPending = null;
    ui.setOrgSwitchBusy(false);
  }
  // Switched from inside an office (the settings panel): that office belongs
  // to the org just left, so walk out of it and into the new one — as the
  // sign-in handoff does (`handleHandoff`).
  if (enter && authSession?.claims.org === orgSlug) {
    leaveSession();
    ui.submitJoin();
  }
}

async function handleLogin(provider: OAuthProvider, authUrl: string): Promise<void> {
  // The browser build signs in by leaving for the provider; the page comes
  // back with the outcome (`webSignIn` above).
  if (!isTauri()) return startWebLogin(authUrl, provider);
  ui.setLoginBusy(true);
  try {
    await adoptLogin(await oauthLogin(authUrl, provider));
  } catch (err) {
    ui.showError(err instanceof Error ? err.message : t.errSignIn);
  } finally {
    ui.setLoginBusy(false);
  }
}

/** Mail a one-time code and move the form to the code step. */
async function handleEmailStart(email: string, authUrl: string): Promise<void> {
  ui.setEmailBusy(true);
  try {
    const { devCode } = await emailStart(authUrl, email, locale);
    ui.showCodeStep(email);
    // A dev auth backend (HIROBA_AUTH_DEV=1) mails nothing and hands the code
    // back instead, so a local sign-in needs no mailbox.
    if (devCode) console.info(`[dev] login code for ${email}: ${devCode}`);
  } catch (err) {
    ui.showError(
      err instanceof CodeThrottledError ? t.errCodeThrottled(err.retryAfterSecs) : t.errSendCode,
    );
  } finally {
    ui.setEmailBusy(false);
  }
}

/** Trade the typed code for a session — from here it is the OAuth path. */
async function handleEmailVerify(code: string, authUrl: string): Promise<void> {
  const email = ui.getCodeEmail();
  if (!email) return;
  ui.setCodeBusy(true);
  try {
    await adoptLogin(await emailVerify(authUrl, email, code));
    ui.showEmailStep();
  } catch (err) {
    // The backend never says *why* a code failed (wrong, expired, or spent),
    // and neither do we. But a request that never landed is a different
    // problem, and calling it a wrong code would send the user hunting for a
    // new one they don't need.
    if (err instanceof CodeRejectedError) ui.showError(t.errCode);
    else ui.showError(t.errConnect);
  } finally {
    ui.setCodeBusy(false);
  }
}

/** Adopt whatever a login produced: a session to store, or the org-setup step
 *  a first-time user with no org has to pass through first. */
async function adoptLogin(result: OAuthResult): Promise<void> {
  if (result.kind === "pending_org") {
    // First sign-in, no org: the user names their org before a session
    // exists. The provisional token only authorizes POST /orgs.
    pendingProvisionalToken = result.provisionalToken;
    ui.showOrgSetup();
    void syncColleagueOrgs();
    return;
  }
  await adoptSession(result.session);
}

/** Make `session` the signed-in one: live state, chip, keychain. It
 *  supersedes any org-setup step still on screen, provisional token and all,
 *  and any restore still in flight — whose renewed tokens would otherwise be
 *  written to the keychain after ours and bring the previous org back on the
 *  next launch. */
async function adoptSession(session: AuthSession): Promise<void> {
  pendingProvisionalToken = null;
  cancelRestoreRetry();
  supersedeRestore();
  authSession = session;
  bindSessionEndpoints();
  ui.hideOrgSetup();
  reflectAuthSession();
  // Persisting is what makes the *next* launch free; failing at it must not
  // cost the user the sign-in they just completed. Tell them, keep the session.
  if ((await saveSession(session)) === "failed") ui.showError(t.errSessionNotSaved);
}

/** The invite page's "open in Hiroba" link: the invitee signed in and joined
 *  there, and the code buys the session that sign-in minted. It may also land
 *  on the org-setup step (they signed in here first, then took the invite on
 *  the web); the handoff closes that step. A refused code is not a lost
 *  membership: a plain sign-in finds the org, and the toast says so.
 *
 *  The joined page promises the app opens straight into the office, so the
 *  session alone is not the end of it: an office already open belongs to the
 *  previous org (its connection was authenticated with that org's token, and
 *  the chip would say one org while the floor shows another), so it is left
 *  first, and the join form is then submitted as if the user had pressed
 *  Enter — a name still missing just puts the cursor there. The code is only
 *  spent on success; a refused one leaves whatever office is open alone.
 *
 *  The browser build collects its own sign-ins the same way, where "you
 *  joined" would be news to a returning member — so `announce` is the app's
 *  alone (the joined page already said it to an invitee who chose the
 *  browser). */
async function handleHandoff(code: string, announce: boolean): Promise<void> {
  // The switch owns the session until it settles (see `orgSwitchPending`).
  if (orgSwitchPending) await orgSwitchPending;
  let session: AuthSession;
  try {
    session = await redeemHandoff(ui.getAuthUrl(), code);
  } catch (err) {
    ui.showToast(err instanceof HandoffRejectedError ? t.errHandoffExpired : t.errConnect, "error");
    return;
  }
  leaveSession();
  await adoptSession(session);
  if (announce) ui.showToast(t.joinedOrg(session.claims.org_name || session.claims.org));
  ui.submitJoin();
}

/** Sign out, and only say so once it has happened: the browser build's
 *  session lives on the auth server, so a sign-out that never reached it
 *  leaves a session the next load would walk straight back into. */
async function handleLogout(): Promise<void> {
  try {
    await clearSession(ui.getAuthUrl());
  } catch (err) {
    console.warn("hiroba: sign-out failed", err);
    ui.showToast(t.errSignOut, "error");
    return;
  }
  cancelRestoreRetry();
  authSession = null;
  localStorage.removeItem(LS_SESSION_ENDPOINTS);
  reflectAuthSession();
  // Signed out from inside the office (the settings panel): it was entered
  // on that session, so it ends with it.
  if (session) leaveSession();
}

/** "New organization" in the chip's menu. The step that names it lives on the
 *  join card, so an open office is left first. */
function handleNewOrg(): void {
  if (session) leaveSession();
  ui.showOrgSetup("another");
}

/** A profile edit made in the office. The server sends back what it kept as
 *  our own `presence`, which is what we then wear; a reconnect says `hello`
 *  with the new profile too. */
function handleProfileChange({ name, color, avatar }: Profile): void {
  if (lastJoin) lastJoin = { ...lastJoin, name, color, avatar };
  session?.net.send({ t: "set_profile", name, color, avatar: avatar || undefined });
}

// ---------------------------------------------------------------------------
// Org setup (first sign-in by someone who belongs to no org)
// ---------------------------------------------------------------------------

/** The token that may found an org right now: the provisional one of a
 *  pending sign-in, else the live session (a member founding another org).
 *  Null when neither exists and the org-setup step has no business being on
 *  screen. */
function orgSetupToken(): string | null {
  return pendingProvisionalToken ?? authSession?.token ?? null;
}

/** `POST /orgs`: trade `token` for a full session in the org it founds.
 *  Returns the session claims, with the org-setup step already gone. */
async function foundOrg(token: string, body: Record<string, string>): Promise<SessionClaims> {
  let session: AuthSession;
  try {
    session = await createOrg(ui.getAuthUrl(), token, body);
  } catch (err) {
    const expired = err instanceof OrgCreateRefusedError && err.status === 401;
    throw new Error(expired ? t.errSessionExpired : t.errOrgCreate);
  }
  await adoptSession(session);
  return session.claims;
}

/** Offer the pending sign-in the orgs its colleagues are already in, above
 *  the form that would found one more for the same company. A backend that
 *  can't say offers none. */
async function syncColleagueOrgs(): Promise<void> {
  const token = pendingProvisionalToken;
  if (!token) return;
  let orgs: ColleagueOrg[];
  try {
    orgs = await colleagueOrgs(ui.getAuthUrl(), token);
  } catch {
    orgs = [];
  }
  // The step may have been left, or passed, while the list was in flight.
  if (pendingProvisionalToken !== token) return;
  ui.setColleagueOrgs(orgs);
}

async function handleAskToJoin(orgSlug: string): Promise<void> {
  const token = pendingProvisionalToken;
  if (!token) return;
  try {
    await askToJoin(ui.getAuthUrl(), token, orgSlug, locale);
  } catch {
    ui.showError(t.errAskToJoin);
  }
  // Either way the list is the truth: asked, or its button back.
  await syncColleagueOrgs();
}

async function handleCreateOrg(name: string): Promise<void> {
  const token = orgSetupToken();
  if (!token) {
    ui.hideOrgSetup();
    return;
  }
  ui.setOrgSetupBusy(true);
  try {
    // Billing currency follows the UI locale, mirroring the pricing the user
    // was shown (¥300 on the ja site, $2 elsewhere). Stripe pins it for the
    // org's lifetime. The locale itself picks the language of the welcome
    // mail; self-host auth backends just ignore both fields.
    const claims = await foundOrg(token, {
      name,
      currency: locale === "ja" ? "jpy" : "usd",
      locale,
    });
    // The org exists and its founder is alone in it. Bringing people in is
    // the next step, not something to discover later behind a gear icon.
    ui.showInviteSetup(claims.org_name || claims.org);
  } catch (err) {
    ui.showError(err instanceof Error ? err.message : t.errOrgCreate);
  } finally {
    ui.setOrgSetupBusy(false);
  }
}

// ---------------------------------------------------------------------------
// Invite by e-mail (invite step + admin panel) and the copy-link shortcut
// ---------------------------------------------------------------------------

/** Ask the backend to mint and mail one invite per address. The outcome goes
 *  back to wherever the request came from; a 404 means this deployment has
 *  no mailer, in which case the link path is the answer. */
async function handleSendInviteEmails(
  emails: string[],
  role: "member" | "admin",
  source: InviteSource,
): Promise<void> {
  if (!authSession) return;
  const report = (msg: string, kind: "info" | "error") => {
    if (source === "setup") {
      if (kind === "error") ui.showError(msg);
    } else if (kind === "error") {
      ui.showInvitePanelError(msg);
    } else {
      ui.showToast(msg);
    }
  };
  ui.setInviteSendBusy(true);
  try {
    const resp = await fetch(`${ui.getAuthUrl()}/invites/email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authSession.token}`,
      },
      body: JSON.stringify({ emails, role, locale }),
    });
    if (resp.status === 404) {
      ui.setEmailInvitesAvailable(false);
      report(t.errEmailInvitesUnavailable, "error");
      return;
    }
    if (!resp.ok) throw new Error(resp.status === 429 ? t.errInvitesTooMany : t.errSendInvites);
    const data: { sent: { email: string }[]; failed: string[] } = await resp.json();
    const sent = data.sent.map((s) => s.email);
    if (source === "setup") {
      ui.showInviteSetupOutcome(sent, data.failed);
    } else {
      ui.showInvitePanelSendOutcome(sent, data.failed);
      if (sent.length > 0) report(t.invitesSentTo(sent.join(", ")), "info");
      if (data.failed.length > 0) report(t.invitesFailedFor(data.failed.join(", ")), "error");
      await refreshInviteList();
    }
  } catch (err) {
    report(err instanceof Error ? err.message : t.errSendInvites, "error");
  } finally {
    ui.setInviteSendBusy(false);
  }
}

/** POST /invites: mint a single-use invite with `role`; resolves to its token. */
async function issueInvite(role: "member" | "admin"): Promise<string> {
  if (!authSession) throw new Error(t.errIssueInvite);
  const resp = await fetch(`${ui.getAuthUrl()}/invites`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${authSession.token}`,
    },
    body: JSON.stringify({ role }),
  });
  if (!resp.ok) throw new Error(t.errIssueInvite);
  const data: { invite: string } = await resp.json();
  return data.invite;
}

/** Mint a member invite and put its landing-page link on the clipboard. */
async function handleCopyInviteLink(): Promise<void> {
  if (!authSession) return;
  try {
    const token = await issueInvite("member");
    await navigator.clipboard.writeText(inviteLinkUrl(ui.getAuthUrl(), token));
    ui.showToast(t.inviteLinkCopied);
  } catch {
    ui.showError(t.errIssueInvite);
  }
}

/** POST /orgs/heard-from: the founder's answer to the invite step's question.
 *  The thank-you is already showing; a backend that doesn't take the answer
 *  takes the question away instead. */
async function handleHeardFrom(source: string): Promise<void> {
  if (!authSession) return;
  const resp = await fetch(`${ui.getAuthUrl()}/orgs/heard-from`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${authSession.token}`,
    },
    body: JSON.stringify({ source }),
  }).catch(() => null);
  if (!resp?.ok) {
    console.warn("heard-from answer not stored", resp?.status);
    ui.setHeardFrom("gone");
  }
}

function handleCancelOrgSetup(): void {
  pendingProvisionalToken = null;
  ui.hideOrgSetup();
}

// ---------------------------------------------------------------------------
// Invite management (admin)
// ---------------------------------------------------------------------------

async function handleOpenInvitePanel(): Promise<void> {
  ui.showInvitePanel();
  await refreshInviteList();
}

async function refreshInviteList(): Promise<void> {
  if (!authSession) return;
  try {
    const resp = await fetch(`${ui.getAuthUrl()}/invites`, {
      headers: { Authorization: `Bearer ${authSession.token}` },
    });
    if (!resp.ok) throw new Error(t.errLoadInvites);
    const data: {
      invites: {
        token: string;
        role: string;
        expires_at: number;
        creator: string;
        email?: string | null;
      }[];
    } = await resp.json();
    const entries: InviteEntry[] = data.invites.map((i) => ({
      token: i.token,
      role: i.role,
      expiresAt: i.expires_at,
      creator: i.creator,
      email: i.email ?? null,
    }));
    ui.renderInviteList(entries);
  } catch {
    ui.showInvitePanelError(t.errLoadInvites);
  }
}

async function handleIssueInvite(role: "member" | "admin"): Promise<void> {
  if (!authSession) return;
  ui.setInviteIssueBusy(true);
  try {
    const token = await issueInvite(role);
    // The link goes straight to the clipboard. The browser may refuse that
    // once the click's user activation has lapsed behind the request; the
    // panel then still shows the link with its own copy button.
    let copied = true;
    try {
      await navigator.clipboard.writeText(inviteLinkUrl(ui.getAuthUrl(), token));
    } catch {
      copied = false;
    }
    ui.showInviteResult(token, copied);
    await refreshInviteList();
  } catch {
    ui.showInvitePanelError(t.errIssueInvite);
  } finally {
    ui.setInviteIssueBusy(false);
  }
}

async function handleRevokeInvite(token: string): Promise<void> {
  if (!authSession) return;
  try {
    await fetch(`${ui.getAuthUrl()}/invites/${encodeURIComponent(token)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${authSession.token}` },
    });
  } catch {
    /* the refresh below shows the authoritative state either way */
  }
  await refreshInviteList();
}

// ---------------------------------------------------------------------------
// Member management (admin)
// ---------------------------------------------------------------------------

async function handleOpenMembersPanel(): Promise<void> {
  ui.showMembersPanel();
  await refreshMemberList();
}

async function refreshMemberList(): Promise<void> {
  if (!authSession) return;
  try {
    const resp = await fetch(`${ui.getAuthUrl()}/members`, {
      headers: { Authorization: `Bearer ${authSession.token}` },
    });
    if (!resp.ok) throw new Error(t.errLoadMembers);
    const data: {
      members: { subject: string; name: string | null; email: string | null; role: string }[];
    } = await resp.json();
    const self = authSession.claims.sub;
    const entries: MemberEntry[] = data.members.map((m) => ({
      subject: m.subject,
      name: m.name || m.email || m.subject,
      role: m.role,
      isSelf: m.subject === self,
    }));
    ui.renderMemberList(entries);
  } catch {
    ui.showMembersPanelError(t.errLoadMembers);
  }
}

/** Remove a member (the button itself is two-step, so this fires confirmed).
 *  The freed seat syncs to Stripe on the auth side; the member's session dies
 *  when their JWT expires. */
async function handleRemoveMember(subject: string): Promise<void> {
  if (!authSession) return;
  try {
    const resp = await fetch(`${ui.getAuthUrl()}/members/${encodeURIComponent(subject)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${authSession.token}` },
    });
    if (!resp.ok && resp.status !== 404) throw new Error(t.errRemoveMember);
  } catch {
    ui.showMembersPanelError(t.errRemoveMember);
  }
  await refreshMemberList(); // authoritative state either way
}

/** Make a member an admin, or an admin a member. Their own session shows the
 *  change once it is refreshed. */
async function handleSetMemberRole(subject: string, role: "member" | "admin"): Promise<void> {
  if (!authSession) return;
  try {
    const resp = await fetch(`${ui.getAuthUrl()}/members/${encodeURIComponent(subject)}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${authSession.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ role }),
    });
    if (!resp.ok) throw new Error(t.errSetMemberRole);
  } catch {
    ui.showMembersPanelError(t.errSetMemberRole);
  }
  await refreshMemberList(); // authoritative state either way
}

// ---------------------------------------------------------------------------
// Contact support (member)
// ---------------------------------------------------------------------------

/** Mail the member's message to the Hiroba team, naming the build it came from. */
async function handleSendSupport(message: string): Promise<void> {
  if (!authSession) return;
  try {
    const appVersion = isTauri() ? await getVersion() : "web";
    const refused = await sendSupport(ui.getAuthUrl(), authSession.token, message, appVersion);
    if (!refused) ui.showSupportSent();
    else if (refused.status === 429) ui.showSupportError(t.errSupportThrottled(refused.retryAfter));
    else ui.showSupportError(refused.status === 401 ? t.errSessionExpired : t.errSupportSend);
  } catch {
    ui.showSupportError(t.errSupportSend);
  }
}

/** Show the org as the server describes it: its name, and its decorations —
 *  none for a set this client is too old to know. */
function applyOrg(org: Org): void {
  ui.setOrgName(org.name);
  document.title = `Hiroba — ${org.name}`;
  const decor = isDecor(org.decor) ? org.decor : null;
  ui.setDecor(org.decor === undefined ? undefined : decor);
  renderer.setDecor(decor);
}

// ---------------------------------------------------------------------------
// Rename the organization (admin)
// ---------------------------------------------------------------------------

/** The auth backend holds the name the switcher, invites and future sessions
 *  use; the office is renamed over the socket, which tells everyone in it. */
async function handleRenameOrg(name: string): Promise<void> {
  if (!authSession || !session) return;
  try {
    await renameOrg(ui.getAuthUrl(), authSession.token, name);
  } catch {
    ui.showRenameOrgError(t.errRenameOrg);
    return;
  }
  session.net.send({ t: "rename_org", name });
  ui.hideRenameOrg();
  await syncOrgList();
}

// ---------------------------------------------------------------------------
// Billing (admin) — hands off to Stripe's hosted Customer Portal (INFRA §6)
// ---------------------------------------------------------------------------

/** Ask the auth backend for a Customer Portal session and open it in the system
 *  browser. The portal (add card / change plan / cancel) is Stripe-hosted; we
 *  build no billing UI of our own. A 404 means this deployment has billing off
 *  (self-host) — say so plainly rather than failing cryptically. */
async function handleOpenBilling(): Promise<void> {
  if (!authSession) return;
  ui.showToast(t.openingBilling);
  try {
    const resp = await fetch(`${ui.getAuthUrl()}/billing/portal`, {
      method: "POST",
      headers: { Authorization: `Bearer ${authSession.token}` },
    });
    if (resp.status === 404) {
      ui.showToast(t.billingNotEnabled, "error");
      return;
    }
    if (!resp.ok) throw new Error("portal session failed");
    const data: { url: string } = await resp.json();
    await openExternal(data.url);
  } catch {
    ui.showToast(t.errBillingPortal, "error");
  }
}

// ---------------------------------------------------------------------------
// Billing lock (hosted: trial expired / subscription lapsed → server refuses
// entry with `org_suspended`, so the CTA to fix it must live on the join card)
// ---------------------------------------------------------------------------

/** Stripe subscription status while the org is locked, else null. */
let billingLockStatus: string | null = null;
/** Which org `billingLockStatus` was computed for. */
let billingLockOrg: string | null = null;
let billingLockTimer: number | null = null;
/** While the notice is up, re-ask this often — the unlock happens out of band
 *  (card added on Stripe's page → webhook resumes the subscription). */
const BILLING_LOCK_POLL_MS = 10_000;

/** Ask the auth backend whether our org is locked and reflect the answer.
 *  Unreachable or malformed answers leave the current state alone (fail-open,
 *  mirroring the signaling server's own gate). */
async function syncBillingLock(): Promise<void> {
  const org = authSession?.claims.org;
  const authUrl = ui.getAuthUrl();
  if (!org || !authUrl) {
    ui.setTrialStatus(null);
    return applyBillingLock(null);
  }
  // A lock belongs to the org it was computed for. After an org switch the
  // fail-open branches below would otherwise keep the previous org's lock
  // covering the join controls when the new org's status can't be fetched.
  if (billingLockStatus !== null && billingLockOrg !== org) applyBillingLock(null);
  try {
    const resp = await fetch(`${authUrl}/billing/status/${encodeURIComponent(org)}`);
    if (resp.ok) {
      const data: { status?: string; locked?: boolean; period_end?: number | null } =
        await resp.json();
      // The session may have changed (sign-out, org switch) while in flight;
      // whatever triggered that change owns the state now.
      if (authSession?.claims.org !== org) return;
      billingLockOrg = org;
      applyBillingLock(data.locked ? (data.status ?? "paused") : null);
      // While trialing, `period_end` is the trial's end (INFRA §6).
      ui.setTrialStatus(
        data.status === "trialing" && typeof data.period_end === "number"
          ? { daysLeft: Math.max(0, Math.ceil((data.period_end * 1000 - Date.now()) / 86_400_000)) }
          : null,
      );
      return;
    }
  } catch {
    /* offline — keep whatever we showed last */
  }
  // Non-200 or unreachable: keep the shown state, but keep the poll alive —
  // the unlock happens out of band, so one auth hiccup must not end it.
  scheduleBillingRecheck();
}

function applyBillingLock(status: string | null): void {
  billingLockStatus = status;
  if (billingLockTimer !== null) {
    window.clearTimeout(billingLockTimer);
    billingLockTimer = null;
  }
  if (status === null) {
    ui.setBillingLock(null);
    return;
  }
  ui.setBillingLock({
    trial: status === "paused", // paused = card-less trial ran out (INFRA §6)
    admin: authSession?.claims.role === "admin",
  });
  scheduleBillingRecheck();
}

/** (Re)arm the next status check, only while the lock notice is up. */
function scheduleBillingRecheck(): void {
  if (billingLockStatus === null) return;
  if (billingLockTimer !== null) window.clearTimeout(billingLockTimer);
  billingLockTimer = window.setTimeout(() => void syncBillingLock(), BILLING_LOCK_POLL_MS);
}

// Coming back to the window is when the answer most likely changed: from
// Stripe's page after adding a card, or simply on a later day, when the trial
// countdown shown since launch has aged.
window.addEventListener("focus", () => void syncBillingLock());

// A chat left open behind other windows is read on coming back to it.
window.addEventListener("focus", () => {
  chatAlerted = false;
  syncChatRead();
});

/** The token a new connection should present: a manual (Advanced) token wins,
 *  then a live OAuth session; otherwise guest. Expired sessions are dropped
 *  on the spot so we don't knock on the server with a dead JWT. */
async function effectiveToken(manual: string, serverUrl: string, signal?: AbortSignal): Promise<string> {
  if (manual) return manual;
  const webInvite = guestInvite();
  if (webInvite) {
    // Minted afresh for every connect and ICE renewal, never reused: the
    // invite is the credential, and a revoked one must stop the next entry
    // even from a tab that already got in once.
    let session: AuthSession;
    let joinable: boolean;
    try {
      ({ session, joinable } = await guestLogin(
        ui.getAuthUrl(),
        webInvite,
        lastJoin?.name ?? "",
        loadGuestId(),
        signal,
      ));
    } catch (err) {
      if (signal?.aborted) throw new Error("cancelled");
      throw new Error(err instanceof InviteRejectedError ? "guest_invite" : "connect");
    }
    // A response that outlived its attempt must not overwrite the session a
    // newer attempt owns.
    if (signal?.aborted) throw new Error("cancelled");
    authSession = session;
    reflectAuthSession();
    // A guest who wants the app is about to leave the one place that knows
    // which org they are in. Where that org takes members, send them to the
    // invite's own page — sign in there first, install second — so the app
    // opens in this org instead of offering to found another.
    ui.setGetAppLink(joinable ? inviteLinkUrl(ui.getAuthUrl(), webInvite) : null);
    return session.token;
  }
  // The session's tokens go only to the servers it was signed in for.
  if (!sessionUsableWith(serverUrl)) return "";
  // An org switch in flight owns the session: connecting with the pre-switch
  // token would put the user in the org the chip no longer shows.
  if (orgSwitchPending) await orgSwitchPending;
  if (!authSession || !isLive(authSession.claims)) {
    const { session, problem } = await loadSession(ui.getAuthUrl());
    // A session adopted while that was in flight (a handoff, a sign-in)
    // outranks its answer, exactly as in `restoreAuthSession`.
    if (authSession && isLive(authSession.claims)) return authSession.token;
    authSession = session;
    reflectAuthSession();
    // Three different dead ends, three different things to do about them: sign
    // in again, unlock the keychain, or wait for the network.
    if (!session) ui.showError(problem === "keychain" ? t.errKeychain : t.errSessionExpired);
    else if (!isLive(session.claims)) ui.showError(t.errAuthOffline);
  }
  return authSession && isLive(authSession.claims) ? authSession.token : "";
}

// ---------------------------------------------------------------------------
// Connection orchestration
// ---------------------------------------------------------------------------

function openConnection(values: JoinFormValues, signal: AbortSignal): Promise<{ net: HirobaNet; msg: WelcomeMsg }> {
  return new Promise((resolve, reject) => {
    const net = new HirobaNet();
    let settled = false;
    let welcomeTimer = 0;
    const finish = (fn: () => void, close = false) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(welcomeTimer);
      signal.removeEventListener("abort", abort);
      if (close) net.close();
      fn();
    };
    const abort = () => finish(() => reject(new Error("cancelled")), true);
    const fail = () => finish(
      () => reject(new Error(signal.aborted ? "cancelled" : "connection failed")),
      true,
    );
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) return abort();
    net.onError(fail);
    net.onClose(fail);
    // A pre-welcome `error` frame (auth_failed, org_suspended, …) beats the
    // close that follows it, so the user sees the real reason instead of a
    // generic "could not connect".
    net.on(
      "error",
      (e) => {
        finish(() => reject(new Error(e.detail.code)), true);
      },
      { once: true },
    );
    net
      .connect(values.serverUrl, signal)
      .then(() => {
        if (signal.aborted) return abort();
        // The socket can open and then blackhole before `welcome` arrives (a
        // Wi-Fi roam or sleep right after the handshake). TCP won't surface
        // that for minutes, so the hello→welcome span needs its own clock —
        // net.connect's timeout only covers the open.
        welcomeTimer = window.setTimeout(
          () => finish(() => reject(new Error("connection_timeout")), true),
          12_000,
        );
        net.on(
          "welcome",
          (e) => finish(() => resolve({ net, msg: e.detail })),
          { once: true },
        );
        net.send({
          t: "hello",
          token: values.token || undefined,
          name: values.name,
          color: values.color,
          avatar: values.avatar || undefined,
          layouts: NAMED_LAYOUTS,
        });
      })
      .catch(fail);
  });
}

async function connectSession(
  values: JoinFormValues,
  signal: AbortSignal,
): Promise<{ net: HirobaNet; msg: WelcomeMsg; ice: IceResolution; token: string }> {
  // The credential is resolved per attempt, not once per join: a reconnect
  // hours in must not carry a JWT that has since expired.
  values = { ...values, token: await effectiveToken(values.token, values.serverUrl, signal) };
  // Resolve ICE before opening the WebSocket so a slow /ice response cannot
  // leave post-welcome events arriving before session handlers are installed.
  const ice = await resolveIceServers(values.serverUrl, values.token, signal);
  const { net, msg } = await openConnection(values, signal);
  return { net, msg, ice, token: values.token };
}

async function handleJoin(values: JoinFormValues): Promise<void> {
  // Kept as typed (manual token or none): every connect and ICE refresh
  // resolves the live credential from it via `effectiveToken`.
  lastJoin = values;
  // Entering as a guest is this browser's pick from here on (see `setPrefersApp`).
  if (guestInvite() !== "") setPrefersApp(false);
  userLeaving = false;
  reconnectAttempts = 0;
  reconnectState = "idle";
  droppedInCall = false;
  const controller = new AbortController();
  connectAbort?.abort();
  connectAbort = controller;
  try {
    const { net, msg, ice, token } = await connectSession(values, controller.signal);
    if (controller.signal.aborted || connectAbort !== controller) {
      net.close();
      return;
    }
    startSession(net, msg, ice, token);
    void enableAutostartOnce().catch((err) => console.error("[autostart]", err));
    if (!localStorage.getItem(LS_MOVE_HINT_SEEN)) {
      moveHintActive = true;
      ui.showMoveHint();
    }
  } catch (err) {
    const code = err instanceof Error ? err.message : "";
    if (code === "cancelled" || (err instanceof DOMException && err.name === "AbortError")) return;
    ui.showJoin(connectionErrorCopy(code));
    reflectSuspension(code);
  } finally {
    if (connectAbort === controller) connectAbort = null;
  }
}

/** An `org_suspended` refusal means the lock screen (with the admin's fix-it
 *  CTA) belongs on the join card — show it at once with our best guess at the
 *  status, then let the status endpoint refine trial-ended vs. payment-lapsed.
 *  Also covers the status check and the server's gate disagreeing (its cache
 *  lags up to a minute). */
function reflectSuspension(code: string): void {
  if (code !== "org_suspended") return;
  billingLockOrg = authSession?.claims.org ?? null;
  applyBillingLock(billingLockStatus ?? "paused");
  void syncBillingLock();
}

function handleCancelConnect(): void {
  connectAbort?.abort();
  connectAbort = null;
  ui.showJoin();
}

function connectionErrorCopy(code: string): string {
  switch (code) {
    case "auth_failed": return t.errAuthFailed;
    case "org_suspended": return t.errOrgSuspended;
    case "space_full": return t.errSpaceFull;
    case "space_limit": return t.errSpaceLimit;
    case "unknown_space": return t.errUnknownSpace;
    case "forbidden": return t.errForbidden;
    case "guest_invite": return t.errGuestInvite;
    default: return t.errConnect;
  }
}

function isPermanentConnectionError(code: string): boolean {
  return ["auth_failed", "org_suspended", "space_full", "space_limit", "unknown_space", "forbidden", "guest_invite"].includes(code);
}

function startSession(net: HirobaNet, msg: WelcomeMsg, ice: IceResolution, token: string): void {
  net.onClose(onSessionDropped);
  net.onError(onSessionDropped);

  initSession(net, msg, ice.iceServers);
  scheduleIceRefresh(ice.ttlSeconds);
  scheduleReauth(token);
  bindServerMessages(net);
  startHeartbeat(msg.heartbeat === true);
  reconnectAttempts = 0;
  reconnectState = "idle";
  canvas.classList.add("walkable"); // pointer cursor: the floor is clickable
  ui.showSpace();
  // After the space is on screen, so the toast isn't buried under the overlay.
  if (droppedInCall) {
    droppedInCall = false;
    ui.showToast(t.callDropped);
  }
  resetIdleTimer();
  wake();
}

function scheduleIceRefresh(
  ttlSeconds: number | null,
  delayMs = ttlSeconds === null ? 0 : (ttlSeconds * 1000) / 2,
): void {
  window.clearTimeout(iceRefreshTimer);
  if (ttlSeconds === null) return;
  const s = session;
  iceRefreshTimer = window.setTimeout(async () => {
    if (!s || session !== s || !lastJoin) return;
    // The JWT is good for 12h and `/ice` refuses an expired one, so a session
    // that outlives it has to renew the token before every re-resolve —
    // otherwise each retry from here on would 401 and the day ends on STUN.
    const token = await renewToken(s);
    if (session !== s || !lastJoin) return;
    if (token === null) {
      // A blip at the auth server must not end the renewals for the day.
      scheduleIceRefresh(ttlSeconds, ICE_REFRESH_RETRY_MS);
      return;
    }
    const ice = await resolveIceServers(lastJoin.serverUrl, token);
    if (session !== s) return;
    if (ice.ttlSeconds === null) {
      scheduleIceRefresh(ttlSeconds, ICE_REFRESH_RETRY_MS);
      return;
    }
    s.audio.setIceServers(ice.iceServers);
    scheduleIceRefresh(ice.ttlSeconds);
  }, delayMs);
}

/**
 * Keep the connection's credential ahead of the server's deadline for it: once
 * `token` is due for renewal (`effectiveToken` renews one with under a minute
 * left), send a fresh one as `reauth`, so the floor, its links and any call
 * carry on instead of dropping into a reconnect.
 */
function scheduleReauth(token: string, delayMs?: number): void {
  window.clearTimeout(reauthTimer);
  const claims = decodeClaims(token);
  if (!claims) return; // no token (guest-mode server): nothing expires
  const s = session;
  const deadline = claims.exp * 1000 + REAUTH_LEEWAY_MS;
  const due = delayMs ?? Math.max(0, deadline - 2 * REAUTH_LEEWAY_MS - Date.now() + 1_000);
  reauthTimer = window.setTimeout(async () => {
    if (!s || session !== s) return;
    const next = await renewToken(s);
    if (session !== s) return;
    if (next && next !== token) {
      s.net.send({ t: "reauth", token: next });
      scheduleReauth(next);
      return;
    }
    // Nothing fresher yet: the auth server is unreachable, or the token was
    // typed in and cannot be renewed. Retry while the server still holds the
    // connection open.
    if (Date.now() + REAUTH_RETRY_MS < deadline) scheduleReauth(token, REAUTH_RETRY_MS);
  }, due);
}

/** A fresh credential for the live session `s`, or null when none can be had
 *  right now. A credential that is gone for good (a revoked guest invite)
 *  closes the floor: the next connect, relay or reauth would fail anyway. */
async function renewToken(s: Session): Promise<string | null> {
  if (!lastJoin) return null;
  try {
    return await effectiveToken(lastJoin.token, lastJoin.serverUrl);
  } catch (err) {
    const code = err instanceof Error ? err.message : "";
    if (session === s && isPermanentConnectionError(code)) {
      leaveSession();
      ui.showJoin(connectionErrorCopy(code));
    }
    return null;
  }
}

function onSessionDropped(): void {
  if (userLeaving || !session) return;
  if (session.pages.size > 0) droppedInCall = true;
  resumeAt = { spaceId: session.spaceId, ...session.input.position };
  teardownSession();
  offlineDeadline = Date.now() + OFFLINE_WINDOW_MS;
  scheduleReconnect();
}

/** Ping the server on a fixed cadence and treat sustained pong silence as a
 *  dropped connection (rationale at {@link HEARTBEAT_MS}). Cleared by
 *  {@link teardownSession}; safe across sleep — timers don't run while
 *  suspended, so a resume gets the full missed-pong allowance (~30–45s)
 *  before the connection is written off. */
function startHeartbeat(capable: boolean): void {
  heartbeatMissed = 0;
  heartbeatCapable = capable;
  heartbeatTimer = window.setInterval(() => {
    if (!session) return;
    if (heartbeatCapable && heartbeatMissed >= HEARTBEAT_MISSED_LIMIT) {
      onSessionDropped();
      return;
    }
    heartbeatMissed++;
    session.net.send({ t: "ping" });
  }, HEARTBEAT_MS);
}

function scheduleReconnect(): void {
  if (!lastJoin) return giveUpReconnect();
  // A failure logged while the OS reports no network says nothing about the
  // server, so it doesn't cost a normal attempt — spending the budget on
  // connects that can't succeed is what turns a sleep resume or a Wi-Fi roam
  // into a trip back to the join screen. We keep trying anyway, slowly:
  // `onLine` only decides which budget the failure comes out of, never whether
  // we bother (it can be wrong about a LAN self-host). Offline retries run on
  // a wall-clock window instead of a count, because `onLine` can also be
  // wrong the other way (see OFFLINE_WINDOW_MS).
  const offline = !navigator.onLine;
  if (offline) {
    reconnectAttempts = 0;
    if (Date.now() > offlineDeadline) return giveUpReconnect();
  } else if (reconnectAttempts >= MAX_RECONNECT) {
    return giveUpReconnect();
  }
  const attempt = offline ? 0 : ++reconnectAttempts;
  const delay = offline ? OFFLINE_RETRY_MS : Math.min(8000, 400 * 2 ** (attempt - 1));
  reconnectState = "waiting";
  ui.showReconnecting(attempt, MAX_RECONNECT, offline);
  const scheduledAt = Date.now();
  reconnectTimer = window.setTimeout(async () => {
    if (userLeaving || !lastJoin) return;
    // Fired far past the delay ⇒ the machine was suspended, not waiting. The
    // clock kept running while nothing could possibly have connected, so the
    // resume gets a full offline window rather than an already-spent one.
    if (Date.now() - scheduledAt > delay + SUSPEND_GAP_MS) {
      offlineDeadline = Date.now() + OFFLINE_WINDOW_MS;
    }
    reconnectState = "connecting";
    const controller = new AbortController();
    connectAbort = controller;
    try {
      const { net, msg, ice, token } = await connectSession(lastJoin, controller.signal);
      if (userLeaving || controller.signal.aborted || connectAbort !== controller) {
        net.close();
        return;
      }
      startSession(net, resumeWelcome(net, msg), ice, token);
    } catch (err) {
      const code = err instanceof Error ? err.message : "";
      if (userLeaving || code === "cancelled" || (err instanceof DOMException && err.name === "AbortError")) return;
      if (isPermanentConnectionError(code)) {
        giveUpReconnect(connectionErrorCopy(code));
        reflectSuspension(code);
        return;
      }
      scheduleReconnect();
    } finally {
      if (connectAbort === controller) connectAbort = null;
    }
  }, delay);
}

/** A reconnect's `welcome`, put back where the drop left us (`resumeAt`). A
 *  spot in the lobby is restored at once; for a team space we enter it again
 *  and its `space_snapshot` restores the spot. A space that is gone leaves us
 *  in the lobby, and one that is full answers with its own error. */
function resumeWelcome(net: HirobaNet, msg: WelcomeMsg): WelcomeMsg {
  const you = resumedSpot(net, msg.spaceId, msg.you);
  const target = resumeAt;
  if (target && msg.spaces.some((s) => s.id === target.spaceId)) {
    net.send({ t: "enter_space", spaceId: target.spaceId });
  } else {
    resumeAt = null;
  }
  return { ...msg, you };
}

/** `you` (a spawn point the server picked in `spaceId`) moved to `resumeAt`
 *  if that lies in the same space. Consumes `resumeAt` and tells the server. */
function resumedSpot<T extends { x: number; y: number }>(net: HirobaNet, spaceId: string, you: T): T {
  if (resumeAt?.spaceId !== spaceId) return you;
  const { x, y } = resumeAt;
  resumeAt = null;
  net.send({ t: "move", x, y });
  return { ...you, x, y };
}

/** Stop trying and put the user back on the join card. The call is gone for
 *  good at this point, and `errRejoin` already explains why. */
function giveUpReconnect(message: string = t.errRejoin): void {
  reconnectState = "idle";
  droppedInCall = false;
  ui.showJoin(message);
}

// A network that just came back outranks the backoff clock: the attempt budget
// exists to stop hammering a dead server, not to give up on a Wi-Fi roam or a
// sleep resume (whose queued timers fire while the interface is still down).
// An in-flight attempt is left alone — every phase of it (ICE, open, welcome)
// carries its own 12s timeout, and cutting it short could kill a connect that
// was about to land.
window.addEventListener("online", () => {
  if (reconnectState !== "waiting" || session || userLeaving || !lastJoin) return;
  window.clearTimeout(reconnectTimer);
  // A fresh normal budget: the earlier failures weren't the server's. The
  // offline window is left alone — extending it here would let an interface
  // that flaps on and off keep the reconnect alive forever.
  reconnectAttempts = 0;
  scheduleReconnect();
});

function handleCancelReconnect(): void {
  window.clearTimeout(reconnectTimer);
  connectAbort?.abort();
  connectAbort = null;
  reconnectAttempts = 0;
  reconnectState = "idle";
  droppedInCall = false;
  userLeaving = true;
  ui.showJoin();
}

// ---------------------------------------------------------------------------
// Session initialization (from `welcome`)
// ---------------------------------------------------------------------------

function initSession(net: HirobaNet, msg: WelcomeMsg, iceServers: RTCIceServer[]): void {
  const input = new InputHandler();
  const audio = new AudioEngine();
  // On a Mac the picker's stream has no audio (WebKit); the shell captures
  // the Mac's sound and the engine sends it with the screen (sysaudio.ts).
  // A capture that fails leaves the share on, without sound, and says so.
  if (isTauri() && /Macintosh/.test(navigator.userAgent)) {
    const failed = (err: unknown) => {
      console.error("[sysaudio] system audio failed:", err);
      ui.showToast(t.errScreenAudio, "error");
    };
    audio.setSystemAudioSource(() =>
      captureSystemAudio(failed).catch((err) => {
        failed(err);
        return null;
      }),
    );
  }
  // Restore the user's last-picked devices (no-op side effects: the mic isn't
  // acquired yet, so this just seeds the preference for the first unmute).
  void audio.setMicDevice(localStorage.getItem(LS_MIC_DEVICE));
  void audio.setSpeakerDevice(localStorage.getItem(LS_SPEAKER_DEVICE));
  // Likewise the camera background, ready for the first camera start.
  void ui
    .savedCameraBackground()
    .then((background) => audio.setCameraBackground(background))
    .catch(() => ui.showToast(t.errBackground, "error"));

  // The server echoes the *validated* avatar in `you`; trusting it (not the
  // form value) keeps what we render for ourselves consistent with what
  // everyone else sees.
  const self = {
    id: msg.id,
    name: msg.you.name,
    color: msg.you.color,
    avatar: msg.you.avatar,
  };

  const roster = new Map<string, RosterMember>();
  for (const m of msg.roster) roster.set(m.id, m);

  // Missed calls outlive a reconnect, but ids do not outlive a server restart
  // or an org switch: keep only those whose caller is still who they were.
  if (missedOrg !== msg.org.id) missedCalls.clear();
  missedOrg = msg.org.id;
  for (const [id, m] of missedCalls) {
    if (roster.get(id)?.name !== m.name) missedCalls.delete(id);
  }

  const peerPositions = new Map<string, { x: number; y: number }>();
  renderer.init(msg.space, msg.you);
  for (const peer of msg.peers) {
    renderer.upsertPeer(peer);
    peerPositions.set(peer.id, { x: peer.x, y: peer.y });
  }

  audio.init(
    msg.space,
    (to, data) => net.send({ t: "signal", to, data }),
    wake,
    iceServers, // STUN / TURN resolved from override → server /ice → STUN (NFR-07)
    handleRemoteVideo,
    handleLocalVideo,
  );

  input.init(
    msg.space,
    msg.you.x,
    msg.you.y,
    (x, y) => {
      renderer.setSelfPosition(x, y);
      updateBoardProximity(x, y);
    },
    (x, y) => net.send({ t: "move", x, y }),
    onInputActivity,
  );

  // Until the server says it takes attachments (`attachments`), it takes none.
  ui.setChatFiles(filesUrl(), null);

  session = {
    net,
    input,
    audio,
    self,
    orgId: msg.org.id,
    spaceId: msg.spaceId,
    space: msg.space,
    spaces: msg.spaces,
    notes: null,
    canReact: false,
    chatOpen: false,
    chatByWalk: false,
    nearBoard: false,
    chatSeenId: 0,
    chatNewFrom: null,
    roster,
    offline: new Set(),
    peerPositions,
    pages: new Map(),
    ringingOut: new Map(),
    ringingIn: new Map(),
    knocksIn: new Map(),
    knockingAt: null,
    joinsIn: new Set(),
    joiningTo: null,
    remoteVideos: new Map(),
    screenDismissed: false,
    pickedVideo: null,
    away: false,
    dnd: false,
    pageAutoUnmuted: false,
  };

  applyOrg(msg.org);
  ui.setMuted(audio.isMuted);
  ui.setScreenSharing(false);
  ui.setCameraOn(false);
  ui.setVideoPanel(null);
  ui.setSelfStatus(false, false);
  ui.setCall(null);
  ui.renderTabs(msg.spaces, msg.spaceId);
  rebuildRoster();
  nudgeShown = false;
  inMeetingRoom = false;
  ui.hideRoomHint();
  shareTargetShown = null;
  ui.setShareTarget(null);
}

// ---------------------------------------------------------------------------
// Roster & tabs rendering (org scope)
// ---------------------------------------------------------------------------

/** Display name for a space id (falls back to the id if unknown). */
function spaceName(spaceId: string): string {
  const sp = session?.spaces.find((s) => s.id === spaceId);
  return sp ? spaceLabel(sp.id, sp.name) : spaceId;
}

/** Right-side status text for a roster member. */
function statusLabel(status: Status, spaceId: string): string {
  switch (status) {
    case "in_call":
      return t.statusInCall;
    case "dnd":
      return t.statusDnd;
    case "away":
      return t.statusAway;
    case "active":
      return spaceName(spaceId);
  }
}

/** Our own effective status, computed locally (the server excludes us from
 *  presence; the two user flags plus any active page determine it). */
function selfStatus(): Status {
  if (!session) return "active";
  if (session.pages.size > 0) return "in_call";
  if (session.dnd) return "dnd";
  if (session.away) return "away";
  return "active";
}

/** Rebuild the sidebar from current roster + self state. */
function rebuildRoster(): void {
  if (!session) return;
  const entries: RosterEntry[] = [];

  // Self first.
  const ss = selfStatus();
  entries.push({
    id: session.self.id,
    name: session.self.name,
    color: session.self.color,
    avatar: session.self.avatar,
    label: statusLabel(ss, session.spaceId),
    tone: ss,
    isSelf: true,
    canWave: false,
    canPage: false,
  });

  // Then everyone else (missed calls first, then online, then greyed
  // offline), name-sorted.
  const others = [...session.roster.values()].sort((a, b) => {
    const am = missedCalls.has(a.id) ? 0 : 1;
    const bm = missedCalls.has(b.id) ? 0 : 1;
    if (am !== bm) return am - bm;
    const ao = session!.offline.has(a.id) ? 1 : 0;
    const bo = session!.offline.has(b.id) ? 1 : 0;
    if (ao !== bo) return ao - bo;
    return a.name.localeCompare(b.name);
  });
  for (const m of others) {
    const off = session.offline.has(m.id);
    entries.push({
      id: m.id,
      name: m.name,
      color: m.color,
      avatar: m.avatar,
      label: off ? t.statusOffline : statusLabel(m.status, m.spaceId),
      tone: off ? "offline" : m.status,
      isSelf: false,
      // The server drops a wave at someone in do-not-disturb.
      canWave: !off && m.status !== "dnd",
      canPage: !off && !session.pages.has(m.id),
      joins: joinsCall(m.id),
      missed: missedCalls.get(m.id),
    });
  }

  ui.renderRoster(entries);
  ui.setMissedCalls(missedCalls.size);
  syncAppBadge();
  if (syncAvatarStatuses()) wake();
}

/** Keep a call from `from` that we did not take; the roster shows it until
 *  we call back or dismiss it. Quiet in do-not-disturb. Callers rebuild the
 *  roster. */
function recordMissedCall(from: string): void {
  if (!session) return;
  const name = session.roster.get(from)?.name ?? from;
  missedCalls.set(from, { name, at: Date.now(), count: (missedCalls.get(from)?.count ?? 0) + 1 });
  if (!session.dnd) ui.showToast(t.pageMissed(name));
}

function clearMissedCall(id: string): void {
  if (missedCalls.delete(id)) rebuildRoster();
}

/** Push org-wide status onto canvas avatars for self + peers in this space. */
function syncAvatarStatuses(): boolean {
  if (!session) return false;
  let changed = renderer.setSelfStatus(selfStatus());
  for (const id of session.peerPositions.keys()) {
    const member = session.roster.get(id);
    changed = renderer.updatePeerStatus(id, member?.status ?? "active") || changed;
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Demand-driven loop
// ---------------------------------------------------------------------------

function wake(): void {
  dirty = true;
  if (!session || rafScheduled || frameRunning) return;
  rafScheduled = true;
  rafId = requestAnimationFrame(frame);
}

function frame(now: number): void {
  rafScheduled = false;
  if (!session) return;
  frameRunning = true;
  try {
    runFrame(now);
  } finally {
    frameRunning = false;
  }
}

function runFrame(now: number): void {
  if (!session) return;
  const moving = session.input.tick(now);
  renderer.setWalkTarget(session.input.moveTarget); // floor marker while walking
  session.audio.updateGains(session.input.position, session.peerPositions);
  const lowRateDue = isLowRateFrameDue(now, lastLowRateFrame);
  let audioFrame = false;
  if (lowRateDue) {
    lastLowRateFrame = now;
    effectsNow = now;
    const wasAudioActive = audioActive;
    audioActive = session.audio.pollLevels();
    audioFrame = audioActive || wasAudioActive !== audioActive;
  }

  // Speaking counts as presence: without this, a long proximity chat with no
  // keyboard/mouse activity flips the user to Away mid-conversation.
  if (session.audio.selfLevel > 0) markActive();

  if (
    shouldDraw(
      moving,
      audioFrame,
      renderActivity.highRate,
      renderActivity.lowRate && lowRateDue,
      dirty,
    )
  ) {
    frameLevels.selfLevel = session.audio.selfLevel;
    renderActivity = renderer.draw(now, effectsNow, frameLevels);
    dirty = false;
  }

  updateNudge();
  syncShareButton();

  if (
    shouldKeepAwake(
      moving,
      audioActive,
      renderActivity.highRate || renderActivity.lowRate,
      session.audio.hasConnections(),
      session.audio.isMuted,
    )
  ) {
    rafScheduled = true;
    rafId = requestAnimationFrame(frame);
  }
}

/** Fired by InputHandler on the first key of a press. */
function onInputActivity(): void {
  if (moveHintActive) {
    moveHintActive = false;
    // Dismissed by actually moving: the hint has been read and acted on, so
    // don't show it again on later joins.
    localStorage.setItem(LS_MOVE_HINT_SEEN, "1");
    ui.hideMoveHint();
  }
  markActive();
  wake();
}

function updateNudge(): void {
  if (!session) return;
  const want = session.audio.isMuted && someoneInRange();
  if (want !== nudgeShown) {
    nudgeShown = want;
    ui.setMuteNudge(want);
  }
  const room = session.space.meetingRoom;
  const inRoom = room !== undefined && rectContains(room, session.input.position);
  if (inRoom !== inMeetingRoom) {
    inMeetingRoom = inRoom;
    if (inRoom) ui.showRoomHint();
    else ui.hideRoomHint();
  }
}

/** Who a screen share or camera started now would reach: the call while one
 *  is live (it takes over the ears, so the video follows), otherwise the
 *  group place we stand in — a team space, or the lobby's meeting room. */
function shareTarget(s: Session): ShareTarget {
  if (s.pages.size > 0) return "call";
  return inGroupPlace(s.space, s.input.position) ? "place" : null;
}

/**
 * Whether we are still where a video was asked for — the same call, or the
 * same space's place — after awaiting a permission prompt, which can outlive
 * both. A video must not then start in front of someone else.
 */
function videoTargetHolds(s: Session, target: ShareTarget, pagePeers: Set<string>, spaceId: string): boolean {
  if (shareTarget(s) !== target) return false;
  return target === "call" ? [...pagePeers].some((peerId) => s.pages.has(peerId)) : s.spaceId === spaceId;
}

/** Offer the share and camera buttons only while there is someone to see them. */
function syncShareButton(): void {
  if (!session) return;
  const target = shareTarget(session);
  if (target !== shareTargetShown) {
    shareTargetShown = target;
    ui.setShareTarget(target);
  }
}

function someoneInRange(): boolean {
  if (!session) return false;
  const me = session.input.position;
  for (const p of session.peerPositions.values()) {
    if (spatialGain(session.space, me, p) > 0) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Idle → away
// ---------------------------------------------------------------------------
// Activity = keys/clicks/UI actions (via markActive callers) and local voice
// (selfLevel > 0 each frame). Peer audio alone does not count.

/** Restart the idle countdown; called on any user activity. */
function resetIdleTimer(): void {
  window.clearTimeout(idleTimer);
  idleTimer = window.setTimeout(goAway, IDLE_MS);
}

/** Mark the user active again (clears `away`, restarts the idle countdown). */
function markActive(): void {
  if (session && session.away) {
    session.away = false;
    ui.setSelfStatus(false, session.dnd);
    session.net.send({ t: "set_status", away: false });
    rebuildRoster();
  }
  resetIdleTimer();
}

function goAway(): void {
  if (!session || session.away) return;
  // Remember whether this idle flip will change the *effective* status the user
  // sees (DND / in-call already outrank Away, so no toast in those cases).
  const effectiveWasActive = !session.dnd && session.pages.size === 0;
  session.away = true;
  ui.setSelfStatus(true, session.dnd);
  session.net.send({ t: "set_status", away: true });
  rebuildRoster();
  if (effectiveWasActive) {
    ui.showToast(t.idleAwayToast(IDLE_MINUTES));
  }
}

// ---------------------------------------------------------------------------
// Server message routing
// ---------------------------------------------------------------------------

function bindServerMessages(net: HirobaNet): void {
  // --- Space scope (2D canvas) ---

  net.on("space_joined", (e) => {
    if (!session) return;
    const { peer } = e.detail;
    renderer.upsertPeer(peer);
    session.peerPositions.set(peer.id, { x: peer.x, y: peer.y });
    wake();
  });

  net.on("space_left", (e) => {
    if (!session) return;
    const { id } = e.detail;
    renderer.removePeer(id);
    session.peerPositions.delete(id);
    // End their proximity audio; a page link to the same peer (if any) survives.
    session.audio.disconnectProximity(id);
    wake();
  });

  net.on("state", (e) => {
    if (!session) return;
    let changed = false;
    for (const p of e.detail.peers) {
      const previous = session.peerPositions.get(p.id);
      if (previous?.x === p.x && previous.y === p.y) continue;
      renderer.updatePeerPosition(p.id, p.x, p.y);
      session.peerPositions.set(p.id, { x: p.x, y: p.y });
      changed = true;
    }
    if (changed) wake();
  });

  net.on("mute", (e) => {
    if (!session) return;
    const msg = e.detail;
    renderer.updatePeerMute(msg.id, msg.muted);
    wake();
  });

  net.on("proximity", (e) => {
    if (!session) return;
    const { connect, disconnect } = e.detail;
    for (const entry of connect) {
      void session.audio.connect(entry.id, entry.initiator, "proximity");
    }
    for (const id of disconnect) {
      session.audio.disconnectProximity(id);
    }
    if (connect.length > 0) wake();
  });

  net.on("signal", (e) => {
    if (!session) return;
    void session.audio.handleSignal(e.detail.from, e.detail.data);
  });

  net.on("pong", () => {
    heartbeatCapable = true;
    heartbeatMissed = 0;
  });

  // --- Space switch ---

  net.on("space_snapshot", (e) => {
    if (!session) return;
    const { spaceId, space, peers } = e.detail;
    const you = resumedSpot(session.net, spaceId, e.detail.you);

    // Drop the old space's spatial audio; a page link survives the move.
    session.audio.disconnectAllProximity();
    session.audio.setSpace(space);

    session.spaceId = spaceId;
    session.space = space;

    // Reset the canvas + input to the new space.
    const selfPeer: Peer = {
      id: session.self.id,
      name: session.self.name,
      color: session.self.color,
      avatar: session.self.avatar,
      x: you.x,
      y: you.y,
      muted: session.audio.isMuted,
    };
    renderer.init(space, selfPeer);
    // The old space's chat is gone; the new one follows in its own `notes`.
    session.notes = null;
    session.nearBoard = false;
    session.input.setSpace(space, you.x, you.y);

    session.peerPositions.clear();
    for (const peer of peers) {
      renderer.upsertPeer(peer);
      session.peerPositions.set(peer.id, { x: peer.x, y: peer.y });
    }

    ui.renderTabs(session.spaces, spaceId);
    rebuildRoster(); // our own spaceId label changed
    // Let in, or walked elsewhere (which withdrew the knock server-side).
    session.knockingAt = null;
    updateCallBanner();
    wake();
  });

  net.on("attachments", (e) => ui.setChatFiles(filesUrl(), e.detail));
  net.on("files", (e) => ui.showFiles(e.detail.files, spaceName));

  net.on("notes", (e) => {
    // A broadcast from the space we just left can still be in flight.
    if (!session || e.detail.spaceId !== session.spaceId) return;
    // Arriving in a space, pick up where we last left its chat: anything
    // newer than that is news, even if it was posted while the app was
    // closed. A space never read shows its whole history as new. With the
    // chat open in a focused window, nothing that comes in is news.
    const arrived = session.notes === null;
    const news = bringsNews(session.notes, e.detail.notes);
    const caughtUp = unreadNotes(session.notes, session.chatSeenId).length === 0;
    session.notes = e.detail.notes;
    session.canReact = e.detail.canReact ?? false;
    if (arrived) session.chatSeenId = readChatSeen()[chatSeenKey(session)] ?? 0;
    if (news && !document.hasFocus()) {
      // Open behind another window: the "new" rule marks where we left off.
      if (session.chatOpen && caughtUp) {
        session.chatNewFrom = unreadNotes(session.notes, session.chatSeenId)[0]?.id ?? null;
      }
      if (!chatAlerted && !session.dnd) {
        chatAlerted = true;
        void requestWindowAttention(UserAttentionType.Informational);
      }
    }
    syncChatRead();
    renderChatPanel();
    const { x, y } = session.input.position;
    updateBoardProximity(x, y);
  });

  // --- Org scope (sidebar) ---

  net.on("org", (e) => applyOrg(e.detail.org));

  net.on("spaces", (e) => {
    if (!session) return;
    session.spaces = e.detail.spaces;
    ui.renderTabs(session.spaces, session.spaceId);
  });

  net.on("presence", (e) => {
    if (!session) return;
    const m = e.detail.member;
    if (m.id === session.self.id) {
      // Ours comes only after `set_profile`: the profile as the server kept it.
      session.self = { ...session.self, name: m.name, color: m.color, avatar: m.avatar };
      renderer.setSelfProfile(m.name, m.color, m.avatar);
      rebuildRoster();
      wake();
      return;
    }
    session.roster.set(m.id, m);
    session.offline.delete(m.id); // a fresh presence means they're online
    rebuildRoster();
  });

  net.on("presence_left", (e) => {
    if (!session) return;
    // Product choice: keep the member listed, greyed, rather than removing.
    if (session.roster.has(e.detail.id)) session.offline.add(e.detail.id);
    rebuildRoster();
  });

  // --- Waving: a greeting across the org, no call ---

  net.on("waved", (e) => {
    if (!session) return;
    const { to } = e.detail;
    ui.showToast(`👋 ${t.waveSent(session.roster.get(to)?.name ?? to)}`, "wave");
    renderer.wave(session.self.id);
  });

  net.on("wave", (e) => {
    if (!session) return;
    const { from } = e.detail;
    ui.showToast(`👋 ${t.waveReceived(session.roster.get(from)?.name ?? from)}`, "wave", {
      key: `wave:${from}`,
      label: t.waveBackBtn,
      run: () => handleWave(from),
    });
    session.audio.playWaveChime();
    if (!document.hasFocus()) void requestWindowAttention(UserAttentionType.Informational);
    renderer.wave(from);
  });

  // --- Paging (cross-space 1:1): ring → accept → connect ---

  net.on("page_ringing", (e) => {
    if (!session) return;
    const { to } = e.detail;
    const name = session.roster.get(to)?.name ?? to;
    session.ringingOut.set(to, name);
    updateCallBanner();
    rebuildRoster();
    wake();
  });

  net.on("page_offer", (e) => {
    if (!session) return;
    const { from } = e.detail;
    const name = session.roster.get(from)?.name ?? from;
    session.ringingIn.set(from, name);
    updateCallBanner();
    syncIncomingAlert();
    rebuildRoster();
    wake();
  });

  net.on("page_missed", (e) => {
    if (!session) return;
    recordMissedCall(e.detail.from);
    rebuildRoster();
  });

  net.on("page_connect", (e) => {
    if (!session) return;
    const { peer, initiator } = e.detail;
    session.ringingOut.delete(peer);
    session.ringingIn.delete(peer);
    // Let in, or in another call now (which withdrew the request server-side).
    session.joiningTo = null;
    missedCalls.delete(peer);
    void session.audio.connect(peer, initiator, "page");
    const startsCall = session.pages.size === 0;
    session.pages.set(peer, session.roster.get(peer)?.name ?? peer);
    syncVideoViews();
    // Voice goes live only after both sides have accepted (PROTOCOL.md §page),
    // and only as the call starts: someone let into a call we are already in
    // must not open a mic we muted.
    if (startsCall) void goLiveForPage();
    updateCallBanner();
    syncIncomingAlert();
    rebuildRoster();
    wake();
  });

  net.on("page_rejected", (e) => {
    if (!session) return;
    const name = session.roster.get(e.detail.to)?.name ?? t.someone;
    session.ringingOut.delete(e.detail.to);
    const reason = e.detail.reason;
    ui.showToast(pageRejectedCopy(reason, name));
    updateCallBanner();
    rebuildRoster();
    wake();
  });

  net.on("page_end", (e) => {
    if (!session) return;
    const { from } = e.detail;
    const wasIncoming = session.ringingIn.has(from);
    // Pending offer cancelled / timed out, or live hang-up.
    session.ringingIn.delete(from);
    session.ringingOut.delete(from);
    session.audio.endPage(from); // keeps proximity audio if still near
    session.pages.delete(from);
    // Our own decline never comes back here: an offer that ends is one we missed.
    if (wasIncoming) recordMissedCall(from);
    session.remoteVideos.delete(from);
    syncVideoViews();
    updateCallBanner();
    syncIncomingAlert();
    void restoreMuteAfterPage();
    rebuildRoster();
    wake();
  });

  // --- Locked spaces: knock → let in / decline ---

  net.on("knocking", (e) => {
    if (!session) return;
    session.knockingAt = e.detail.spaceId;
    updateCallBanner();
    wake();
  });

  net.on("knock_rejected", (e) => {
    if (!session) return;
    const { spaceId, reason } = e.detail;
    if (session.knockingAt === spaceId) session.knockingAt = null;
    // A reconnect that knocked to get back in is not going back there.
    if (resumeAt?.spaceId === spaceId) resumeAt = null;
    ui.showToast(knockRejectedCopy(reason, spaceName(spaceId)));
    updateCallBanner();
    wake();
  });

  net.on("knock", (e) => {
    if (!session) return;
    session.knocksIn.set(e.detail.id, e.detail.spaceId);
    updateCallBanner();
    syncIncomingAlert();
    wake();
  });

  net.on("knock_end", (e) => {
    if (!session) return;
    session.knocksIn.delete(e.detail.id);
    updateCallBanner();
    syncIncomingAlert();
    wake();
  });

  // --- Joining a live call: ask → let in / decline ---

  net.on("join_asking", (e) => {
    if (!session) return;
    session.joiningTo = e.detail.to;
    updateCallBanner();
    wake();
  });

  net.on("join_rejected", (e) => {
    if (!session) return;
    const to = session.joiningTo;
    session.joiningTo = null;
    ui.showToast(joinRejectedCopy(e.detail.reason, (to && session.roster.get(to)?.name) || t.someone));
    updateCallBanner();
    wake();
  });

  net.on("join_ask", (e) => {
    if (!session) return;
    session.joinsIn.add(e.detail.id);
    // One chime, not a ring: it is put to people who are talking.
    if (!session.dnd) session.audio.playWaveChime();
    if (!document.hasFocus()) void requestWindowAttention(UserAttentionType.Informational);
    updateCallBanner();
    wake();
  });

  net.on("join_end", (e) => {
    if (!session) return;
    session.joinsIn.delete(e.detail.id);
    updateCallBanner();
    wake();
  });

  // --- Errors ---

  net.on("error", (e) => {
    if (["note_empty", "note_rate", "note_files"].includes(e.detail.code)) ui.restoreChatDraft();
    const copy =
      e.detail.code === "space_locked" ? t.errSpaceLocked
      : e.detail.code === "space_occupied" ? t.errSpaceOccupied
      : e.detail.message;
    ui.showToast(copy, "error");
  });
}

/** Where the server we are connected to keeps chat attachments. */
function filesUrl(): string {
  return filesEndpointFromWs(lastJoin!.serverUrl);
}

/** Post a chat message: its files go up first (`POST /files`), then the
 *  message names them. Resolves to whether it was sent — an upload that
 *  fails says why and leaves the draft to send again. */
async function handlePostNote(text: string, files: File[]): Promise<boolean> {
  const s = session;
  if (!s) return false;
  // The server posts to the space we are in when `post_note` arrives, so a
  // message whose uploads outlast our stay here is not sent at all.
  const spaceId = s.spaceId;
  const moved = () => session !== s || s.spaceId !== spaceId;
  const ids: string[] = [];
  if (files.length > 0) {
    const token = await renewToken(s);
    if (moved()) return false;
    for (const file of files) {
      const headers: Record<string, string> = {
        "content-type": file.type || "application/octet-stream",
      };
      if (token) headers.authorization = `Bearer ${token}`;
      let status = 0;
      try {
        const res = await fetch(`${filesUrl()}?name=${encodeURIComponent(file.name)}`, {
          method: "POST",
          headers,
          body: file,
        });
        status = res.status;
        if (res.ok) ids.push(((await res.json()) as { id: string }).id);
      } catch {
        // The network; `status` stays 0.
      }
      if (moved()) return false;
      if (status !== 200) {
        ui.showToast(status === 507 ? t.chatFilesFull : t.chatUploadFailed, "error");
        return false;
      }
    }
  }
  s.net.send(ids.length > 0 ? { t: "post_note", text, files: ids } : { t: "post_note", text });
  return true;
}

/** Delete a space (confirmed in the UI); the `spaces` that follows redraws the tabs. */
function handleDeleteSpace(spaceId: string): void {
  if (!session) return;
  markActive();
  session.net.send({ t: "delete_space", spaceId });
}

function knockRejectedCopy(reason: "declined" | "timeout" | "full", space: string): string {
  switch (reason) {
    case "declined": return t.knockDeclined(space);
    case "timeout": return t.knockTimeout(space);
    case "full": return t.knockFull(space);
  }
}

function joinRejectedCopy(reason: "declined" | "timeout" | "ended" | "dnd", name: string): string {
  switch (reason) {
    case "declined": return t.joinDeclined;
    case "timeout": return t.joinTimeout;
    case "ended": return t.joinEnded;
    case "dnd": return t.pageDnd(name);
  }
}

function pageRejectedCopy(reason: "dnd" | "busy" | "offline" | "declined" | "timeout", name: string): string {
  switch (reason) {
    case "dnd": return t.pageDnd(name);
    case "busy": return t.pageBusy(name);
    case "declined": return t.pageDeclined(name);
    case "timeout": return t.pageTimeout(name);
    case "offline": return t.pageOffline(name);
  }
}

/**
 * What the call banner is currently showing (and what Accept / Hang-up act on).
 * Priority: first incoming offer > first knock put to us > first request to
 * join our call > live call > first outgoing ring > our own knock > our own
 * request to join.
 * Hang-up must only affect this focus — never tear down hidden concurrent rings.
 */
type CallFocus =
  | { mode: "in_call" }
  | { mode: "incoming"; peerId: string; name: string }
  | { mode: "outgoing"; peerId: string; name: string }
  | { mode: "knock_in"; peerId: string; spaceId: string }
  | { mode: "knock_out"; spaceId: string }
  | { mode: "join_in"; peerId: string }
  | { mode: "join_out"; peerId: string };

function callFocus(): CallFocus | null {
  if (!session) return null;
  if (session.ringingIn.size > 0) {
    const [peerId, name] = [...session.ringingIn.entries()][0];
    return { mode: "incoming", peerId, name };
  }
  if (session.knocksIn.size > 0) {
    const [peerId, spaceId] = [...session.knocksIn.entries()][0];
    return { mode: "knock_in", peerId, spaceId };
  }
  // A request outlives our part in the call it was put to; it is ours to
  // answer only while we are still in one.
  if (session.joinsIn.size > 0 && session.pages.size > 0) {
    return { mode: "join_in", peerId: [...session.joinsIn][0] };
  }
  if (session.pages.size > 0) return { mode: "in_call" };
  if (session.ringingOut.size > 0) {
    const [peerId, name] = [...session.ringingOut.entries()][0];
    return { mode: "outgoing", peerId, name };
  }
  if (session.knockingAt) return { mode: "knock_out", spaceId: session.knockingAt };
  if (session.joiningTo) return { mode: "join_out", peerId: session.joiningTo };
  return null;
}

/** Reflect page ring / live state on the call banner (see {@link callFocus}). */
function updateCallBanner(): void {
  if (!session) return;
  const focus = callFocus();

  if (focus?.mode === "in_call") {
    const n = session.pages.size;
    if (n === 1) {
      ui.setCall({ mode: "in_call", text: t.inCallWith([...session.pages.values()][0]) });
    } else {
      ui.setCall({ mode: "in_call", text: t.inCallN(n) });
    }
    return;
  }

  if (focus?.mode === "incoming") {
    ui.setCall({ mode: "incoming", text: t.pageIncoming(focus.name) });
    return;
  }
  if (focus?.mode === "outgoing") {
    ui.setCall({ mode: "outgoing", text: t.pageCalling(focus.name) });
    return;
  }
  if (focus?.mode === "knock_in") {
    const name = session.roster.get(focus.peerId)?.name ?? focus.peerId;
    ui.setCall({ mode: "incoming", ask: true, text: t.knockIncoming(name, spaceName(focus.spaceId)) });
    return;
  }
  if (focus?.mode === "knock_out") {
    ui.setCall({ mode: "outgoing", ask: true, text: t.knockWaiting(spaceName(focus.spaceId)) });
    return;
  }
  if (focus?.mode === "join_in" || focus?.mode === "join_out") {
    const name = session.roster.get(focus.peerId)?.name ?? focus.peerId;
    ui.setCall(
      focus.mode === "join_in"
        ? { mode: "incoming", ask: true, text: t.joinIncoming(name) }
        : { mode: "outgoing", ask: true, text: t.joinWaiting(name) },
    );
    return;
  }
  ui.setCall(null);
}

/**
 * Ringtone + Dock/taskbar attention while any incoming offer is pending, or a
 * knock waits on us outside do-not-disturb.
 * The in-app banner alone is invisible when the window is unfocused — without
 * this the ring→accept flow (PROTOCOL.md §page) times out silently (~25s).
 * Keeps ringing across concurrent offers; stops when nothing is waiting.
 */
function syncIncomingAlert(): void {
  if (!session) return;
  if (session.ringingIn.size > 0 || (session.knocksIn.size > 0 && !session.dnd)) {
    session.audio.startRingtone();
    void requestWindowAttention(UserAttentionType.Critical);
  } else {
    session.audio.stopRingtone();
    void requestWindowAttention(null);
  }
}

/**
 * Ask the OS to surface the app (Dock bounce / taskbar flash). Critical keeps
 * requesting until focus, Informational asks once; `null` clears the request
 * where the WM supports it (a no-op on macOS).
 */
async function requestWindowAttention(type: UserAttentionType | null): Promise<void> {
  if (!isTauri()) return;
  try {
    const win = getCurrentWindow();
    await win.requestUserAttention(type);
  } catch (err) {
    console.warn("[attention] requestUserAttention failed:", err);
  }
}

/** Missed calls and unread chat messages, on the Dock / taskbar badge. */
function syncAppBadge(): void {
  const unread = session ? unreadNotes(session.notes, session.chatSeenId).length : 0;
  const count = missedCalls.size + unread;
  if (count !== appBadge) void setAppBadge(count);
}

/** Set the Dock / taskbar badge (0 clears it). Windows has no badge count
 *  and refuses; there the taskbar flash is the whole alert. */
async function setAppBadge(count: number): Promise<void> {
  appBadge = count;
  if (!isTauri()) return;
  try {
    await getCurrentWindow().setBadgeCount(count || undefined);
  } catch (err) {
    console.warn("[badge] setBadgeCount failed:", err);
  }
}

function handleRemoteVideo(peerId: string, videos: Record<VideoKind, MediaStream | null>): void {
  if (!session) return;
  session.remoteVideos.set(peerId, videos);
  syncVideoViews();
}

function handleLocalVideo(started: boolean): void {
  if (!session) return;
  ui.setScreenSharing(session.audio.isScreenSharing);
  ui.setCameraOn(session.audio.isCameraOn);
  // Starting local video is an explicit gesture — bring a dismissed panel back.
  if (started) session.screenDismissed = false;
  syncVideoViews();
}

/** A live video with what the panel needs to show it. */
interface ShownVideo extends LaidOutVideo {
  /** Whose it is; null for our own. */
  peer: string | null;
  stream: MediaStream;
}

const VIDEO_KINDS: readonly VideoKind[] = ["screen", "camera"];

/** One person's live videos, their screen before their camera. */
function videosOf(peer: string | null, streams: Record<VideoKind, MediaStream | null>): ShownVideo[] {
  return VIDEO_KINDS.flatMap((mode) => {
    const stream = streams[mode];
    return stream ? [{ key: `${peer ?? ""}/${mode}`, local: peer === null, peer, stream, mode }] : [];
  });
}

/**
 * Every video to show now: the call's when the call has any — a room share
 * or camera stays on screen through a call until the call brings its own —
 * otherwise the group place's; then our own.
 */
function shownVideos(s: Session): ShownVideo[] {
  const remote = [...s.remoteVideos].flatMap(([peer, streams]) => videosOf(peer, streams));
  const call = remote.filter((v) => s.pages.has(v.peer!));
  const shown = call.length > 0 ? call : remote;
  return [...shown, ...videosOf(null, { screen: s.audio.screenShareStream, camera: s.audio.cameraStream })];
}

/**
 * Recompute the video panel from current state — the single place that
 * decides what goes where (the rules are in videolayout.ts). Dismissing the
 * panel minimizes it while peers' video is up; once none is, nothing is left
 * dismissed and our own preview may reclaim it.
 */
function syncVideoViews(): void {
  if (!session) return;
  const s = session;
  const videos = shownVideos(s);
  const anyRemote = videos.some((v) => !v.local);
  if (!videos.some((v) => v.key === s.pickedVideo)) s.pickedVideo = null;
  if (!anyRemote) s.screenDismissed = false;
  ui.setScreenReopenVisible(s.screenDismissed);
  if (s.screenDismissed || videos.length === 0) {
    ui.setVideoPanel(null);
    return;
  }

  const name = (peer: string): string => s.roster.get(peer)?.name ?? peer;
  const panelVideo = (v: ShownVideo): PanelVideo => ({
    key: v.key,
    stream: v.stream,
    label: v.peer === null ? t.youName(s.self.name) : name(v.peer),
  });
  const dock = ui.videoDock();
  const { stage, pip, tiles } = layoutVideos(videos, s.pickedVideo, dock !== "corner");
  const title = !stage
    ? t.camerasTitle
    : stage.peer === null
      ? stage.mode === "camera"
        ? t.yourCamera
        : t.yourScreen
      : stage.mode === "camera"
        ? t.peerCamera(name(stage.peer))
        : t.sharedScreen(name(stage.peer));
  ui.setVideoPanel({
    title,
    stage: stage && panelVideo(stage),
    pip: pip && panelVideo(pip),
    tiles: tiles.map(panelVideo),
    // A screen share takes the stage, and the corner panel with it.
    dock: videos.some((v) => v.mode === "screen") ? null : dock,
  });
}

// Unconditional: the engine no-ops when nothing is live, and it needs the call
// even then to cancel a capture still sitting in the OS picker (which is
// exactly the case an `isScreenSharing` guard here would hide).
function stopScreenShare(): void {
  if (!session) return;
  session.audio.stopScreenShare(); // fires handleLocalVideo, which re-syncs
}

function stopCamera(): void {
  if (!session) return;
  session.audio.stopCamera(); // fires handleLocalVideo, which re-syncs
}

/**
 * After a page is accepted, voice goes live for both peers (PROTOCOL.md §page).
 * If we're muted, auto-unmute (acquiring the mic) and tell the org. We remember
 * that we did so, to restore mute when the call ends. Accept/Answer is a user
 * gesture, so mic acquisition usually succeeds on the receiver path too.
 */
async function goLiveForPage(): Promise<void> {
  if (!session || !session.audio.isMuted) return;
  const activeSession = session;
  try {
    const muted = await activeSession.audio.toggleMute();
    if (session !== activeSession) return;
    ui.setMuted(muted);
    renderer.setSelfMuted(muted);
    if (!muted) {
      session.pageAutoUnmuted = true;
      session.net.send({ t: "mute", muted: false });
    }
  } catch {
    /* mic denied; the user can still unmute from the banner */
  }
}

/** When the last page ends, restore mute if (and only if) we auto-unmuted for
 *  it and the user hasn't since taken manual control of the mic. */
async function restoreMuteAfterPage(): Promise<void> {
  if (!session || session.pages.size > 0) return;
  if (!session.pageAutoUnmuted) return;
  session.pageAutoUnmuted = false;
  if (session.audio.isMuted) return;
  const activeSession = session;
  try {
    const muted = await activeSession.audio.toggleMute();
    if (session !== activeSession) return;
    ui.setMuted(muted);
    renderer.setSelfMuted(muted);
    session.net.send({ t: "mute", muted });
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// UI actions
// ---------------------------------------------------------------------------

async function handleMicToggle(): Promise<void> {
  if (!session) return;
  const activeSession = session;
  markActive();
  // Manual mic control takes ownership: don't auto-restore mute after a page.
  session.pageAutoUnmuted = false;
  try {
    const muted = await activeSession.audio.toggleMute();
    if (session !== activeSession) return;
    ui.setMuted(muted);
    renderer.setSelfMuted(muted);
    session.net.send({ t: "mute", muted });
    wake();
  } catch (err) {
    if (session !== activeSession) return;
    ui.setMuted(true);
    // We're inside a session, so the join-card error area is hidden — surface
    // the failure where the user actually is.
    const missing = err instanceof DOMException && err.name === "NotFoundError";
    ui.showToast(missing ? t.errMicMissing : t.errMicDenied, "error");
  }
}

function handleOpenAudioSettings(): void {
  if (!session) return;
  const audio = session.audio;
  void (async () => {
    // Device lists don't require mic permission (enumerateDevices always
    // works; labels are just blank without it) — resolve and open the panel
    // regardless of whether the preview below succeeds, so a denied/missing
    // mic doesn't also lock the user out of picking a speaker.
    const { inputs, outputs } = await audio.listDevices();
    // The tab may have been left while the devices were being listed.
    if (!session || session.audio !== audio || !ui.audioSettingsOpen) return;
    ui.setAudioDevices(
      inputs.map((d) => ({ id: d.deviceId, label: d.label })),
      outputs.map((d) => ({ id: d.deviceId, label: d.label })),
      audio.micDevice ?? "",
      audio.speakerDevice ?? "",
    );
    window.clearInterval(audioSettingsTimer);
    ui.setMicLevel(audio.getMicLevel());
    audioSettingsTimer = window.setInterval(
      () => ui.setMicLevel(audio.getMicLevel()),
      Math.ceil(LOW_RATE_FRAME_MS),
    );
    try {
      await audio.startMicPreview(audio.micDevice);
    } catch {
      // Mic preview denied/unavailable: meter just stays at 0 — the panel
      // (and speaker selection) is still fully usable.
    }
  })().catch(() => ui.showToast(t.errMicDenied, "error"));
}

function handleCloseAudioSettings(): void {
  window.clearInterval(audioSettingsTimer);
  session?.audio.stopMicPreview();
}

/**
 * In-app language switch: re-translate session-dependent chrome that was
 * rendered with the previous locale (roster labels, call banner text, space
 * tabs, screen-share titles, device "System default" label).
 */
function handleLocaleChange(): void {
  if (!session) return;

  rebuildRoster();
  ui.setMuted(session.audio.isMuted);
  ui.setSelfStatus(session.away, session.dnd);
  ui.renderTabs(session.spaces, session.spaceId);
  updateCallBanner();

  // Screen-share / camera titles and button labels.
  ui.setScreenSharing(session.audio.isScreenSharing);
  ui.setCameraOn(session.audio.isCameraOn);
  syncVideoViews();

  // Audio tab: refill so "System default" / field labels match.
  if (ui.audioSettingsOpen) {
    void session.audio.listDevices().then(({ inputs, outputs }) => {
      if (!session) return;
      ui.setAudioDevices(
        inputs.map((d) => ({ id: d.deviceId, label: d.label })),
        outputs.map((d) => ({ id: d.deviceId, label: d.label })),
        session.audio.micDevice ?? "",
        session.audio.speakerDevice ?? "",
      );
    });
  }
}

async function handleMicDeviceChange(deviceId: string): Promise<void> {
  if (!session) return;
  const id = deviceId || null;
  try {
    await session.audio.setMicDevice(id);
    if (id) localStorage.setItem(LS_MIC_DEVICE, id);
    else localStorage.removeItem(LS_MIC_DEVICE);
  } catch {
    ui.showToast(t.errMicDenied, "error");
  }
}

async function handleSpeakerDeviceChange(deviceId: string): Promise<void> {
  if (!session) return;
  const id = deviceId || null;
  await session.audio.setSpeakerDevice(id);
  if (id) localStorage.setItem(LS_SPEAKER_DEVICE, id);
  else localStorage.removeItem(LS_SPEAKER_DEVICE);
}

function handleEnterSpace(spaceId: string): void {
  if (!session || spaceId === session.spaceId) return;
  markActive();
  // A resume still waiting on a full space must not jump this walk-in.
  resumeAt = null;
  session.net.send({ t: "enter_space", spaceId });
}

function handleCreateSpace(name: string, layout: TeamLayout, locked: boolean): void {
  if (!session) return;
  markActive();
  session.net.send({ t: "create_space", name, layout, locked });
}

/** Lock or unlock the space we are in; the `spaces` that follows redraws it. */
function handleSetSpaceLock(locked: boolean): void {
  if (!session) return;
  markActive();
  session.net.send({ t: "set_space_lock", spaceId: session.spaceId, locked });
  ui.showToast(locked ? t.spaceLocked : t.spaceUnlocked);
}

/** The toast and the hand over our head come with the server's `waved`: a
 *  wave it dropped is not shown as sent. */
function handleWave(memberId: string): void {
  if (!session) return;
  markActive();
  session.net.send({ t: "wave", to: memberId });
}

function handlePage(memberId: string): void {
  if (!session) return;
  markActive();
  if (joinsCall(memberId)) {
    // Optimistic waiting banner until join_asking / join_rejected arrives.
    session.joiningTo = memberId;
    updateCallBanner();
    session.net.send({ t: "join_ask", to: memberId });
    wake();
    return;
  }
  // Optimistic outgoing UI until page_ringing / page_rejected arrives.
  const name = session.roster.get(memberId)?.name ?? memberId;
  session.ringingOut.set(memberId, name);
  clearMissedCall(memberId);
  updateCallBanner();
  session.net.send({ t: "page", to: memberId });
  wake();
}

/** Accept the offer, or let in whoever is knocking or asking to join, shown
 *  on the banner. */
function handlePageAccept(): void {
  if (!session) return;
  const focus = callFocus();
  if (focus?.mode === "join_in") {
    markActive();
    answerJoin(focus.peerId, true);
    return;
  }
  if (focus?.mode === "knock_in") {
    markActive();
    answerKnock(focus.peerId, true);
    return;
  }
  if (focus?.mode !== "incoming") return;
  markActive();
  session.net.send({ t: "page_accept", to: focus.peerId });
  // Server will reply with page_connect; keep ringingIn until then so the
  // banner stays visible if accept is slow.
  wake();
}

/** Answer the knock by `knockerId`; `knock_end` follows, but the banner
 *  moves on now. */
function answerKnock(knockerId: string, admit: boolean): void {
  if (!session) return;
  session.net.send({ t: "knock_answer", id: knockerId, admit });
  session.knocksIn.delete(knockerId);
  updateCallBanner();
  syncIncomingAlert();
  wake();
}

/** Answer the request to join by `askerId`; `join_end` follows, but the
 *  banner moves on now. */
function answerJoin(askerId: string, admit: boolean): void {
  if (!session) return;
  session.net.send({ t: "join_answer", id: askerId, admit });
  session.joinsIn.delete(askerId);
  updateCallBanner();
  wake();
}

/**
 * Act on the banner's current focus only (same priority as {@link callFocus}):
 * - in_call   → hang up every live page (banner aggregates them)
 * - incoming  → decline that one offer (not hidden outgoing rings)
 * - outgoing  → cancel that one ring (not hidden incoming offers)
 * - knock_in  → decline that one knock
 * - knock_out → withdraw our knock
 * - join_in   → decline that one request to join
 * - join_out  → withdraw our request to join
 */
function handleHangUp(): void {
  if (!session) return;
  const focus = callFocus();
  if (!focus) return;

  if (focus.mode === "knock_in") {
    answerKnock(focus.peerId, false);
    return;
  }
  if (focus.mode === "knock_out") {
    session.net.send({ t: "knock_cancel" });
    session.knockingAt = null;
    updateCallBanner();
    wake();
    return;
  }
  if (focus.mode === "join_in") {
    answerJoin(focus.peerId, false);
    return;
  }
  if (focus.mode === "join_out") {
    session.net.send({ t: "join_cancel" });
    session.joiningTo = null;
    updateCallBanner();
    wake();
    return;
  }
  if (focus.mode === "in_call") {
    for (const id of session.pages.keys()) {
      session.net.send({ t: "page_end", to: id });
      // Keeps proximity audio if still near; the last one ends the call's video.
      session.audio.endPage(id);
      session.remoteVideos.delete(id);
    }
    session.pages.clear();
    session.screenDismissed = false;
    syncVideoViews();
    void restoreMuteAfterPage();
  } else if (focus.mode === "incoming") {
    session.net.send({ t: "page_end", to: focus.peerId });
    session.ringingIn.delete(focus.peerId);
  } else {
    session.net.send({ t: "page_end", to: focus.peerId });
    session.ringingOut.delete(focus.peerId);
  }

  updateCallBanner();
  syncIncomingAlert();
  rebuildRoster();
  wake();
}

async function handleScreenShareToggle(): Promise<void> {
  if (!session) return;
  const activeSession = session;
  markActive();

  if (activeSession.audio.isScreenSharing) {
    stopScreenShare();
    return;
  }

  // Who this share is for. The permission prompt below can outlive the call
  // or the room it was opened in, and the share must not then start in front
  // of someone else.
  const target = shareTarget(activeSession);
  if (!target) return;
  const pagePeers = new Set(activeSession.pages.keys());
  const spaceId = activeSession.spaceId;

  // macOS gates whole-display capture behind the Screen Recording permission,
  // and a missing grant doesn't error — it yields black frames. Preflight in
  // Rust (which also triggers the one-time OS prompt) and explain instead of
  // shipping a black rectangle. Non-macOS builds report granted.
  if (isTauri()) {
    try {
      const granted = await invoke<boolean>("screen_capture_permission");
      if (session !== activeSession) return;
      if (!granted) {
        ui.setScreenSharing(false);
        ui.showScreenPermissionHelp(
          () => void invoke("open_screen_recording_settings").catch(() => {}),
          () => void relaunch(),
        );
        return;
      }
    } catch {
      if (session !== activeSession) return;
      // Older shell without the command — fall through and try the capture.
    }
  }

  if (session !== activeSession || !videoTargetHolds(activeSession, target, pagePeers, spaceId)) return;
  try {
    await activeSession.audio.startScreenShare();
  } catch {
    if (session !== activeSession) return;
    ui.setScreenSharing(false);
    ui.showToast(t.errScreenShare, "error");
  }
}

async function handleCameraToggle(): Promise<void> {
  if (!session) return;
  const activeSession = session;
  markActive();

  if (activeSession.audio.isCameraOn) {
    stopCamera();
    return;
  }
  // Who this camera is for — see handleScreenShareToggle.
  const target = shareTarget(activeSession);
  if (!target) return;
  const pagePeers = new Set(activeSession.pages.keys());
  const spaceId = activeSession.spaceId;

  try {
    await activeSession.audio.startCamera();
    if (session !== activeSession) return;
    if (!videoTargetHolds(activeSession, target, pagePeers, spaceId)) activeSession.audio.stopCamera();
  } catch (err) {
    if (session !== activeSession) return;
    // A background picked while the camera was starting can fail after the
    // camera is already on.
    ui.setCameraOn(activeSession.audio.isCameraOn);
    ui.showToast(err instanceof BackgroundEffectError ? t.errBackground : t.errCameraDenied, "error");
  }
}

function handleCameraBackgroundChange(background: CameraBackground): void {
  if (!session) return;
  void session.audio.setCameraBackground(background).catch(() => ui.showToast(t.errBackground, "error"));
}

function handleCloseScreenShare(): void {
  if (!session) return;
  if (!shownVideos(session).some((v) => !v.local)) {
    // Closing a panel of only our own video means stop sending it.
    stopScreenShare();
    stopCamera();
    return;
  }
  session.screenDismissed = true;
  session.pickedVideo = null;
  syncVideoViews();
}

function handleReopenScreenShare(): void {
  if (!session) return;
  session.screenDismissed = false;
  syncVideoViews();
}

/** Clicking the corner picture-in-picture or a strip tile puts that video on
 *  the stage (e.g. "show my own screen share large"); the default layout
 *  returns once it goes away — syncVideoViews clears the pick then. */
function handleVideoClick(key: string): void {
  if (!session) return;
  session.pickedVideo = key;
  syncVideoViews();
}

function handleSetStatus(away: boolean, dnd: boolean): void {
  if (!session) return;
  session.away = away;
  session.dnd = dnd;
  session.net.send({ t: "set_status", away, dnd });
  syncIncomingAlert(); // a knock rings only outside do-not-disturb
  rebuildRoster();
  if (away) window.clearTimeout(idleTimer);
  else resetIdleTimer();
}

// ---------------------------------------------------------------------------
// Leave / teardown
// ---------------------------------------------------------------------------

function handleLeave(): void {
  leaveSession();
  if (guestReturnUrl) window.location.assign(guestReturnUrl);
}

function leaveSession(): void {
  userLeaving = true;
  window.clearTimeout(reconnectTimer);
  window.clearTimeout(idleTimer);
  connectAbort?.abort();
  connectAbort = null;
  reconnectAttempts = 0;
  reconnectState = "idle";
  droppedInCall = false;
  if (session) {
    session.net.send({ t: "bye" });
    teardownSession();
  }
  missedCalls.clear();
  void setAppBadge(0);
  ui.showJoin();
}

function teardownSession(): void {
  if (!session) return;
  const s = session;
  session = null;

  window.clearTimeout(idleTimer);
  window.clearInterval(heartbeatTimer);
  window.clearTimeout(iceRefreshTimer);
  window.clearTimeout(reauthTimer);
  if (rafId) cancelAnimationFrame(rafId);
  rafId = 0;
  rafScheduled = false;
  frameRunning = false;
  window.clearInterval(audioSettingsTimer);
  renderActivity = { highRate: false, lowRate: false };
  audioActive = false;
  lastLowRateFrame = Number.NEGATIVE_INFINITY;
  effectsNow = 0;

  s.input.destroy();
  // destroy() also stopRingtone(); clear Dock/taskbar attention explicitly.
  s.audio.destroy();
  void requestWindowAttention(null);
  s.net.close();

  canvas.classList.remove("walkable", "can-page", "can-sit", "can-read");
  ui.setChatVisible(false);
  ui.setChatUnread(0);
  renderer.setPageHover(null);
  renderer.reset();
  document.title = "Hiroba";
}
