/**
 * audio.ts — Spatial voice engine for Hiroba.
 *
 * Architecture:
 *  - One RTCPeerConnection per proximity-connected peer.
 *  - Negotiation uses the standard "perfect negotiation" pattern (MDN). The
 *    server's `initiator` flag (numerically smaller id) maps to the *impolite*
 *    peer; the other side is *polite*. Either side may begin negotiation
 *    (e.g. when it unmutes and adds a track) — collisions are resolved by the
 *    polite/impolite roles, so there is no glare even though we renegotiate
 *    lazily on first unmute. Trickle ICE flows over the `signal` relay.
 *  - Remote ICE candidates that arrive before the remote description is set are
 *    buffered and flushed afterwards (candidates-before-SRD is a real ordering
 *    case over a relayed signaling channel).
 *  - Each remote stream feeds a GainNode. Gain is updated every rAF frame by
 *    main.ts calling `updateGains(selfPos, peerPositions)` — this is the actual
 *    "spatial" part: see `spatialGain` (distance falloff, overridden by the
 *    meeting room's wall).
 *  - FR-08: initial state is MUTED. getUserMedia is deferred until the first
 *    unmute (privacy: we don't grab the mic until the user asks to talk). The
 *    local track is disabled (not removed) while muted so toggling is instant.
 *    Once no peer has been around for MIC_IDLE_RELEASE_MS the track is
 *    released (the OS "mic in use" indicator must not stay lit all day in a
 *    space nobody else is in) and re-acquired when a peer next appears.
 *  - On peer disconnect / leave we close the connection AND disconnect the Web
 *    Audio nodes so the audio graph doesn't leak.
 */

import type { BackgroundEffect, BackgroundEffectKind, CameraBackground } from "./background.js";
import { rectContains, type SignalData, type SpaceDescriptor, type VideoKind, type VideoModeData } from "./protocol.js";

/**
 * How loud `b` sounds from `a` in this space, 0..1 — the one rule for both the
 * gain nodes and the "someone's nearby" nudge (main.ts), so the ear and the
 * hint never disagree. The meeting room's wall wins over distance: inside
 * with each other → full volume however far apart; inside vs outside →
 * silence (the server tears that link down; this covers the ticks in
 * between). Otherwise gain falls off linearly to zero at nearRadius.
 */
export function spatialGain(
  space: SpaceDescriptor,
  a: { x: number; y: number },
  b: { x: number; y: number },
): number {
  const room = space.meetingRoom;
  if (room) {
    const aIn = rectContains(room, a);
    const bIn = rectContains(room, b);
    if (aIn && bIn) return 1;
    if (aIn !== bIn) return 0;
  }
  const d = Math.hypot(a.x - b.x, a.y - b.y);
  return Math.max(0, Math.min(1, 1 - d / space.nearRadius));
}

/**
 * Whether `pos` stands in a group place, where everyone is linked to everyone
 * at once: anywhere in a team space (its radii span the room — PROTOCOL.md
 * §Space configuration) or inside the lobby's meeting room. A screen share
 * started outside a call goes to the place, not just to whoever is near.
 */
export function inGroupPlace(space: SpaceDescriptor, pos: { x: number; y: number }): boolean {
  if (space.kind === "team") return true;
  return space.meetingRoom !== undefined && rectContains(space.meetingRoom, pos);
}

/**
 * Fallback ICE servers if `init()` is called without an explicit list (e.g.
 * unit tests). The real client resolves these from config.ts so a hosted build
 * can inject TURN (NFR-07); see config.getIceServers().
 */
const STUN_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
];

/**
 * Two kinds of audio link share the same WebRTC plumbing (PROTOCOL.md):
 *  - "proximity" — in-space, spatialised (gain falls off with distance), and
 *    torn down on space switch.
 *  - "page"      — cross-space 1:1 barge-in, always full-gain, and kept across
 *    space switches. While any page link is live the space audio is fully
 *    muted (product decision: page takes over, restored on hang-up).
 *
 * A single peer can hold BOTH at once (you page someone you're already near).
 * We therefore track the two memberships independently on one connection and
 * only close the underlying PC when *neither* remains — so hanging up a page
 * with a near peer falls back to proximity audio instead of going silent.
 */
export type LinkKind = "proximity" | "page";

/**
 * What a local video was started for, which fixes who it may ever reach:
 *  - "call"  — the live page links: a screen share or camera started during
 *    a call. Ends when the last call does.
 *  - "place" — everyone in the group place we stand in (see inGroupPlace): a
 *    screen share or camera started outside a call. Ends when we leave the
 *    place or a call takes over.
 * A video never moves between the two: a call's screen must not carry on to
 * the room once the call ends, nor a room's into a call.
 */
type VideoScope = "call" | "place";

/** Screen first: the one a peer that shows a single video gets when both are on. */
const VIDEO_KINDS: readonly VideoKind[] = ["screen", "camera"];

/** One of our two local videos: the screen share, or the camera. Both can be
 *  on at once, each started, sent and stopped on its own. */
interface LocalVideo {
  /** The stream every peer receives this video under. It lasts as long as the
   *  engine and holds no track: its id is what tells a peer our screen from
   *  our camera (see VideoModeData). */
  readonly tag: MediaStream;
  /** The stream and track being sent, null while this video is off. The
   *  screen's stream may carry an audio track as well; `endAudio` then ends
   *  the host's capture behind it, when that is where the audio came from. */
  live: { stream: MediaStream; track: MediaStreamTrack; endAudio: (() => void) | null } | null;
  /** What the current (or in-flight) video is for — see VideoScope. */
  scope: VideoScope;
  /** Epoch for an in-flight acquisition (same discipline as `micEpoch`), and
   *  whether one is open. Acquiring is slow and user-paced — the screen picker
   *  or a camera permission prompt can stay open for minutes — so the call, or
   *  the whole session, can end before it resolves. Anything that ends this
   *  video bumps the epoch, and a capture that lands on a stale one stops
   *  itself instead of arming an engine nobody can reach. Without this,
   *  `destroy()` cannot stop a stream that is not assigned yet, and the OS
   *  keeps recording the screen after the user left. */
  epoch: number;
  acquiring: boolean;
}

const newLocalVideo = (): LocalVideo => ({
  tag: new MediaStream(),
  live: null,
  scope: "call",
  epoch: 0,
  acquiring: false,
});

/** The camera background effect could not start; the camera keeps sending
 *  what it sent before (or, if it was off, stays off). */
export class BackgroundEffectError extends Error {}

/**
 * The host's system-audio capture for a screen share (sysaudio.ts on macOS,
 * where the picker's stream never carries audio). Asked for once per share
 * whose stream has no audio track; resolves null where the host cannot
 * capture. `stop` ends the capture; the engine calls it when the share ends.
 */
export type SystemAudioSource = () => Promise<{ track: MediaStreamTrack; stop(): void } | null>;

/** A peer's screen-share audio, played as is (see _attachRemoteScreenAudio). */
interface ScreenAudio {
  track: MediaStreamTrack;
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  /** Muted media-element sink — the same Chromium pump as PeerConn.sink. */
  sink: HTMLAudioElement;
}

// ---------------------------------------------------------------------------
// Internal per-peer state
// ---------------------------------------------------------------------------

interface PeerConn {
  id: string;
  pc: RTCPeerConnection;
  /** This peer is a proximity (in-space, spatialised) link. */
  proximity: boolean;
  /** This peer is a page (cross-space, full-gain) link. */
  page: boolean;
  /** Polite peer yields on offer collision. Impolite (server initiator) wins. */
  polite: boolean;
  // --- perfect-negotiation bookkeeping ---
  makingOffer: boolean;
  ignoreOffer: boolean;
  /** Candidates received before remoteDescription is set; flushed after. */
  pendingCandidates: RTCIceCandidateInit[];
  /** Tail of the video-sender update chain — see {@link _queueVideoUpdate}. */
  videoUpdate: Promise<void>;
  // --- Web Audio nodes for the remote stream (null until `track` fires) ---
  source: MediaStreamAudioSourceNode | null;
  gainNode: GainNode | null;
  /** Voice-activity tap on the raw (pre-gain) remote stream. */
  analyser: AnalyserNode | null;
  /**
   * Muted <audio> sink for the remote stream. On Chromium (incl. WebView2),
   * a MediaStreamAudioSourceNode created from a *remote* WebRTC stream stays
   * silent unless an HTMLMediaElement is also consuming that stream — so
   * without this, both spatial audio AND the speaking ring read silence. The
   * element is muted; actual sound still flows through the gain node.
   */
  sink: HTMLAudioElement | null;
  /** Smoothed 0..1 speech level, updated by pollLevels(). */
  level: number;
  /** Sender for our microphone on this link — see {@link _syncMicSenders}. */
  audioSender: RTCRtpSender | null;
  /** Senders carrying our screen and our camera to this peer, if any. */
  videoSenders: Record<VideoKind, RTCRtpSender | null>;
  /** Sender carrying our screen share's audio to this peer, if any. */
  screenAudioSender: RTCRtpSender | null;
  /** The peer's screen-share audio, while they send one. */
  screenAudio: ScreenAudio | null;
  /** Whether the peer said it shows a screen and a camera at once ("two-videos"),
   *  and so plays a screen's sound. One that has not gets a single video —
   *  the screen when both are on — and no screen audio. */
  twoVideos: boolean;
  /** A restart can deliver a new track under the very same stream object. */
  remoteVideoStreams: Map<string, { stream: MediaStream; track: MediaStreamTrack }>;
  /** The stream whose track arrived last — the one a peer that sends a single
   *  video means by its "video-mode". */
  latestRemoteVideo: string | null;
  /** Which of those streams is the peer's screen and which its camera: its
   *  last "video-mode" signal. */
  remoteVideoLabel: VideoModeData | null;
}

/**
 * Smoothing for voice-activity meters. Attack is fast (rings appear promptly
 * when someone starts talking); release is slow (rings fade gently rather than
 * flicker on every speech gap), which also keeps the demand-driven render loop
 * awake for a beat after speech so the fade-out is actually drawn.
 */
/** Encoder cap for screen share (bps). Without an explicit maxBitrate the
 *  engine tops out at 2.5 Mbps for anything above 960×540 (libwebrtc's
 *  GetMaxDefaultVideoBitrateKbps), so this is a raise, not a new ceiling:
 *  roughly what a 1440p–4K desktop with text needs to stay legible. The
 *  bandwidth estimator still goes lower on a weak link. */
const SCREEN_SHARE_MAX_BITRATE = 6_000_000;
/** Encoder cap for a camera sent to a group place (bps). Each peer in the
 *  place gets its own copy — nine at the 10-person space capacity — so the
 *  2.5 Mbps default would ask 22.5 Mbps of the uplink; this is plenty for a
 *  face at 640×480. */
const PLACE_CAMERA_MAX_BITRATE = 800_000;
/** Encoder cap for a screen share's audio (bps). Opus defaults to a voice
 *  rate; what a screen plays is music, lessons, videos. */
const SCREEN_AUDIO_MAX_BITRATE = 96_000;

// Preserve the old 60Hz envelope after level sampling moves to 30Hz.
const LEVEL_ATTACK = 1 - (1 - 0.6) ** 2;
const LEVEL_RELEASE = 1 - (1 - 0.12) ** 2;
/** Smoothed levels below this read as silence (ring hidden; loop may sleep). */
const ACTIVITY_FLOOR = 0.02;

/** How long the mic is kept after the last peer leaves, so someone walking
 *  past and back does not cost a re-acquire and a renegotiation. */
const MIC_IDLE_RELEASE_MS = 20_000;

/**
 * Incoming-page ringtone (dual-tone, US-ring-like). Distinct from the canvas
 * "speaking ring" visuals — this is actual audio so a callee working in another
 * app notices before the server's ~25s ring timeout.
 *
 * Cadence is snappier than a desk phone (2s/4s) so a short desktop session
 * still gets several bursts before timeout.
 */
const RING_ON_MS = 1200;
const RING_OFF_MS = 2200;
/** Classic North-American ring pair (Hz). */
const RING_FREQ_A = 440;
const RING_FREQ_B = 480;
/** Peak gain per oscillator path; dual tones sum, so keep this modest. */
const RING_GAIN = 0.09;
/** The wave chime: [frequency Hz, seconds after the first note]. Three
 *  rising notes, louder than the ringtone's bursts — it sounds once, so it
 *  has one chance to be heard. */
const WAVE_NOTES: ReadonlyArray<readonly [number, number]> = [[659.25, 0], [880, 0.13], [1174.66, 0.26]];
const WAVE_GAIN = 0.2;
const WAVE_NOTE_S = 0.5;

// ---------------------------------------------------------------------------
// AudioEngine
// ---------------------------------------------------------------------------

export class AudioEngine {
  private space: SpaceDescriptor | null = null;

  /** Local mic stream + its audio track (null until getUserMedia resolves). */
  private localStream: MediaStream | null = null;
  private localTrack: MediaStreamTrack | null = null;

  /** Whether a live call track is currently held (see `_updateMicHold`). */
  private micAcquired = false;
  private micAcquirePromise: Promise<void> | null = null;
  /** Pending release of the mic after the last peer left. */
  private micIdleTimer: ReturnType<typeof setTimeout> | null = null;

  /** Current mute state. Starts true per FR-08. */
  private muted = true;

  /** Preferred input/output device (null = system default). Persisted by ui.ts. */
  private micDeviceId: string | null = null;
  private speakerDeviceId: string | null = null;

  /**
   * Mic-preview stream for the audio-settings panel: lets the user watch the
   * input level meter and try a different device *before* ever unmuting (the
   * real call track is only acquired on first unmute, per FR-08). Unused
   * whenever a live call track already exists — the meter reads that instead.
   */
  private previewStream: MediaStream | null = null;
  private previewSource: MediaStreamAudioSourceNode | null = null;
  private previewAnalyser: AnalyserNode | null = null;

  /** Bumped on every mic-device operation; a stale in-flight getUserMedia call
   *  checks this after awaiting and discards its result if it's out of date
   *  (rapid device switching must not let an earlier call clobber a later one). */
  private micEpoch = 0;

  /** AudioContext, created lazily when the first remote stream arrives. */
  private audioCtx: AudioContext | null = null;

  /** Active peer connections keyed by peer id. */
  private peers = new Map<string, PeerConn>();

  /** Voice-activity tap on our own mic (created on first unmute). */
  private localAnalyser: AnalyserNode | null = null;
  private localLevelSource: MediaStreamAudioSourceNode | null = null;
  /** Smoothed 0..1 level of our own voice (0 while muted). */
  private selfLevelValue = 0;

  /** Reused scratch buffer for time-domain analysis (avoids per-frame alloc). */
  private sampleBuf = new Uint8Array(0);

  /** Callback to send a `signal` message to the server (set via init()). */
  private sendSignal: ((to: string, data: SignalData) => void) | null = null;

  /** Wakes the render loop when remote audio becomes available to poll. */
  private onWake: (() => void) | null = null;

  /** Tells main/UI what a remote peer's screen and camera are now, after
   *  either starts or stops. */
  private onRemoteVideo:
    | ((peerId: string, videos: Record<VideoKind, MediaStream | null>) => void)
    | null = null;

  /** Notifies main/UI when a local video (screen or camera) starts or stops. */
  private onLocalVideo: ((started: boolean) => void) | null = null;

  private readonly videos: Record<VideoKind, LocalVideo> = { screen: newLocalVideo(), camera: newLocalVideo() };
  private systemAudioSource: SystemAudioSource | null = null;

  /** What the user wants behind them on camera — see setCameraBackground. */
  private cameraBackground: CameraBackground = { kind: "none" };
  /** The raw camera while it is on. Sent as is when there is no background;
   *  otherwise only `backgroundEffect` reads it, and peers get its output. */
  private cameraSource: MediaStream | null = null;
  private backgroundEffect: BackgroundEffect | null = null;

  /** Positions from the last `updateGains`; a place share follows them. */
  private selfPos: { x: number; y: number } | null = null;
  private peerPositions: ReadonlyMap<string, { x: number; y: number }> = new Map();

  /**
   * ICE servers used for every RTCPeerConnection. Resolved from config.ts by
   * main.ts (STUN for self-host, STUN+TURN for hosted, NFR-07). Defaults to
   * public STUN so tests and any caller that omits it still work.
   */
  private iceServers: RTCIceServer[] = STUN_SERVERS;

  /**
   * Incoming page ringtone (Web Audio oscillators). Independent of any peer
   * PC — media only starts after accept. Cleared by stopRingtone() / destroy().
   */
  private ringtoneActive = false;
  private ringtoneTimer = 0;
  private ringtoneOscs: OscillatorNode[] = [];
  private ringtoneGain: GainNode | null = null;

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Call after receiving `welcome`. `iceServers` is optional: when omitted the
   * engine uses public STUN (the self-host default); main.ts passes the
   * config-resolved list so a hosted build can include TURN (NFR-07 / §7.4).
   */
  init(
    space: SpaceDescriptor,
    sendSignal: (to: string, data: SignalData) => void,
    onWake: () => void,
    iceServers?: RTCIceServer[],
    onRemoteVideo?: (peerId: string, videos: Record<VideoKind, MediaStream | null>) => void,
    onLocalVideo?: (started: boolean) => void,
  ): void {
    this.space = space;
    this.sendSignal = sendSignal;
    this.onWake = onWake;
    this.onRemoteVideo = onRemoteVideo ?? null;
    this.onLocalVideo = onLocalVideo ?? null;
    if (iceServers && iceServers.length > 0) this.iceServers = iceServers;
  }

  /** Where a screen share's sound comes from when the picker gives none. */
  setSystemAudioSource(source: SystemAudioSource | null): void {
    this.systemAudioSource = source;
  }

  /**
   * Swap the ICE list used for peer connections created from now on (TURN
   * credential refresh, NFR-07). Live connections keep the list they were
   * built with; a relay allocation is renewed with its original credential.
   */
  setIceServers(iceServers: RTCIceServer[]): void {
    if (iceServers.length > 0) this.iceServers = iceServers;
  }

  /**
   * Swap in a new space's config after `enter_space`. Proximity links from the
   * old space have already been torn down by `disconnectAllProximity`; this
   * just updates the radii used for spatial gain in the new space.
   */
  setSpace(space: SpaceDescriptor): void {
    this.space = space;
  }

  // -------------------------------------------------------------------------
  // Proximity events (from main.ts handling `proximity` server messages)
  // -------------------------------------------------------------------------

  /**
   * Open (or extend) a P2P link to a peer. `initiator` (server tie-break:
   * smaller numeric id) → we are the impolite peer. If a local track already
   * exists it is added immediately, kicking off negotiation.
   *
   * Idempotent and additive: if the peer already exists (a proximity peer
   * being paged, or the other way round) we simply turn on the requested
   * membership. The PC is shared.
   */
  async connect(peerId: string, initiator: boolean, kind: LinkKind = "proximity"): Promise<void> {
    const existing = this.peers.get(peerId);
    if (existing) {
      if (kind === "page") existing.page = true;
      else existing.proximity = true;
    } else {
      // initiator == impolite, so polite = !initiator
      this._ensurePeer(peerId, /* polite */ !initiator, kind);
      this.sendSignal?.(peerId, { kind: "two-videos" });
      // No manual offer here: adding the track (now or on unmute) triggers
      // onnegotiationneeded, which drives the offer through perfect negotiation.
    }
    // The new link may be in our video's audience — or, when a call opens,
    // end a share meant for the place around us. A call opening also takes
    // our voice off the space.
    this._syncVideoLinks();
    void this._syncMicSenders();
  }

  /** Hard-close and forget a peer regardless of membership (used on teardown). */
  disconnect(peerId: string): void {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    this._dropPeer(entry);
    void this._syncMicSenders(); // it may have been the last call
  }

  /**
   * Drop a peer's proximity membership (from `proximity.disconnect` /
   * `space_left`). If a page link to the same peer remains, the PC is kept so
   * the call continues; otherwise it is closed.
   */
  disconnectProximity(peerId: string): void {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    entry.proximity = false;
    if (!entry.page) this._dropPeer(entry);
  }

  /**
   * Drop a peer's page membership (from `page_end` / hang-up). If the peer is
   * still a proximity peer (you paged someone you were near), the PC is kept
   * and spatial audio resumes; otherwise it is closed.
   */
  endPage(peerId: string): void {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    entry.page = false;
    if (!entry.proximity) this._dropPeer(entry);
    // The last call ending ends the video shared in it, and gives our voice
    // back to the space.
    this._syncVideoLinks();
    void this._syncMicSenders();
  }

  /**
   * Drop all proximity memberships, keeping page links intact. Called on
   * `enter_space`: the old space's spatial audio ends, but a cross-space page
   * link survives the move (PROTOCOL.md §"enter_space").
   */
  disconnectAllProximity(): void {
    // A place share belongs to the space we are leaving. Ended here, not on the
    // next frame: until then the positions are the old space's, and anywhere
    // in a team space counts as the place.
    for (const kind of VIDEO_KINDS) {
      if (this.videos[kind].scope === "place") this._endVideo(kind);
    }
    for (const entry of this.peers.values()) {
      entry.proximity = false;
      if (!entry.page) this._dropPeer(entry);
    }
  }

  /** Whether any page (cross-space 1:1) link is currently live. */
  hasPage(): boolean {
    for (const entry of this.peers.values()) {
      if (entry.page) return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Incoming page ringtone (audio alert while an offer is pending)
  // -------------------------------------------------------------------------

  /**
   * Start the looping dual-tone ringtone for an incoming `page_offer`.
   * Idempotent: a second call while already ringing is a no-op (multiple
   * concurrent offers share one sound). Routes through the same AudioContext
   * as spatial voice so the user's chosen speaker device (if any) is used.
   */
  startRingtone(): void {
    if (this.ringtoneActive) return;
    this.ringtoneActive = true;
    this._scheduleRingBurst();
  }

  /** Stop the ringtone and free oscillator nodes. Safe to call when idle. */
  stopRingtone(): void {
    this.ringtoneActive = false;
    if (this.ringtoneTimer) {
      clearTimeout(this.ringtoneTimer);
      this.ringtoneTimer = 0;
    }
    this._stopRingBurst();
  }

  /** Three rising notes for an incoming wave: a greeting, over in under a
   *  second, where a call rings until it is answered. */
  playWaveChime(): void {
    const ctx = this._getAudioContext();
    if (ctx.state === "suspended") void ctx.resume();
    const now = ctx.currentTime;
    for (const [freq, at] of WAVE_NOTES) {
      const start = now + at;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(WAVE_GAIN, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + WAVE_NOTE_S);
      gain.connect(ctx.destination);
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.value = freq;
      osc.connect(gain);
      osc.start(start);
      osc.stop(start + WAVE_NOTE_S + 0.02);
    }
  }

  /** Whether the incoming-page ringtone is currently scheduled/playing. */
  get isRinging(): boolean {
    return this.ringtoneActive;
  }

  /** Schedule on → off → on… until stopRingtone(). */
  private _scheduleRingBurst(): void {
    if (!this.ringtoneActive) return;
    this._startRingBurst();
    // Bare setTimeout (not window.*) so unit tests under Node can exercise this.
    this.ringtoneTimer = setTimeout(() => {
      this._stopRingBurst();
      if (!this.ringtoneActive) return;
      this.ringtoneTimer = setTimeout(() => {
        this._scheduleRingBurst();
      }, RING_OFF_MS) as unknown as number;
    }, RING_ON_MS) as unknown as number;
  }

  private _startRingBurst(): void {
    this._stopRingBurst(); // belt-and-braces if a prior burst hung around
    const ctx = this._getAudioContext();
    if (ctx.state === "suspended") void ctx.resume();

    const now = ctx.currentTime;
    const gain = ctx.createGain();
    // Soft attack/release so each burst doesn't click.
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(RING_GAIN, now + 0.02);
    gain.connect(ctx.destination);

    const makeOsc = (freq: number): OscillatorNode => {
      const o = ctx.createOscillator();
      o.type = "sine";
      o.frequency.value = freq;
      o.connect(gain);
      o.start(now);
      return o;
    };

    this.ringtoneGain = gain;
    this.ringtoneOscs = [makeOsc(RING_FREQ_A), makeOsc(RING_FREQ_B)];
  }

  private _stopRingBurst(): void {
    for (const o of this.ringtoneOscs) {
      try {
        o.stop();
      } catch { /* already stopped */ }
      try {
        o.disconnect();
      } catch { /* already disconnected */ }
    }
    this.ringtoneOscs = [];
    if (this.ringtoneGain) {
      try {
        this.ringtoneGain.disconnect();
      } catch { /* already disconnected */ }
      this.ringtoneGain = null;
    }
  }

  // -------------------------------------------------------------------------
  // Signaling relay (from main.ts handling `signal` server messages)
  // -------------------------------------------------------------------------

  /** Process a relayed WebRTC signal from a remote peer (perfect negotiation). */
  async handleSignal(fromId: string, data: SignalData): Promise<void> {
    // Links are opened by the server alone (`proximity.connect`, `page_connect`),
    // and it relays signaling only over links it opened, so a signal always
    // follows the connect that explains it. One from a peer we hold no link
    // with is not ours to answer: an older server relays to anyone in the
    // space, and answering such an offer would hand our microphone to someone
    // out of earshot — attenuation is applied by the listener, not the sender.
    const entry = this.peers.get(fromId);
    if (!entry) {
      console.warn("[audio] signal from a peer the server never linked us with, dropped:", fromId, data.kind);
      return;
    }
    const { pc } = entry;

    try {
      if (data.kind === "offer" || data.kind === "answer") {
        const description: RTCSessionDescriptionInit = { type: data.kind, sdp: data.sdp };
        const offerCollision =
          data.kind === "offer" &&
          (entry.makingOffer || pc.signalingState !== "stable");

        entry.ignoreOffer = !entry.polite && offerCollision;
        if (entry.ignoreOffer) return; // impolite peer ignores colliding offers

        await pc.setRemoteDescription(description); // implicit rollback if polite
        await this._flushCandidates(entry);

        if (data.kind === "offer") {
          await pc.setLocalDescription(); // implicit answer
          this.sendSignal?.(fromId, { kind: "answer", sdp: pc.localDescription!.sdp });
        }
      } else if (data.kind === "candidate") {
        if (pc.remoteDescription) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
          } catch (err) {
            if (!entry.ignoreOffer) throw err; // suppress only expected races
          }
        } else {
          // Remote description not set yet — buffer and flush later.
          entry.pendingCandidates.push(data.candidate);
        }
      } else if (data.kind === "video-mode") {
        // Labels the peer's outgoing video (screen vs camera); track events
        // alone can't tell them apart. May arrive before or after the tracks.
        // It is also the only reliable notice that a video stopped: the
        // peer's `removeTrack()` leaves our receiver's track *muted*, not
        // "ended" (that fires on transceiver stop / close), so waiting for
        // the track event would pin their frozen last frame — or a black
        // rectangle — in the viewer for the rest of the call. The cached
        // streams stay put: a restart may recycle the transceiver without a
        // fresh `track` event, and the next label re-shows them.
        entry.remoteVideoLabel = data;
        this._notifyRemoteVideo(entry);
      } else if (data.kind === "two-videos") {
        entry.twoVideos = true;
        this._syncVideoSenders(entry);
      }
    } catch (err) {
      console.error("[audio] handleSignal error:", err);
    }
  }

  // -------------------------------------------------------------------------
  // Gain update (called every rAF frame from main.ts)
  // -------------------------------------------------------------------------

  /**
   * Update gain for every connected peer.
   *  - page links     → full gain (1.0), no spatialisation.
   *  - proximity links → `spatialGain` (distance, or the meeting room's wall).
   *
   * While any page link is live the space audio is fully muted (product
   * decision): page takes over the ears, and proximity gain is restored when
   * the page ends. It takes over our mouth too (`_syncMicSenders`): the space
   * hears none of the call.
   *
   * The same positions decide who a place share reaches, so this also keeps
   * our video in step with people walking in and out of the meeting room.
   */
  updateGains(
    selfPos: { x: number; y: number },
    peerPositions: ReadonlyMap<string, { x: number; y: number }>,
  ): void {
    if (!this.space) return;
    const space = this.space;
    const paging = this.hasPage();
    this.selfPos = selfPos;
    this.peerPositions = peerPositions;

    for (const [id, entry] of this.peers) {
      // A screen's sound is for whoever the sender chose; the only thing
      // between us and it is a call of our own, which takes the ears.
      if (entry.screenAudio) entry.screenAudio.gain.gain.value = this._screenAudioGain(entry);
      if (!entry.gainNode) continue;
      if (entry.page) {
        entry.gainNode.gain.value = 1; // 1:1 barge-in, always full-gain
        continue;
      }
      // Proximity link: muted entirely while a page is in progress.
      if (paging) {
        entry.gainNode.gain.value = 0;
        continue;
      }
      const pos = peerPositions.get(id);
      if (!pos) {
        entry.gainNode.gain.value = 0;
        continue;
      }
      entry.gainNode.gain.value = spatialGain(space, selfPos, pos);
    }
    this._syncVideoLinks();
  }

  // -------------------------------------------------------------------------
  // Voice-activity metering (drives speaking rings + keeps the loop awake)
  // -------------------------------------------------------------------------

  /**
   * Sample every analyser once and update the smoothed per-peer + self levels.
   * Called by the main loop at most 30 times per second. Returns `true` if
   * anyone (peers or self) is currently above the silence floor — the loop uses
   * this to decide whether it must keep animating or may go idle.
   */
  pollLevels(): boolean {
    let active = false;
    // A live page mutes the whole space (see updateGains), so proximity peers
    // are inaudible no matter how loud they are. Meter them as silent too —
    // otherwise the speaking ring would show talkers we cannot hear. Distance
    // attenuation is deliberately *not* gated this way: a faint peer is still
    // audible, and seeing who is talking over there is the point.
    const paging = this.hasPage();

    for (const entry of this.peers.values()) {
      const audible = entry.page || !paging;
      const raw = entry.analyser && audible ? this._rms(entry.analyser) : 0;
      entry.level = smoothLevel(entry.level, raw);
      if (entry.level > ACTIVITY_FLOOR) active = true;
    }

    // Self level is only meaningful while live (unmuted): a disabled track
    // reads as silence anyway, but short-circuiting avoids the FFT read.
    const rawSelf = this.localAnalyser && !this.muted ? this._rms(this.localAnalyser) : 0;
    this.selfLevelValue = smoothLevel(this.selfLevelValue, rawSelf);
    if (this.selfLevelValue > ACTIVITY_FLOOR) active = true;

    return active;
  }

  /** Smoothed 0..1 speaking level for a peer (0 if unknown). */
  getLevel(id: string): number {
    const v = this.peers.get(id)?.level ?? 0;
    return v > ACTIVITY_FLOOR ? v : 0;
  }

  /** Smoothed 0..1 speaking level for self (0 while muted). */
  get selfLevel(): number {
    return this.selfLevelValue > ACTIVITY_FLOOR ? this.selfLevelValue : 0;
  }

  /** Root-mean-square of an analyser's time-domain frame, normalized to ~0..1. */
  private _rms(analyser: AnalyserNode): number {
    const n = analyser.fftSize;
    if (this.sampleBuf.length !== n) this.sampleBuf = new Uint8Array(n);
    const buf = this.sampleBuf;
    analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = (buf[i] - 128) / 128; // -1..1
      sum += v * v;
    }
    const rms = Math.sqrt(sum / n);
    // Speech RMS rarely exceeds ~0.3; scale so normal talking lands near 1.
    return Math.min(1, rms * 3.3);
  }

  // -------------------------------------------------------------------------
  // Mute toggle (called from ui.ts)
  // -------------------------------------------------------------------------

  /**
   * Toggle mute. First unmute lazily acquires the mic and adds the track to all
   * peers (which triggers renegotiation via onnegotiationneeded).
   * Returns the new muted state.
   */
  async toggleMute(): Promise<boolean> {
    this.muted = !this.muted;

    // The mic toggle is a user gesture — a good moment to resume an
    // AudioContext that a browser autoplay policy may have left suspended
    // (it can be created earlier, when the first remote stream arrives, with
    // no gesture). Without this, remote audio can stay silent.
    if (this.audioCtx && this.audioCtx.state === "suspended") {
      void this.audioCtx.resume();
    }

    if (!this.muted && !this.micAcquired) {
      try {
        await this._ensureMic();
      } catch (err) {
        // Back to muted. An acquisition overtaken by a device switch or a
        // teardown is nothing to report; one that failed (denied, no device)
        // is the caller's to explain — a press that does nothing explains nothing.
        this.muted = true;
        if (err instanceof DOMException && err.name === "AbortError") return this.muted;
        throw err;
      }
    }

    if (this.localTrack) {
      this.localTrack.enabled = !this.muted;
    }
    this._updateMicHold();
    return this.muted;
  }

  /** Current mute state (for initializing the UI without toggling). */
  get isMuted(): boolean {
    return this.muted;
  }

  /** Currently selected input/output device (null = system default). */
  get micDevice(): string | null {
    return this.micDeviceId;
  }
  get speakerDevice(): string | null {
    return this.speakerDeviceId;
  }

  // -------------------------------------------------------------------------
  // Device selection (audio-settings panel)
  // -------------------------------------------------------------------------

  /** List available input/output devices. Labels are blank until the browser
   *  has granted mic permission at least once (FR-08: we don't request it
   *  just to populate this list — a preview or a real unmute grants it). */
  async listDevices(): Promise<{ inputs: MediaDeviceInfo[]; outputs: MediaDeviceInfo[] }> {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return {
      inputs: devices.filter((d) => d.kind === "audioinput"),
      outputs: devices.filter((d) => d.kind === "audiooutput"),
    };
  }

  /**
   * Select an input device. If a call track already exists, swaps it live via
   * `replaceTrack` on every peer (no renegotiation needed). Otherwise, if a
   * mic preview is running, restarts it on the new device so the settings
   * panel's level meter reflects the choice immediately.
   */
  async setMicDevice(deviceId: string | null): Promise<void> {
    const previous = this.micDeviceId;
    this.micDeviceId = deviceId;
    try {
      if (this.micAcquired) await this._reacquireMic();
      // Independent of the call track: if the settings panel has a preview
      // running (i.e. we're muted or never unmuted), restart it on the new
      // device too, so the meter reflects the choice immediately.
      if (this.previewStream) await this.startMicPreview(deviceId);
    } catch (err) {
      this.micDeviceId = previous; // swap failed — don't strand the preference
      throw err;
    }
  }

  /**
   * Select an output device for all remote audio. Every peer's spatial gain
   * feeds the same AudioContext destination (see `_attachRemoteAudioStream`),
   * so retargeting the whole context covers every peer at once. Requires
   * `AudioContext.setSinkId` (Chromium; not yet in WebKit) — a no-op silently
   * falls back to the system default elsewhere.
   */
  async setSpeakerDevice(deviceId: string | null): Promise<void> {
    this.speakerDeviceId = deviceId;
    await this._applySpeakerDevice();
  }

  private async _applySpeakerDevice(): Promise<void> {
    if (!this.audioCtx) return;
    const ctx = this.audioCtx as AudioContext & { setSinkId?: (id: string) => Promise<void> };
    if (typeof ctx.setSinkId !== "function") return;
    try {
      await ctx.setSinkId(this.speakerDeviceId ?? "");
    } catch (err) {
      console.error("[audio] setSinkId failed:", err);
    }
  }

  /**
   * Start (or restart) a standalone mic-preview stream for the settings
   * panel's level meter. No-op while *live and unmuted* (`getMicLevel` reads
   * the real call level instead) — but while muted, even with a call track
   * already acquired, the call track is disabled and silent, so a separate
   * preview stream is how the user tests a device without unmuting.
   */
  async startMicPreview(deviceId?: string | null): Promise<void> {
    if (this.micAcquired && !this.muted) return;
    this.stopMicPreview();
    const epoch = ++this.micEpoch;
    const id = deviceId !== undefined ? deviceId : this.micDeviceId;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: id ? { deviceId: { exact: id } } : true,
      video: false,
    });
    if (epoch !== this.micEpoch) {
      // Superseded by a newer device switch (or stopMicPreview/destroy) while
      // this getUserMedia call was in flight — discard, don't clobber.
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    const ctx = this._getAudioContext();
    if (ctx.state === "suspended") void ctx.resume(); // opening the panel is a gesture
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.3;
    source.connect(analyser);
    this.previewStream = stream;
    this.previewSource = source;
    this.previewAnalyser = analyser;
  }

  /** Stop the mic-preview stream, if any (call when the settings panel closes). */
  stopMicPreview(): void {
    this.micEpoch++; // invalidate any in-flight startMicPreview/_reacquireMic call
    try {
      this.previewSource?.disconnect();
    } catch { /* already disconnected */ }
    try {
      this.previewAnalyser?.disconnect();
    } catch { /* already disconnected */ }
    this.previewSource = null;
    this.previewAnalyser = null;
    if (this.previewStream) {
      this.previewStream.getTracks().forEach((t) => t.stop());
      this.previewStream = null;
    }
  }

  /** Instantaneous 0..1 input level, for the settings panel's meter — live
   *  call level while unmuted, preview level otherwise, 0 if neither is active. */
  getMicLevel(): number {
    if (this.micAcquired && !this.muted) return this.selfLevelValue;
    if (this.previewAnalyser) return this._rms(this.previewAnalyser);
    return 0;
  }

  /** Whether our local screen-share track is currently being sent. */
  get isScreenSharing(): boolean {
    return this.videos.screen.live !== null;
  }

  /** Whether our local camera track is currently being sent. */
  get isCameraOn(): boolean {
    return this.videos.camera.live !== null;
  }

  /** Local display stream for self-preview while sharing. */
  get screenShareStream(): MediaStream | null {
    return this.videos.screen.live?.stream ?? null;
  }

  /** Local camera stream for self-preview while the camera is on. */
  get cameraStream(): MediaStream | null {
    return this.videos.camera.live?.stream ?? null;
  }

  /**
   * Start sharing the user's screen/window: to the call while one is live,
   * otherwise to the group place we stand in (see VideoScope). The browser
   * picker must be launched from a user gesture, so UI calls this directly
   * from the share button. Adding/removing the video track relies on the same
   * perfect-negotiation path as mic changes. The camera, if on, stays on.
   */
  async startScreenShare(): Promise<void> {
    if (this.isScreenSharing) return;
    const epoch = this._beginVideoAcquire("screen");
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        // Chromium's picker offers the system's (or a tab's) audio with the
        // screen, minus what this page plays: the people watching must not
        // hear themselves back. WebKit returns video only; the host's capture
        // fills in below.
        audio: { restrictOwnAudio: true } as MediaTrackConstraints,
        systemAudio: "include",
      } as DisplayMediaStreamOptions);
      if (this._acquireIsStale("screen", epoch, stream)) return;
      const [track] = stream.getVideoTracks();
      if (!track) {
        stream.getTracks().forEach((t) => t.stop());
        throw new Error("no video track from getDisplayMedia");
      }
      // Tell the encoder this is static, text-heavy content: keep resolution
      // and drop frame rate under pressure instead of blurring the picture.
      track.contentHint = "detail";
      try {
        await this._awaitFirstFrame(stream);
      } catch (err) {
        stream.getTracks().forEach((t) => t.stop());
        throw err;
      }
      if (this._acquireIsStale("screen", epoch, stream)) return;
      let endAudio: (() => void) | null = null;
      if (stream.getAudioTracks().length === 0 && this.systemAudioSource) {
        const capture = await this.systemAudioSource();
        // The OS can end the capture while the host is asked (the menu bar's
        // "stop sharing"): its `ended` fired before anyone listened for it,
        // and a share of a dead picture with live sound must not start.
        if (this._acquireIsStale("screen", epoch, stream) || track.readyState === "ended") {
          capture?.stop();
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        if (capture) {
          stream.addTrack(capture.track);
          endAudio = capture.stop;
        }
      }
      this._startVideo("screen", stream, track, endAudio);
      track.addEventListener("ended", () => this.stopScreenShare(), { once: true });
    } finally {
      this._finishVideoAcquire("screen", epoch);
    }
  }

  /** Open an acquisition window for `kind`, for the call if one is live and
   *  otherwise for the place we stand in; any earlier one goes stale. */
  private _beginVideoAcquire(kind: VideoKind): number {
    const video = this.videos[kind];
    video.acquiring = true;
    video.scope = this.hasPage() ? "call" : "place";
    return ++video.epoch;
  }

  /** Close the window opened at `epoch`, unless a later one replaced it. */
  private _finishVideoAcquire(kind: VideoKind, epoch: number): void {
    const video = this.videos[kind];
    if (video.epoch === epoch) video.acquiring = false;
  }

  /**
   * Whether the acquisition that started at `epoch` has been superseded — the
   * call ended, the session was torn down, or the user stopped this video
   * while the picker/prompt was open. Stops `stream` on the way out: nothing
   * else holds a reference to it, so this is the only chance to release the
   * camera light or the OS screen-recording indicator.
   */
  private _acquireIsStale(kind: VideoKind, epoch: number, stream: MediaStream): boolean {
    if (this.videos[kind].epoch === epoch) return false;
    stream.getTracks().forEach((t) => t.stop());
    return true;
  }

  /** Invalidate an in-flight acquisition of `kind`. */
  private _cancelVideoAcquire(kind: VideoKind): void {
    const video = this.videos[kind];
    if (!video.acquiring) return;
    video.acquiring = false;
    video.epoch++;
  }

  /**
   * Resolve once `stream` presents its first video frame; reject on timeout.
   * A capture can be "live" yet frameless (e.g. an OS permission revoked
   * behind the picker's back) — without this check the peer receives an empty
   * rectangle and nothing anywhere reports an error. Engines without
   * requestVideoFrameCallback skip the check.
   */
  private _awaitFirstFrame(stream: MediaStream, timeoutMs = 4000): Promise<void> {
    const probe = document.createElement("video");
    if (typeof probe.requestVideoFrameCallback !== "function") return Promise.resolve();
    probe.muted = true;
    probe.playsInline = true;
    probe.srcObject = stream;
    return new Promise((resolve, reject) => {
      const done = (err?: Error) => {
        window.clearTimeout(timer);
        probe.pause();
        probe.srcObject = null;
        err ? reject(err) : resolve();
      };
      const timer = window.setTimeout(
        () => done(new Error("screen capture produced no frames")),
        timeoutMs,
      );
      probe.requestVideoFrameCallback(() => done());
      void probe.play().catch(() => {
        /* Muted inline playback shouldn't be blocked; the timeout covers it if so. */
      });
    });
  }

  /** Stop local screen sharing and renegotiate every live peer connection.
   *  Also cancels a share that is still in the picker — the caller (hang-up,
   *  last page ending) means "no screen share", and by then the engine may
   *  have no way to reach the capture once it lands. */
  stopScreenShare(): void {
    this._endVideo("screen");
  }

  /**
   * Start sending the user's camera: to the call while one is live, otherwise
   * to the group place we stand in (see VideoScope) — the same rule as
   * screen share, which stays on if it is. Same perfect-negotiation
   * renegotiation path as mic and screen-share changes. With a background chosen, the
   * effect is in place before the first frame leaves — the raw room is never
   * sent — and if it cannot start, neither does the camera
   * (BackgroundEffectError).
   */
  async startCamera(): Promise<void> {
    if (this.isCameraOn) return;
    const epoch = this._beginVideoAcquire("camera");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: true,
        audio: false,
      });
      if (this._acquireIsStale("camera", epoch, stream)) return;
      const [track] = stream.getVideoTracks();
      if (!track) {
        stream.getTracks().forEach((t) => t.stop());
        throw new Error("no video track from getUserMedia");
      }
      const background = this.cameraBackground;
      let effect: BackgroundEffect | null = null;
      if (background.kind !== "none") {
        try {
          effect = await this._createBackgroundEffect(stream, background);
        } catch (err) {
          stream.getTracks().forEach((t) => t.stop());
          throw err;
        }
        if (this.videos.camera.epoch !== epoch) {
          effect.stop();
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
      }
      this.cameraSource = stream;
      this.backgroundEffect = effect;
      this._startVideo("camera", effect?.stream ?? stream, effect?.track ?? track);
      track.addEventListener("ended", () => this.stopCamera(), { once: true });
      // Picked while the camera was starting.
      if (this.cameraBackground !== background) await this._applyCameraBackground();
    } finally {
      this._finishVideoAcquire("camera", epoch);
    }
  }

  /**
   * Choose what goes behind the user on camera: at once on a live camera, and
   * on every later start. Rejects with BackgroundEffectError when the effect
   * cannot start; a live camera then keeps sending what it sent before.
   */
  async setCameraBackground(background: CameraBackground): Promise<void> {
    this.cameraBackground = background;
    await this._applyCameraBackground();
  }

  /** Bring the live camera in line with `cameraBackground`. */
  private async _applyCameraBackground(): Promise<void> {
    const source = this.cameraSource;
    if (!source) return;
    const background = this.cameraBackground;
    if (background.kind === "none") {
      if (this.backgroundEffect) this._swapCameraEffect(null);
      return;
    }
    if (this.backgroundEffect) {
      this.backgroundEffect.setBackground(background);
      return;
    }
    const effect = await this._createBackgroundEffect(source, background);
    // Superseded while the model loaded: the camera went off, or a later pick
    // (which runs this too) won.
    if (this.cameraSource !== source || this.cameraBackground !== background || this.backgroundEffect) {
      effect.stop();
      return;
    }
    this._swapCameraEffect(effect);
  }

  /** Load the effect module (first use only) and start `background` on `source`. */
  private async _createBackgroundEffect(
    source: MediaStream,
    background: BackgroundEffectKind,
  ): Promise<BackgroundEffect> {
    try {
      const { BackgroundEffect } = await import("./background.js");
      const effect: BackgroundEffect = await BackgroundEffect.create(source, background, (err) => {
        console.error("[audio] background effect failed:", err);
        // It has stopped; its last frame must not stay frozen on the other end.
        if (this.backgroundEffect === effect) this.stopCamera();
      });
      return effect;
    } catch (err) {
      console.error("[audio] background effect could not start:", err);
      throw new BackgroundEffectError(String(err));
    }
  }

  /** Send `effect`'s output — or the raw camera, if null — in place of what
   *  the camera sends now, then stop the effect it replaces. */
  private _swapCameraEffect(effect: BackgroundEffect | null): void {
    const source = this.cameraSource!;
    const previous = this.backgroundEffect;
    this.backgroundEffect = effect;
    this._startVideo("camera", effect?.stream ?? source, effect?.track ?? source.getVideoTracks()[0]);
    previous?.stop();
  }

  /** Stop the raw camera and any background effect on it. */
  private _releaseCamera(): void {
    this.backgroundEffect?.stop();
    this.backgroundEffect = null;
    this.cameraSource?.getTracks().forEach((t) => t.stop());
    this.cameraSource = null;
  }

  /** Stop the local camera and renegotiate every live peer connection.
   *  Cancels an in-flight acquisition too — see {@link stopScreenShare}. */
  stopCamera(): void {
    this._endVideo("camera");
  }

  /**
   * Make a newly-acquired track/stream the live `kind` video and push it to
   * its audience (see _videoAudience). A peer that already holds a sender for
   * this kind — a camera whose background changed — gets the new track swapped
   * in place via `replaceTrack`: no renegotiation, and nothing to relabel.
   */
  private _startVideo(
    kind: VideoKind,
    stream: MediaStream,
    track: MediaStreamTrack,
    endAudio: (() => void) | null = null,
  ): void {
    const video = this.videos[kind];
    const previousTrack = video.live?.track;
    video.live = { stream, track, endAudio };

    for (const entry of this.peers.values()) {
      const sender = entry.videoSenders[kind];
      if (!sender) continue;
      this._queueVideoUpdate(entry, async () => {
        if (entry.videoSenders[kind] !== sender || video.live?.track !== track) return;
        await sender.replaceTrack(track);
        if (entry.videoSenders[kind] !== sender || video.live?.track !== track) return;
        await this._applyVideoEncoding(sender, kind);
      });
    }

    // A background swap keeps the raw camera running under the new track.
    if (
      previousTrack &&
      previousTrack !== track &&
      previousTrack.readyState !== "ended" &&
      !this.cameraSource?.getTracks().includes(previousTrack)
    ) {
      previousTrack.stop();
    }
    this.onLocalVideo?.(true);
    // Adds a sender for everyone in the audience who has none yet.
    this._syncVideoLinks();
  }

  /** End the `kind` video, live or still being acquired. */
  private _endVideo(kind: VideoKind): void {
    this._cancelVideoAcquire(kind);
    const video = this.videos[kind];
    const live = video.live;
    if (!live) return;
    video.live = null;
    for (const entry of this.peers.values()) this._syncVideoSenders(entry);

    live.endAudio?.();
    for (const t of new Set([live.track, ...live.stream.getTracks()])) {
      if (t.readyState !== "ended") t.stop();
    }
    if (kind === "camera") this._releaseCamera();
    this.onLocalVideo?.(false);
  }

  /**
   * Whether a local video started for `scope` should reach this peer: a
   * call's video goes to call peers only, a place share to every proximity
   * peer standing in the same group place as us.
   */
  private _videoAudience(entry: PeerConn, scope: VideoScope): boolean {
    if (scope === "call") return entry.page;
    const pos = this.peerPositions.get(entry.id);
    return entry.proximity && pos !== undefined && this._inPlace() && inGroupPlace(this.space!, pos);
  }

  /** Whether we stand in a group place, as of the last `updateGains`. */
  private _inPlace(): boolean {
    return this.space !== null && this.selfPos !== null && inGroupPlace(this.space, this.selfPos);
  }

  /**
   * Bring every link's video in line with its audience, after anything that
   * can change it: a link opening or a call ending, local video starting, or
   * someone moving. First ends a video whose reason is gone — a call's when
   * the last call ends, a place share when we leave the place or a call takes
   * over — so it never falls through to whoever happens to be around.
   */
  private _syncVideoLinks(): void {
    const paging = this.hasPage();
    for (const kind of VIDEO_KINDS) {
      if (this.videos[kind].scope === "call" ? !paging : paging || !this._inPlace()) this._endVideo(kind);
    }
    for (const entry of this.peers.values()) this._syncVideoSenders(entry);
  }

  /**
   * Give this peer a sender for each live video it is in the audience of, and
   * take away the rest — then tell it which is which. A peer that shows a
   * single video (see PeerConn.twoVideos) gets the first of them only.
   */
  private _syncVideoSenders(entry: PeerConn): void {
    const wanted = VIDEO_KINDS.filter((kind) => {
      const video = this.videos[kind];
      return video.live !== null && this._videoAudience(entry, video.scope);
    });
    if (!entry.twoVideos) wanted.splice(1);
    let changed = false;
    for (const kind of VIDEO_KINDS) {
      const done = wanted.includes(kind) ? this._addVideoTrack(entry, kind) : this._removeVideoTrack(entry, kind);
      changed ||= done;
    }
    this._syncScreenAudioSender(entry);
    if (!changed) return;
    const tag = (kind: VideoKind): string | null => (entry.videoSenders[kind] ? this.videos[kind].tag.id : null);
    this.sendSignal?.(entry.id, {
      kind: "video-mode",
      mode: VIDEO_KINDS.find((kind) => entry.videoSenders[kind]) ?? null,
      streams: { screen: tag("screen"), camera: tag("camera") },
    });
  }

  /**
   * Whether any P2P audio connection currently exists (i.e. someone is within
   * talking range). The loop uses this to keep a cheap voice poll alive while
   * clustered, and to sleep fully when alone or everyone is out of range — a
   * silent, connectionless plaza costs nothing.
   */
  hasConnections(): boolean {
    return this.peers.size > 0;
  }

  // -------------------------------------------------------------------------
  // Full teardown (on leave)
  // -------------------------------------------------------------------------

  destroy(): void {
    this.stopRingtone();
    for (const entry of this.peers.values()) this._closePeer(entry);
    this.peers.clear();
    this.stopMicPreview();
    this._cancelMicIdleRelease();
    this._releaseMic();
    // Ending cancels too: a capture still in the picker is not live yet, so
    // nothing here can reach it — it must stop itself when it lands, or the
    // OS keeps recording after the user has left.
    for (const kind of VIDEO_KINDS) this._endVideo(kind);

    if (this.audioCtx && this.audioCtx.state !== "closed") {
      void this.audioCtx.close();
    }
    this.audioCtx = null;

    this.micAcquirePromise = null;
    this.muted = true;
    this.space = null;
    this.sendSignal = null;
    this.onWake = null;
    this.onRemoteVideo = null;
    this.onLocalVideo = null;
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /** Create (or return existing) peer connection with all handlers wired. */
  private _ensurePeer(peerId: string, polite: boolean, kind: LinkKind): PeerConn {
    const existing = this.peers.get(peerId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const entry: PeerConn = {
      id: peerId,
      pc,
      proximity: kind === "proximity",
      page: kind === "page",
      polite,
      makingOffer: false,
      ignoreOffer: false,
      pendingCandidates: [],
      videoUpdate: Promise.resolve(),
      source: null,
      gainNode: null,
      analyser: null,
      sink: null,
      level: 0,
      audioSender: null,
      videoSenders: { screen: null, camera: null },
      screenAudioSender: null,
      screenAudio: null,
      twoVideos: false,
      remoteVideoStreams: new Map(),
      latestRemoteVideo: null,
      remoteVideoLabel: null,
    };
    this.peers.set(peerId, entry);
    this._updateMicHold();

    // Trickle our local ICE candidates to the peer.
    pc.addEventListener("icecandidate", (ev) => {
      if (!ev.candidate) return; // null = end-of-candidates
      this.sendSignal?.(peerId, {
        kind: "candidate",
        candidate: {
          candidate: ev.candidate.candidate,
          sdpMid: ev.candidate.sdpMid,
          sdpMLineIndex: ev.candidate.sdpMLineIndex,
        },
      });
    });

    // Perfect-negotiation: whenever (re)negotiation is needed, make an offer.
    pc.addEventListener("negotiationneeded", () => {
      void (async () => {
        try {
          entry.makingOffer = true;
          await pc.setLocalDescription(); // implicit createOffer
          this.sendSignal?.(peerId, { kind: "offer", sdp: pc.localDescription!.sdp });
        } catch (err) {
          console.error("[audio] negotiationneeded error:", err);
        } finally {
          entry.makingOffer = false;
        }
      })();
    });

    // Remote audio/video arrives here. We always addTrack WITH a stream, so
    // ev.streams[0] is reliably populated for both mic and screen share.
    // Video is taken from any link: the sender decides who it reaches (a call,
    // or a place share), and main.ts decides which one is shown.
    pc.addEventListener("track", (ev) => {
      const stream = ev.streams[0] ?? new MediaStream([ev.track]);
      if (ev.track.kind === "audio" || !ev.track.kind) {
        // A screen's audio comes under the screen's stream, the one its video
        // arrived under (added first, so the stream already holds it) and the
        // one the peer's label names; a voice comes under a stream of its own.
        const screen =
          stream.getVideoTracks().length > 0 || entry.remoteVideoLabel?.streams?.screen === stream.id;
        if (screen) this._attachRemoteScreenAudio(entry, ev.track);
        else this._attachRemoteAudioStream(entry, stream);
      } else if (ev.track.kind === "video") {
        this._attachRemoteVideoStream(entry, stream, ev.track);
      }
    });

    // The mic, if we hold one, goes on in `connect` (`_syncMicSenders`): only
    // once the link's membership is known is it known whether the peer may
    // hear us.
    return entry;
  }

  /**
   * Point every peer's microphone sender at what that peer may hear: our mic,
   * or — while a call is live and the peer is not in it — nothing. A call
   * takes over our mouth as it takes over our ears (`updateGains`): the space
   * keeps its links, so our voice is back the moment the call ends, but hears
   * none of the call meanwhile. A peer without a sender gets one (its first
   * track negotiates it in); otherwise the swap is a `replaceTrack`, which
   * needs no renegotiation. Resolves once every swap has landed.
   */
  private _syncMicSenders(): Promise<void> {
    const track = this.localTrack;
    const stream = this.localStream;
    if (!track || !stream) return Promise.resolve();
    const paging = this.hasPage();
    const swaps: Promise<void>[] = [];
    for (const entry of this.peers.values()) {
      const want = paging && !entry.page ? null : track;
      try {
        // addTrack then replaceTrack(null) in the same task: the null is
        // queued ahead of the negotiation the add triggers, so not one packet
        // of the live track reaches a peer outside the call.
        entry.audioSender ??= entry.pc.addTrack(track, stream);
        if (entry.audioSender.track !== want) {
          swaps.push(
            entry.audioSender.replaceTrack(want).catch((err) => {
              console.error("[audio] replaceTrack error:", err);
            }),
          );
        }
      } catch (err) {
        console.error("[audio] addTrack error:", err);
      }
    }
    return Promise.all(swaps).then(() => undefined);
  }

  /** Start sending the live `kind` video to this peer. Returns whether a
   *  sender was added. */
  private _addVideoTrack(entry: PeerConn, kind: VideoKind): boolean {
    const video = this.videos[kind];
    if (!video.live || entry.videoSenders[kind]) return false;
    const { track } = video.live;
    try {
      const sender = entry.pc.addTrack(track, video.tag);
      entry.videoSenders[kind] = sender;
      this._preferVideoCodecs(entry, sender);
      this._queueVideoUpdate(entry, async () => {
        if (entry.videoSenders[kind] !== sender || video.live?.track !== track) return;
        await this._applyVideoEncoding(sender, kind);
      });
      return true;
    } catch (err) {
      console.error("[audio] add video track error:", err);
      return false;
    }
  }

  /**
   * Run a change to a peer's video sender after whatever change is already in
   * flight for it. replaceTrack and setParameters are both async and neither
   * queues: two quick background changes would otherwise let the older call
   * finish last (the new track with stale encoder settings) or fail
   * setParameters' transaction check outright. Each update re-checks
   * that its sender and track are still current before touching anything, so
   * a superseded switch is dropped rather than replayed.
   */
  private _queueVideoUpdate(entry: PeerConn, update: () => Promise<void>): void {
    entry.videoUpdate = entry.videoUpdate.then(update).catch((err) => {
      console.error("[audio] video sender update error:", err);
    });
  }

  /**
   * Prefer VP9, then AV1, for our outgoing video. Both have a screen-content
   * mode that keeps text crisp; the engine default often lands on VP8, which
   * smears fine detail at any bitrate. Takes effect at the next negotiation,
   * which addTrack triggers anyway.
   */
  private _preferVideoCodecs(entry: PeerConn, sender: RTCRtpSender): void {
    const transceiver = entry.pc.getTransceivers().find((t) => t.sender === sender);
    const capabilities = RTCRtpSender.getCapabilities("video");
    if (!transceiver || !capabilities) return;
    const rank = (c: RTCRtpCodec): number =>
      c.mimeType === "video/VP9" ? 0 : c.mimeType === "video/AV1" ? 1 : 2;
    transceiver.setCodecPreferences([...capabilities.codecs].sort((a, b) => rank(a) - rank(b)));
  }

  /**
   * Tune the sender's encoder for the video it carries. Engine defaults
   * are sized for camera video: a Retina/4K screen at that bitrate is soft
   * even on a good link, and under congestion the encoder shrinks the picture
   * first. For screen share we raise the cap and ask it to sacrifice frame
   * rate before resolution; camera goes back to balanced defaults, capped
   * when it fans out to a group place.
   */
  private async _applyVideoEncoding(sender: RTCRtpSender, kind: VideoKind): Promise<void> {
    const params = sender.getParameters();
    const screen = kind === "screen";
    for (const encoding of params.encodings) {
      encoding.maxBitrate = screen
        ? SCREEN_SHARE_MAX_BITRATE
        : this.videos.camera.scope === "place"
          ? PLACE_CAMERA_MAX_BITRATE
          : undefined;
    }
    params.degradationPreference = screen ? "maintain-resolution" : "balanced";
    try {
      await sender.setParameters(params);
    } catch (err) {
      console.error("[audio] setParameters (video) error:", err);
    }
  }

  /**
   * Send the screen's audio to this peer alongside its screen video, under
   * the same stream, while the share has one; take it away with the video.
   * Only to a peer of this generation (it said "two-videos"): an older one
   * takes the first audio track it gets for the voice and keeps it as the
   * only one, so a screen's sound would leave it deaf to our microphone.
   */
  private _syncScreenAudioSender(entry: PeerConn): void {
    const screen = this.videos.screen;
    const track =
      entry.twoVideos && entry.videoSenders.screen ? (screen.live?.stream.getAudioTracks()[0] ?? null) : null;
    if (track && !entry.screenAudioSender) {
      try {
        const sender = entry.pc.addTrack(track, screen.tag);
        entry.screenAudioSender = sender;
        void this._applyScreenAudioEncoding(sender);
      } catch (err) {
        console.error("[audio] add screen audio track error:", err);
      }
    } else if (!track && entry.screenAudioSender) {
      try {
        entry.pc.removeTrack(entry.screenAudioSender);
      } catch {
        /* PC may already be closed. */
      }
      entry.screenAudioSender = null;
    }
  }

  /** Raise the Opus cap for a screen's audio (see SCREEN_AUDIO_MAX_BITRATE). */
  private async _applyScreenAudioEncoding(sender: RTCRtpSender): Promise<void> {
    const params = sender.getParameters();
    for (const encoding of params.encodings) encoding.maxBitrate = SCREEN_AUDIO_MAX_BITRATE;
    try {
      await sender.setParameters(params);
    } catch (err) {
      console.error("[audio] setParameters (screen audio) error:", err);
    }
  }

  /** Stop sending the `kind` video to this peer. Returns whether a sender
   *  was removed. */
  private _removeVideoTrack(entry: PeerConn, kind: VideoKind): boolean {
    const sender = entry.videoSenders[kind];
    if (!sender) return false;
    try {
      entry.pc.removeTrack(sender);
    } catch {
      /* PC may already be closed. */
    }
    entry.videoSenders[kind] = null;
    return true;
  }

  /** Add any buffered ICE candidates now that the remote description is set. */
  private async _flushCandidates(entry: PeerConn): Promise<void> {
    if (entry.pendingCandidates.length === 0) return;
    const pending = entry.pendingCandidates;
    entry.pendingCandidates = [];
    for (const cand of pending) {
      try {
        await entry.pc.addIceCandidate(new RTCIceCandidate(cand));
      } catch (err) {
        console.warn("[audio] flush candidate failed:", err);
      }
    }
  }

  /** Attach a remote audio MediaStream to a GainNode in the AudioContext. */
  private _attachRemoteAudioStream(entry: PeerConn, stream: MediaStream): void {
    // Renegotiation can fire `track` again for an existing connection; only
    // build the audio graph once per peer.
    if (entry.gainNode) return;

    const ctx = this._getAudioContext();
    const source = ctx.createMediaStreamSource(stream);
    const gain = ctx.createGain();
    gain.gain.value = 0; // start silent; updateGains sets it each frame
    source.connect(gain);
    gain.connect(ctx.destination);

    // Voice-activity tap on the *raw* stream (pre-gain) so the speaking ring
    // reflects whether the peer is actually talking, independent of how far
    // away they are. This is a side branch — an analyser produces no sound, so
    // it never reaches the destination and cannot affect what we hear.
    // Because it is pre-gain, a fully muted peer would still meter as loud;
    // pollLevels gates that case explicitly.
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.3;
    source.connect(analyser);

    // Muted media-element sink: forces Chromium to pump the remote track into
    // the Web Audio graph (see PeerConn.sink). Kept muted so we don't bypass
    // the spatial gain; output is via `gain → destination` above.
    const sink = new Audio();
    sink.srcObject = stream;
    sink.muted = true;
    sink.autoplay = true;
    void sink.play().catch(() => {
      /* autoplay may reject before a gesture; the gain path still produces
         sound, and a later unmute click resumes everything. */
    });

    entry.source = source;
    entry.gainNode = gain;
    entry.analyser = analyser;
    entry.sink = sink;

    // Remote voice is now flowing and pollable — make sure the render loop is
    // awake to meter it and animate the speaking ring, even if it had gone idle
    // while this peer was silently connecting.
    this.onWake?.();
  }

  /**
   * Play a peer's screen-share audio as it is. No spatialisation: the sender
   * already limited it to the call or the room, so whoever receives it is
   * meant to hear it — except, as with voices, the room's while we are in a
   * call (`_screenAudioGain`). No analyser either: a screen gets no speaking
   * ring. One per peer: a new share's track replaces the last one's.
   */
  private _attachRemoteScreenAudio(entry: PeerConn, track: MediaStreamTrack): void {
    if (entry.screenAudio?.track === track) return;
    this._detachRemoteScreenAudio(entry);

    const ctx = this._getAudioContext();
    const stream = new MediaStream([track]);
    const source = ctx.createMediaStreamSource(stream);
    const gain = ctx.createGain();
    gain.gain.value = this._screenAudioGain(entry);
    source.connect(gain);
    gain.connect(ctx.destination);
    const sink = new Audio();
    sink.srcObject = stream;
    sink.muted = true;
    sink.autoplay = true;
    void sink.play().catch(() => {
      /* As for the voice sink: the gain path still plays; a gesture resumes. */
    });
    entry.screenAudio = { track, source, gain, sink };
    track.addEventListener(
      "ended",
      () => {
        if (entry.screenAudio?.track === track) this._detachRemoteScreenAudio(entry);
      },
      { once: true },
    );
  }

  private _detachRemoteScreenAudio(entry: PeerConn): void {
    const screen = entry.screenAudio;
    if (!screen) return;
    try {
      screen.source.disconnect();
    } catch { /* already disconnected */ }
    try {
      screen.gain.disconnect();
    } catch { /* already disconnected */ }
    try { screen.sink.pause(); } catch { /* ignore */ }
    screen.sink.srcObject = null;
    entry.screenAudio = null;
  }

  /** Full, unless a call of ours has taken the ears and this is the room's. */
  private _screenAudioGain(entry: PeerConn): number {
    return entry.page || !this.hasPage() ? 1 : 0;
  }

  /** Keep a remote video stream (screen share or camera) for the UI layer. */
  private _attachRemoteVideoStream(
    entry: PeerConn,
    stream: MediaStream,
    track: MediaStreamTrack,
  ): void {
    const video = { stream, track };
    entry.remoteVideoStreams.set(stream.id, video);
    entry.latestRemoteVideo = stream.id;
    this._notifyRemoteVideo(entry);
    track.addEventListener(
      "ended",
      () => {
        if (entry.remoteVideoStreams.get(stream.id) !== video) return;
        entry.remoteVideoStreams.delete(stream.id);
        this._notifyRemoteVideo(entry);
      },
      { once: true },
    );
  }

  /** Tell the UI layer which stream is the peer's screen and which its camera
   *  — each only once both its label and its track are here. */
  private _notifyRemoteVideo(entry: PeerConn): void {
    const label = entry.remoteVideoLabel;
    const of = (kind: VideoKind): MediaStream | null => {
      if (!label) return null;
      // A peer on a version that sends a single video names no streams: its
      // mode is for the one that arrived last.
      const id = label.streams ? label.streams[kind] : label.mode === kind ? entry.latestRemoteVideo : null;
      if (id === null) return null;
      // A peer using removeTrack can send the next label while the cached
      // stream is still empty. Wait for its new track before opening the panel.
      const video = entry.remoteVideoStreams.get(id);
      return video && video.stream.getVideoTracks().includes(video.track) ? video.stream : null;
    };
    this.onRemoteVideo?.(entry.id, { screen: of("screen"), camera: of("camera") });
  }

  /** Lazily create the AudioContext (browsers require a user gesture first). */
  private _getAudioContext(): AudioContext {
    if (!this.audioCtx || this.audioCtx.state === "closed") {
      this.audioCtx = new AudioContext();
      if (this.speakerDeviceId) void this._applySpeakerDevice();
    }
    return this.audioCtx;
  }

  /** getUserMedia constraints for the currently-selected input device. */
  private _micConstraints(): MediaStreamConstraints {
    return {
      audio: this.micDeviceId ? { deviceId: { exact: this.micDeviceId } } : true,
      video: false,
    };
  }

  /** Wire an analyser onto the local mic stream, for the self speaking ring
   *  and the settings-panel level meter. When muted the track is disabled and
   *  produces silence, so the analyser reads ~0 — exactly what we want. */
  private _tapLocalStream(stream: MediaStream): void {
    this._untapLocalStream();
    const ctx = this._getAudioContext();
    const localSource = ctx.createMediaStreamSource(stream);
    const localAnalyser = ctx.createAnalyser();
    localAnalyser.fftSize = 512;
    localAnalyser.smoothingTimeConstant = 0.3;
    localSource.connect(localAnalyser); // analysis only; never to destination
    this.localLevelSource = localSource;
    this.localAnalyser = localAnalyser;
  }

  private _untapLocalStream(): void {
    try {
      this.localLevelSource?.disconnect();
    } catch { /* already disconnected */ }
    try {
      this.localAnalyser?.disconnect();
    } catch { /* already disconnected */ }
    this.localLevelSource = null;
    this.localAnalyser = null;
    this.selfLevelValue = 0;
  }

  /**
   * Hold the mic only while someone is around to hear it. Called on every
   * transition (peer added/dropped, mute toggled, acquire landed). With peers
   * present the track is kept even while muted, so unmuting stays instant.
   * With no peers left it is kept for MIC_IDLE_RELEASE_MS and then released
   * so the OS "mic in use" indicator goes off; it comes back on its own when
   * a peer next appears while unmuted. The unmute gesture itself still
   * acquires with no peers (`toggleMute`), so the permission prompt is tied
   * to a click and not to a stranger walking up.
   */
  private _updateMicHold(): void {
    if (this.peers.size > 0) {
      this._cancelMicIdleRelease();
      if (!this.muted && !this.micAcquired) {
        this._ensureMic().catch(() => { /* logged in _acquireMic */ });
      }
      return;
    }
    if (this.micAcquired && this.micIdleTimer === null) {
      this.micIdleTimer = setTimeout(() => {
        this.micIdleTimer = null;
        if (this.peers.size === 0) this._releaseMic();
      }, MIC_IDLE_RELEASE_MS);
    }
  }

  private _cancelMicIdleRelease(): void {
    if (this.micIdleTimer === null) return;
    clearTimeout(this.micIdleTimer);
    this.micIdleTimer = null;
  }

  /** Stop the call track and forget it. The next `_ensureMic` re-acquires. */
  private _releaseMic(): void {
    this.micEpoch++; // an in-flight device switch for this track is now stale
    this._untapLocalStream();
    if (this.localStream) {
      this.localStream.getTracks().forEach((t) => t.stop());
      this.localStream = null;
    }
    this.localTrack = null;
    this.micAcquired = false;
  }

  /**
   * The OS can end a track under us — the device unplugged, or capture failing
   * once another app reconfigures it. Let go of the dead track so the mic is
   * held again by the usual rules (`_updateMicHold`), not sent on in silence.
   * `stop()` fires no `ended`, so our own releases never land here.
   */
  private _watchMicTrack(track: MediaStreamTrack): void {
    track.addEventListener(
      "ended",
      () => {
        if (this.localTrack !== track) return;
        console.error("[audio] microphone track ended");
        this._releaseMic();
        this._updateMicHold();
      },
      { once: true },
    );
  }

  /** Acquire the mic unless already held or in flight: the unmute gesture and
   *  the peer-arrival path share one getUserMedia call. */
  private _ensureMic(): Promise<void> {
    if (this.micAcquirePromise) return this.micAcquirePromise;
    const acquisition = this._acquireMic().finally(() => {
      if (this.micAcquirePromise === acquisition) this.micAcquirePromise = null;
    });
    this.micAcquirePromise = acquisition;
    return acquisition;
  }

  /** Acquire the local microphone track (first unmute, or a peer appearing
   *  after an idle release). */
  private async _acquireMic(): Promise<void> {
    const epoch = ++this.micEpoch;
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia(this._micConstraints());
      if (epoch !== this.micEpoch) {
        throw new DOMException("microphone acquisition superseded", "AbortError");
      }
      const [track] = stream.getAudioTracks();
      if (!track) {
        throw new Error("no audio track from getUserMedia");
      }
      track.enabled = !this.muted; // still muted until the toggle completes
      this._tapLocalStream(stream);
      this.localStream = stream;
      this.localTrack = track;
      this.micAcquired = true;
      this._watchMicTrack(track);

      // Give the track to every existing peer that may hear it. Each new
      // sender fires onnegotiationneeded, renegotiating to send our audio.
      void this._syncMicSenders();
      this._updateMicHold(); // no peers by now → start the idle release
    } catch (err) {
      if (stream && stream !== this.localStream) {
        stream.getTracks().forEach((track) => track.stop());
      }
      this.micAcquired = this.localTrack !== null;
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        console.error("[audio] getUserMedia failed:", err);
      }
      throw err;
    }
  }

  /**
   * Swap the live call track for one from a newly-selected input device.
   * Uses `replaceTrack` on each peer's existing sender — no renegotiation, no
   * audible drop. Called from `setMicDevice` while a call track is live.
   */
  private async _reacquireMic(): Promise<void> {
    const oldTrack = this.localTrack;
    const oldStream = this.localStream;
    const epoch = ++this.micEpoch;
    const stream = await navigator.mediaDevices.getUserMedia(this._micConstraints());
    const [track] = stream.getAudioTracks();
    if (!track) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error("no audio track from getUserMedia");
    }
    if (epoch !== this.micEpoch) {
      // A newer setMicDevice call (or a preview) superseded this one while
      // getUserMedia was in flight — drop it instead of clobbering the winner.
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    track.enabled = !this.muted;

    this._tapLocalStream(stream);
    this.localStream = stream;
    this.localTrack = track;
    this._watchMicTrack(track);
    // Senders outside a live call stay empty; the rest take the new track
    // before the old one stops, so the switch has no gap.
    await this._syncMicSenders();
    if (oldTrack) oldTrack.stop();
    if (oldStream) oldStream.getTracks().forEach((t) => { if (t !== oldTrack) t.stop(); });
  }

  /** Close and clean up a single peer entry, including its Web Audio nodes. */
  private _closePeer(entry: PeerConn): void {
    try {
      entry.source?.disconnect();
    } catch { /* already disconnected */ }
    try {
      entry.gainNode?.disconnect();
    } catch { /* already disconnected */ }
    try {
      entry.analyser?.disconnect();
    } catch { /* already disconnected */ }
    if (entry.sink) {
      try { entry.sink.pause(); } catch { /* ignore */ }
      entry.sink.srcObject = null;
    }
    this._detachRemoteScreenAudio(entry);
    if (entry.remoteVideoStreams.size > 0) {
      entry.remoteVideoStreams.clear();
      this._notifyRemoteVideo(entry);
    }
    entry.source = null;
    entry.gainNode = null;
    entry.analyser = null;
    entry.sink = null;
    entry.level = 0;
    entry.audioSender = null;
    entry.videoSenders = { screen: null, camera: null };
    entry.screenAudioSender = null;
    try {
      entry.pc.close();
    } catch { /* already closed */ }
  }

  /** Close a peer, forget it, and let the mic go idle if it was the last. */
  private _dropPeer(entry: PeerConn): void {
    this._closePeer(entry);
    this.peers.delete(entry.id);
    this._updateMicHold();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Asymmetric exponential smoothing: rise fast toward a louder reading, fall
 * slowly toward a quieter one. Keeps speaking rings responsive without making
 * them flicker on the natural micro-gaps in speech.
 */
function smoothLevel(prev: number, next: number): number {
  const k = next > prev ? LEVEL_ATTACK : LEVEL_RELEASE;
  return prev + (next - prev) * k;
}
