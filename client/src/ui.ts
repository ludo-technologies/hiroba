/**
 * ui.ts — DOM wiring for Hiroba's join form, HUD, and ambient prompts.
 *
 * Responsibilities:
 *  - Join overlay: identity (name + live avatar preview), curated color
 *    swatches with a custom-color escape hatch, and an Advanced disclosure for
 *    the server URL so guests aren't confronted with it (FR-09, FR-10).
 *  - Persistence of name/color/server to localStorage (FR-10).
 *  - HUD: peer count, mic toggle (with a drawn glyph), Leave.
 *  - Ambient prompts: a first-run movement hint, a calm "unmute to talk"
 *    nudge, and a reconnecting overlay for unexpected drops.
 *
 * This module owns the DOM; it does NOT own app state. main.ts passes callbacks
 * so the layers stay decoupled.
 */

import {
  DECORS,
  REACTIONS,
  type Decor,
  type FileInfo,
  type ShelvedFile,
  type NoteInfo,
  type Reaction,
  type SpaceDescriptor,
  type TeamLayout,
} from "./protocol.js";
import { paintLayoutPreview, type Fill, type RoomInset } from "./render.js";
import { NEXT_DOCK, type VideoDock } from "./videolayout.js";
import { luminance, mixHex } from "./color.js";
import {
  applyStaticI18n,
  isLocale,
  locale,
  setLocale,
  spaceLabel,
  t,
} from "./i18n.js";
import { CODE_LENGTH, inviteLinkUrl, openExternal, sanitizeCode, type OAuthProvider, type OrgSummary } from "./auth.js";
import { setPrefersApp } from "./deeplink.js";
import { CustomSelect, type SelectOption } from "./select.js";
import { bindOverlayDismiss } from "./overlay.js";
import {
  AVATAR_MAX_CHARS,
  AVATAR_OPTIONS,
  AVATAR_PRESETS,
  HAIR,
  SKIN,
  encodeAvatar,
  encodeLook,
  loadImage,
  lookSvg,
  parseLook,
  presetLook,
  randomLook,
  sameLook,
  type AvatarPart,
  type Look,
} from "./avatars.js";
import type { CameraBackground } from "./background.js";
import { notesIn, type ReleaseNotes } from "./release-notes.js";

/** Picker order; the first is the default. */
/** Set once this browser has opened the decorations panel. */
const LS_DECOR_SEEN = "hiroba_decor_seen";
const TEAM_LAYOUTS: TeamLayout[] = ["meeting", "desks", "lounge", "cafe", "library"];

// ---------------------------------------------------------------------------
// LocalStorage keys
// ---------------------------------------------------------------------------

const LS_NAME = "hiroba_name";
const LS_COLOR = "hiroba_color";
const LS_AVATAR = "hiroba_avatar";
const LS_AVATAR_LOOK = "hiroba_avatar_look";
/** What versions before the look editor stored: the id of one of 8 presets. */
const LS_AVATAR_PRESET = "hiroba_avatar_preset";
const LS_SERVER = "hiroba_server";
const LS_TOKEN = "hiroba_token";
const LS_AUTH = "hiroba_auth_server";
/** "blur" or "image"; absent means no background. */
const LS_CAMERA_BACKGROUND = "hiroba_camera_background";
/** The picked picture, as a data URL from encodeBackground. */
const LS_CAMERA_BACKGROUND_IMAGE = "hiroba_camera_background_image";
/** Where the video panel sits ("top" or "side"); absent means the corner. */
const LS_VIDEO_DOCK = "hiroba_video_dock";
/** When the install offer was last put off: "Not now", or Chrome's own
 *  install dialog dismissed. */
const LS_INSTALL_LATER = "hiroba_install_later";
/** How long a put-off install offer stays away. */
const INSTALL_LATER_MS = 7 * 24 * 60 * 60 * 1000;

// Default signaling / auth URLs, baked in at build time via Vite's
// `VITE_HIROBA_SERVER` / `VITE_HIROBA_AUTH_SERVER` (set in the environment or
// a `.env` file). The loopback fallback exists ONLY under `vite dev`: the
// `import.meta.env.DEV` branch is statically eliminated from production
// bundles, and vite.config.ts refuses to build without both vars — so a
// distribution build can never silently point at 127.0.0.1 (the `!` below is
// backed by that build-time check). A user's Advanced override in localStorage
// takes precedence: the inputs are seeded with these defaults in
// `_restoreFromStorage` and then overwritten by any saved value.
const DEFAULT_SERVER: string = import.meta.env.DEV
  ? import.meta.env.VITE_HIROBA_SERVER || "ws://127.0.0.1:8787/ws"
  : import.meta.env.VITE_HIROBA_SERVER!;
const DEFAULT_AUTH_SERVER: string = import.meta.env.DEV
  ? import.meta.env.VITE_HIROBA_AUTH_SERVER || "http://127.0.0.1:8788"
  : import.meta.env.VITE_HIROBA_AUTH_SERVER!;

/** The auth server and Hiroba server this build ships pointed at. */
export const BUILT_IN_ENDPOINTS = { auth: DEFAULT_AUTH_SERVER, server: DEFAULT_SERVER } as const;

function isLoopbackUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

/** Persist a URL only when it deviates from the build-time default. Storing
 *  the resolved value would pin the user to whatever default this build
 *  shipped — so a later build could never move them to a new default, and a
 *  dev run's loopback would leak into a release build (dev and release share
 *  the WebView storage under the same Tauri identifier). */
function persistUrlDeviation(key: string, value: string, defaultValue: string): void {
  if (value === defaultValue) localStorage.removeItem(key);
  else localStorage.setItem(key, value);
}

/** Keep the install offer away for INSTALL_LATER_MS. */
function putOffInstall(): void {
  localStorage.setItem(LS_INSTALL_LATER, String(Date.now()));
}

/** Curated friendly palette offered as one-tap swatches. Each carries a
 *  localized name so a swatch announces "Clay", not "#b54f2c" (the catalog is
 *  read lazily so the labels follow a language switch). */
const AVATAR_TABS = ["preset", "hair", "face", "extra", "outfit"] as const;
type AvatarTab = (typeof AVATAR_TABS)[number];
const AVATAR_TAB_LABEL: Record<AvatarTab, () => string> = {
  preset: () => t.avatarTabPreset,
  hair: () => t.avatarTabHair,
  face: () => t.avatarTabFace,
  extra: () => t.avatarTabExtra,
  outfit: () => t.avatarTabOutfit,
};

/** One row of options in the avatar editor. */
interface AvatarGroup {
  label: string;
  options: {
    /** What picking the option changes in the look. */
    patch: Partial<Look>;
    /** A colour swatch instead of a drawn face. */
    hex?: string;
    /** What the tile shows beyond `patch` (a switch shows itself on). */
    show?: Partial<Look>;
    /** Whether it is in use, where comparing looks can't tell (a switch). */
    on?: boolean;
  }[];
}

const PALETTE: { hex: string; name: () => string }[] = [
  { hex: "#b54f2c", name: () => t.colorClay }, // accent
  { hex: "#e6a94e", name: () => t.colorAmber },
  { hex: "#d9594f", name: () => t.colorCoral },
  { hex: "#86b27a", name: () => t.colorSage },
  { hex: "#4f9dde", name: () => t.colorSky },
  { hex: "#b07ad0", name: () => t.colorLilac },
  { hex: "#46b9b0", name: () => t.colorTeal },
  { hex: "#8a93a6", name: () => t.colorSlate },
];

// ---------------------------------------------------------------------------
// Element references
// ---------------------------------------------------------------------------

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required DOM element: #${id}`);
  return el as T;
}

const elJoin = $<HTMLDivElement>("join");
const elJoinForm = $<HTMLFormElement>("join-form");
const elJoinName = $<HTMLInputElement>("join-name");
const elJoinColor = $<HTMLInputElement>("join-color");
const elJoinServer = $<HTMLInputElement>("join-server");
const elJoinToken = $<HTMLInputElement>("join-token");
const elJoinAuth = $<HTMLInputElement>("join-auth");
const elGuestHint = $<HTMLParagraphElement>("guest-hint");
const elTermsNote = $<HTMLParagraphElement>("terms-note");
/** The auth server whose accounts hirobaoffice.com's terms apply to. */
const HOSTED_AUTH_SERVER = "https://auth.hirobaoffice.com";
const elGuestOpenApp = $<HTMLParagraphElement>("guest-open-app");
const elGuestOpenAppLink = $<HTMLAnchorElement>("guest-open-app-link");
const elHudGetApp = $<HTMLAnchorElement>("hud-get-app");
/** Where "get the desktop app" goes when the session has nowhere better: the
 *  site's download section. */
const GET_APP_DEFAULT_HREF = elHudGetApp.href;

/** What this browser can run in place of the tab: the desktop app where there
 *  is an installer for the OS, this page installed as an app on Android, and
 *  nothing on iOS (Safari has no install to call) or Linux (no installer). */
const APP_FOR_THIS_OS: "desktop" | "install" | null = (() => {
  const ua = navigator.userAgent;
  const touch = navigator.maxTouchPoints > 0;
  // "Desktop site" on Android reports a desktop Linux, and an iPad a Mac;
  // only the touch screen gives either away.
  if (/Android/i.test(ua) || (/Linux/i.test(ua) && touch)) return "install";
  if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && touch)) return null;
  return /Windows|Macintosh/i.test(ua) ? "desktop" : null;
})();
/** There is a desktop app for this OS: a member may already have it. */
export const DESKTOP_APP_FOR_THIS_OS = APP_FOR_THIS_OS === "desktop";
const elAuthBlock = $<HTMLDivElement>("auth-block");
const elAuthActions = $<HTMLDivElement>("auth-actions");
const elAuthRestoring = $<HTMLDivElement>("auth-restoring");
/** The OAuth sign-in buttons (`login-<provider>`) and the string each shows
 *  when idle. Busy text swaps the label span, not textContent, so the inline
 *  provider logos survive. */
const OAUTH_LOGINS = (
  [
    ["google", "signInGoogle"],
    ["microsoft", "signInMicrosoft"],
    ["github", "signInGithub"],
  ] as const
).map(([provider, idleText]) => {
  const button = $<HTMLButtonElement>(`login-${provider}`);
  return { provider, idleText, button, label: button.querySelector<HTMLSpanElement>(".oauth-label")! };
});
const elEmailStep = $<HTMLDivElement>("email-step");
const elLoginEmail = $<HTMLInputElement>("login-email");
const elLoginEmailSend = $<HTMLButtonElement>("login-email-send");
const elLoginEmailSendLabel = elLoginEmailSend.querySelector<HTMLSpanElement>(".oauth-label")!;
const elCodeStep = $<HTMLDivElement>("code-step");
const elCodeSentMsg = $<HTMLParagraphElement>("code-sent-msg");
const elLoginCode = $<HTMLInputElement>("login-code");
const elLoginCodeVerify = $<HTMLButtonElement>("login-code-verify");
const elLoginCodeVerifyLabel = elLoginCodeVerify.querySelector<HTMLSpanElement>(".oauth-label")!;
const elLoginCodeResend = $<HTMLButtonElement>("login-code-resend");
const elLoginCodeBack = $<HTMLButtonElement>("login-code-back");
const elAuthSession = $<HTMLDivElement>("auth-session");
const elAuthUser = $<HTMLSpanElement>("auth-user");
const elAuthEmail = $<HTMLSpanElement>("auth-email");
const elAuthOrgSelect = $<HTMLDivElement>("auth-org-select");
const elJoinBtn = $<HTMLButtonElement>("join-btn");
const elJoinStatus = $<HTMLParagraphElement>("join-status");
const elJoinError = $<HTMLParagraphElement>("join-error");
const elJoinSettingsBtn = $<HTMLButtonElement>("join-settings-btn");
const elServerSettings = $<HTMLDivElement>("server-settings");
const elServerSettingsClose = $<HTMLButtonElement>("server-settings-close");
const elLangSwitchServerSettings = $<HTMLDivElement>("lang-switch-server-settings");
const elSwatches = $<HTMLDivElement>("color-swatches");
const elAvatar = $<HTMLButtonElement>("avatar-preview");
const elAvatarInitial = $<HTMLSpanElement>("avatar-initial");
const elAvatarRemove = $<HTMLButtonElement>("avatar-remove");
const elAvatarFile = $<HTMLInputElement>("avatar-file");
const elAvatarTabs = $<HTMLDivElement>("avatar-tabs");
const elAvatarOptions = $<HTMLDivElement>("avatar-options");
const elAvatarShuffle = $<HTMLButtonElement>("avatar-shuffle");

const elOrgSetup = $<HTMLDivElement>("org-setup");
const elOrgSetupName = $<HTMLInputElement>("org-setup-name");
const elOrgSetupBtn = $<HTMLButtonElement>("org-setup-btn");
const elOrgSetupBack = $<HTMLButtonElement>("org-setup-back");
const elOrgSetupInvitedHint = $<HTMLParagraphElement>("org-setup-invited-hint");
const elOrgSetupDesc = $<HTMLParagraphElement>("org-setup-desc");
const elOrgSetupColleagues = $<HTMLDivElement>("org-setup-colleagues");
const elOrgSetupColleagueList = $<HTMLUListElement>("org-setup-colleague-list");
const elAuthTrial = $<HTMLParagraphElement>("auth-trial");

const elInviteSetup = $<HTMLDivElement>("invite-setup");
const elInviteSetupDesc = $<HTMLParagraphElement>("invite-setup-desc");
const elInviteSetupEmails = $<HTMLTextAreaElement>("invite-setup-emails");
const elInviteSetupSend = $<HTMLButtonElement>("invite-setup-send");
const elInviteSetupStatus = $<HTMLParagraphElement>("invite-setup-status");
const elInviteSetupCopy = $<HTMLButtonElement>("invite-setup-copy");
const elInviteSetupEnter = $<HTMLButtonElement>("invite-setup-enter");
const elHeardFrom = $<HTMLDivElement>("heard-from");
const elHeardFromOptions = $<HTMLDivElement>("heard-from-options");
const elHeardFromThanks = $<HTMLParagraphElement>("heard-from-thanks");
const elTrialPill = $<HTMLButtonElement>("trial-pill");

const elBillingLock = $<HTMLDivElement>("billing-lock");
const elBillingLockTitle = $<HTMLHeadingElement>("billing-lock-title");
const elBillingLockDesc = $<HTMLParagraphElement>("billing-lock-desc");
const elBillingLockCta = $<HTMLButtonElement>("billing-lock-cta");
const elBillingLockOrgs = $<HTMLDivElement>("billing-lock-orgs");
const elBillingLockOrgsList = $<HTMLDivElement>("billing-lock-orgs-list");

const elAdminMenuBtn = $<HTMLButtonElement>("admin-menu-btn");
const elAdminMenu = $<HTMLDivElement>("admin-menu");
const elBillingBtn = $<HTMLButtonElement>("billing-panel-btn");

const elInvitePanel = $<HTMLDivElement>("invite-panel");
const elInvitePanelBtn = $<HTMLButtonElement>("invite-panel-btn");
const elRosterInviteBtn = $<HTMLButtonElement>("roster-invite-btn");
const elInvitePanelClose = $<HTMLButtonElement>("invite-panel-close");
const elInviteRoleGroup = $<HTMLDivElement>("invite-role");
const elInviteMethodField = $<HTMLDivElement>("invite-method-field");
const elInviteMethodGroup = $<HTMLDivElement>("invite-method");
const elInviteMail = $<HTMLDivElement>("invite-mail");
const elInviteEmail = $<HTMLInputElement>("invite-email");
const elInviteEmailSend = $<HTMLButtonElement>("invite-email-send");
const elInviteLink = $<HTMLDivElement>("invite-link");
const elInviteLinkHead = $<HTMLDivElement>("invite-link-head");
const elInviteLinkIdle = $<HTMLDivElement>("invite-link-idle");
const elInviteIssueBtn = $<HTMLButtonElement>("invite-issue-btn");
const elInviteIssueAgainBtn = $<HTMLButtonElement>("invite-issue-again-btn");
const elInviteResult = $<HTMLDivElement>("invite-result");
const elInviteResultStatus = $<HTMLSpanElement>("invite-result-status-text");
const elInviteResultLink = $<HTMLDivElement>("invite-result-link");
const elInviteCopyLink = $<HTMLButtonElement>("invite-copy-link");
const elInviteNoEmail = $<HTMLParagraphElement>("invite-no-email");
const elInviteCount = $<HTMLSpanElement>("invite-count");
const elInviteList = $<HTMLUListElement>("invite-list");
const elChatPanel = $<HTMLElement>("chat-panel");
const elChatSpace = $<HTMLSpanElement>("chat-space");
const elChatClose = $<HTMLButtonElement>("chat-close");
const elChatLog = $<HTMLOListElement>("chat-log");
const elChatForm = $<HTMLFormElement>("chat-form");
const elChatInput = $<HTMLInputElement>("chat-input");
const elChatSend = $<HTMLButtonElement>("chat-send");
const elChatAttach = $<HTMLButtonElement>("chat-attach");
const elChatFile = $<HTMLInputElement>("chat-file");
const elChatStaged = $<HTMLUListElement>("chat-staged");
const elChatLightbox = $<HTMLDivElement>("chat-lightbox");
const elChatLightboxImg = $<HTMLImageElement>("chat-lightbox-img");
const elChatLightboxName = $<HTMLSpanElement>("chat-lightbox-name");
const elChatLightboxOpen = $<HTMLAnchorElement>("chat-lightbox-open");
const elChatLightboxClose = $<HTMLButtonElement>("chat-lightbox-close");
const elChatToggle = $<HTMLButtonElement>("chat-toggle");
const elSpaceLock = $<HTMLButtonElement>("space-lock");
const elChatUnread = $<HTMLSpanElement>("chat-unread");
const elMTabButtons = [...$<HTMLElement>("m-tabs").querySelectorAll<HTMLButtonElement>("button[data-mtab]")];
const elMChatUnread = $<HTMLSpanElement>("m-chat-unread");
const elMMissed = $<HTMLSpanElement>("m-missed");
const elMFit = $<HTMLButtonElement>("m-fit");
const elMFitWhole = $<HTMLSpanElement>("m-fit-whole");
const elMFitZoom = $<HTMLSpanElement>("m-fit-zoom");
const elInstallOffer = $<HTMLDivElement>("install-offer");
const elInstallAdd = $<HTMLButtonElement>("install-add");
const elInstallLater = $<HTMLButtonElement>("install-later");

/** The phone layout (styles.css): a screen too narrow for the rail. */
const phoneLayout = window.matchMedia("(max-width: 599px)");

/** The room's margin from a docked video panel, CSS px. */
const DOCK_GAP = 12;

/** Where the user last put the video panel; the corner unless told otherwise. */
function readVideoDock(): VideoDock {
  const v = localStorage.getItem(LS_VIDEO_DOCK);
  return v === "top" || v === "side" ? v : "corner";
}

/** What the phone layout shows: one of these takes the screen. */
type MobileTab = "office" | "members" | "chat";
const elInvitePanelError = $<HTMLParagraphElement>("invite-panel-error");

const elScreenPerm = $<HTMLDivElement>("screen-perm");
const elScreenPermClose = $<HTMLButtonElement>("screen-perm-close");
const elScreenPermOpen = $<HTMLButtonElement>("screen-perm-open");
const elScreenPermRelaunch = $<HTMLButtonElement>("screen-perm-relaunch");
const elDecorBtn = $<HTMLButtonElement>("decor-btn");
const elDecorNew = $<HTMLSpanElement>("decor-new");
const elDecorPanel = $<HTMLDivElement>("decor-panel");
const elDecorClose = $<HTMLButtonElement>("decor-close");
const elDecorChoices = $<HTMLDivElement>("decor-choices");
const elFilesPanel = $<HTMLDivElement>("files-panel");
const elFilesClose = $<HTMLButtonElement>("files-close");
const elFilesList = $<HTMLUListElement>("files-list");
const elRenameOrgBtn = $<HTMLButtonElement>("rename-org-btn");
const elRenameOrgPanel = $<HTMLDivElement>("rename-org-panel");
const elRenameOrgClose = $<HTMLButtonElement>("rename-org-close");
const elRenameOrgName = $<HTMLInputElement>("rename-org-name");
const elRenameOrgSave = $<HTMLButtonElement>("rename-org-save");
const elRenameOrgError = $<HTMLParagraphElement>("rename-org-error");
const elAutostartField = $<HTMLLabelElement>("autostart-field");
const elAutostartToggle = $<HTMLInputElement>("autostart-toggle");
const elSupportOpen = $<HTMLButtonElement>("support-open");
const elSupportPanel = $<HTMLDivElement>("support-panel");
const elSupportClose = $<HTMLButtonElement>("support-close");
const elSupportMessage = $<HTMLTextAreaElement>("support-message");
const elSupportSend = $<HTMLButtonElement>("support-send");
const elSupportSent = $<HTMLParagraphElement>("support-sent");
const elSupportError = $<HTMLParagraphElement>("support-error");
const elMembersPanel = $<HTMLDivElement>("members-panel");
const elMembersPanelBtn = $<HTMLButtonElement>("members-panel-btn");
const elMembersPanelClose = $<HTMLButtonElement>("members-panel-close");
const elMemberList = $<HTMLUListElement>("member-list");
const elMembersPanelError = $<HTMLParagraphElement>("members-panel-error");

const elReconnect = $<HTMLDivElement>("reconnect");
const elReconnectMsg = $<HTMLParagraphElement>("reconnect-msg");
const elReconnectCancel = $<HTMLButtonElement>("reconnect-cancel");

const elHud = $<HTMLDivElement>("hud");
const elMic = $<HTMLButtonElement>("mic");
const elMicLabel = $<HTMLSpanElement>("mic-label");
const elLeave = $<HTMLButtonElement>("leave");

const elSettingsBtn = $<HTMLButtonElement>("settings-btn");
const elSettings = $<HTMLDivElement>("settings-panel");
const elSettingsClose = $<HTMLButtonElement>("settings-close");
const elSettingsTabs = $<HTMLDivElement>("settings-tabs");
const elSettingsGuest = $<HTMLParagraphElement>("settings-guest");
// The profile fields and the signed-in chip each live in two places: on the
// join card, and in the settings panel once in the office.
const elProfileFields = $<HTMLDivElement>("profile-fields");
const elJoinProfileSlot = $<HTMLDivElement>("join-profile-slot");
const elSettingsProfileSlot = $<HTMLDivElement>("settings-profile-slot");
const elJoinAccountSlot = $<HTMLDivElement>("join-account-slot");
const elSettingsAccountSlot = $<HTMLDivElement>("settings-account-slot");
const elMicSelectHost = $<HTMLElement>("mic-device-select");
const elSpeakerSelectHost = $<HTMLElement>("speaker-device-select");
const elBackgroundSelectHost = $<HTMLElement>("camera-background-select");
const elBackgroundFile = $<HTMLInputElement>("camera-background-file");
const elLangSwitchSettings = $<HTMLDivElement>("lang-switch-settings");
const elMicLevel = $<HTMLDivElement>("mic-level");
const elMicLevelBar = $<HTMLDivElement>("mic-level-bar");

const elOnboard = $<HTMLDivElement>("onboard");
const elNudge = $<HTMLDivElement>("mute-nudge");
const elRoomHint = $<HTMLDivElement>("room-hint");
/** How long the meeting-room hint stays up. */
const ROOM_HINT_MS = 4000;

const elSidebar = $<HTMLElement>("sidebar");
const elOrgName = $<HTMLSpanElement>("org-name");
const elRoster = $<HTMLUListElement>("roster");
const elStatusActive = $<HTMLButtonElement>("status-active");
const elStatusAway = $<HTMLButtonElement>("status-away");
const elStatusDnd = $<HTMLButtonElement>("status-dnd");
const elTabs = $<HTMLElement>("tabs");
const elCallBanner = $<HTMLDivElement>("call-banner");
const elCallText = $<HTMLSpanElement>("call-text");
const elScreenShare = $<HTMLButtonElement>("screen-share");
const elCameraToggle = $<HTMLButtonElement>("camera-toggle");
const elScreenReopen = $<HTMLButtonElement>("screen-reopen");
const elCallAccept = $<HTMLButtonElement>("call-accept");
const elHangup = $<HTMLButtonElement>("hangup");
const elScreenPanel = $<HTMLDivElement>("screen-panel");
const elScreenTitle = $<HTMLSpanElement>("screen-title");
const elScreenClose = $<HTMLButtonElement>("screen-close");
const elScreenFullscreen = $<HTMLButtonElement>("screen-fullscreen");
const elScreenDock = $<HTMLButtonElement>("screen-dock");
const elScreenVideo = $<HTMLVideoElement>("screen-video");
const elVideoTiles = $<HTMLDivElement>("video-tiles");
const elSelfView = $<HTMLButtonElement>("self-view");
const elSelfVideo = $<HTMLVideoElement>("self-video");
const elToasts = $<HTMLDivElement>("toasts");
const elUpdateBanner = $<HTMLDivElement>("update-banner");
const elUpdateText = $<HTMLSpanElement>("update-text");
const elUpdateInstall = $<HTMLButtonElement>("update-install");
const elUpdateLater = $<HTMLButtonElement>("update-later");
const elUpdateNotesToggle = $<HTMLButtonElement>("update-notes-toggle");
const elUpdateNotes = $<HTMLDivElement>("update-notes");
const elUpdateNotesTitle = $<HTMLDivElement>("update-notes-title");
const elUpdateNotesList = $<HTMLUListElement>("update-notes-list");

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

export interface JoinFormValues {
  name: string;
  color: string;
  /** Uploaded avatar as a small data URL; empty when none is set. */
  avatar: string;
  serverUrl: string;
  /** Optional access token; empty for a self-host guest session. */
  token: string;
}

/** What others see of us; `avatar` is a data URL, "" for none. */
export interface Profile {
  name: string;
  color: string;
  avatar: string;
}

/** The gear the HUD and the admin menu wear (index.html), for the roster's own row. */
const GEAR_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3.2" /><path d="M19.4 15a1.6 1.6 0 0 0 .32 1.76l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.6 1.6 0 0 0-1.76-.32 1.6 1.6 0 0 0-.97 1.46V21a2 2 0 1 1-4 0v-.09a1.6 1.6 0 0 0-1.05-1.46 1.6 1.6 0 0 0-1.76.32l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.6 1.6 0 0 0 .32-1.76 1.6 1.6 0 0 0-1.46-.97H3a2 2 0 1 1 0-4h.09a1.6 1.6 0 0 0 1.46-1.05 1.6 1.6 0 0 0-.32-1.76l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.6 1.6 0 0 0 1.76.32h.09a1.6 1.6 0 0 0 .97-1.46V3a2 2 0 1 1 4 0v.09a1.6 1.6 0 0 0 .97 1.46 1.6 1.6 0 0 0 1.76-.32l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.6 1.6 0 0 0-.32 1.76V9a1.6 1.6 0 0 0 1.46.97H21a2 2 0 1 1 0 4h-.09a1.6 1.6 0 0 0-1.46.97z" /></svg>';

/** Put the popup `el` under `anchor`, pulled left as far as needed to stay on
 *  screen (12px matches the popup's max-width gutter). */
function placeUnder(el: HTMLElement, anchor: Element): void {
  const r = anchor.getBoundingClientRect();
  const maxLeft = window.innerWidth - el.offsetWidth - 12;
  el.style.left = `${Math.max(12, Math.min(r.left, maxLeft))}px`;
  el.style.top = `${r.bottom + 8}px`;
}

/** A padlock, shut or open: on a locked space's tab, on the HUD's lock
 *  button, and on the create picker's lock toggle. */
function lockSvg(shut: boolean, size: number): string {
  const shackle = shut ? "M8 11V7a4 4 0 0 1 8 0v4" : "M8 11V7a4 4 0 0 1 7.75-1.4";
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="${shackle}" /></svg>`;
}

type SettingsTab = "profile" | "audio" | "account";

/** What the signed-in chip displays (from the session JWT's claims). */
export interface AuthDisplay {
  name: string;
  org: string;
  role: string;
}

/** An unused invite row shown in the admin panel (mirrors GET /invites). */
/** Split what someone pasted into an address list: commas, semicolons,
 *  whitespace and newlines all separate; duplicates collapse. */
export function parseEmailList(raw: string): string[] {
  const seen = new Set<string>();
  for (const part of raw.split(/[\s,;]+/)) {
    const email = part.trim().toLowerCase();
    if (email) seen.add(email);
  }
  return [...seen];
}

export interface InviteEntry {
  token: string;
  role: string;
  /** Unix seconds. */
  expiresAt: number;
  creator: string;
  /** Address the invite was mailed to, when it was issued by e-mail. */
  email: string | null;
}

/** Where an invite-by-e-mail request came from, so the outcome lands there. */
export type InviteSource = "setup" | "panel";

/** Role the invite panel gives the next invite. */
type InviteRole = "member" | "admin";
/** How the panel offers to invite: Hiroba mails a link, or the admin shares one. */
type InviteMethod = "mail" | "link";

/** Put `text` on the clipboard and flash the button's label to confirm. */
function copyToClipboard(btn: HTMLButtonElement, text: string, idleLabel: string): void {
  void navigator.clipboard.writeText(text).then(() => {
    btn.textContent = t.copied;
    window.setTimeout(() => (btn.textContent = idleLabel), 1400);
  });
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** An `<svg class="icon"><use>` of one symbol from the sprite in index.html. */
function spriteIcon(symbol: string, className: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", `icon ${className}`);
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", `#${symbol}`);
  svg.appendChild(use);
  return svg;
}

/** The hosted trial as the join card and sidebar show it. */
export interface TrialDisplay {
  /** Whole days until the trial ends (0 = ends today). */
  daysLeft: number;
}

/** An org member shown in the admin panel (mirrors GET /members). */
export interface MemberEntry {
  /** Provider-prefixed JWT subject, e.g. `google:1098…`. */
  subject: string;
  name: string;
  role: string;
  isSelf: boolean;
}

/** An org this account could ask to join, as the org-setup step lists it. */
export interface ColleagueOrgView {
  slug: string;
  name: string;
  members: number;
  /** Already asked; an admin has not answered yet. */
  requested: boolean;
}

export interface UICallbacks {
  onJoin(values: JoinFormValues): void;
  /** Cancel the current connection attempt. */
  onCancelConnect(): void;
  /** Start an interactive OAuth login via the Tauri shell (FR-13). */
  onLogin(provider: OAuthProvider, authUrl: string): void;
  /** Ask the auth backend to mail a one-time login code. */
  onEmailStart(email: string, authUrl: string): void;
  /** Trade a mailed code for a session. */
  onEmailVerify(code: string, authUrl: string): void;
  /** Drop the stored session and return to the signed-out state. */
  onLogout(): void;
  /** Found one more org (the chip's menu). */
  onNewOrg(): void;
  /** Name, colour or avatar changed while in the office (already saved). */
  onProfileChange(profile: Profile): void;
  /** The server settings dialog closed: the auth or Hiroba server URL may
   *  have changed. */
  onEndpointsChange(): void;
  /** Re-anchor the session in another org the user belongs to (chip dropdown
   *  or the billing-lock escape hatch). */
  onSwitchOrg(orgSlug: string): void;
  /** Found the org for a pending first sign-in (org-setup step). */
  onCreateOrg(name: string): void;
  /** Abandon the org-setup step and return to the sign-in form. */
  onCancelOrgSetup(): void;
  /** Ask a colleague org's admins to let this account in (org-setup step). */
  onAskToJoin(orgSlug: string): void;
  /** Mail an invite to each address (invite step, or the admin panel). */
  onSendInviteEmails(emails: string[], role: "member" | "admin", source: InviteSource): void;
  /** Mint a member invite and put its link on the clipboard (invite step). */
  onCopyInviteLink(): void;
  /** The founder said where they heard of Hiroba (invite step). */
  onHeardFrom(source: string): void;
  /** Admin opened the invite panel — load the current invite list. */
  onOpenInvitePanel(): void;
  /** Admin issues a new invite with the chosen role. */
  onIssueInvite(role: "member" | "admin"): void;
  /** Admin revokes an unused invite. */
  onRevokeInvite(token: string): void;
  /** Admin opened the member panel — load the current member list. */
  onOpenMembersPanel(): void;
  /** Admin removes a member from the org (frees their seat). */
  onRemoveMember(subject: string): void;
  onSetMemberRole(subject: string, role: "member" | "admin"): void;
  /** Admin puts a decoration set up across the org's rooms, or takes it down. */
  onSetDecor(decor: Decor | null): void;
  /** Admin renames the org (already trimmed and non-empty). */
  onRenameOrg(name: string): void;
  /** A member's message for the Hiroba team (already trimmed and non-empty). */
  onSendSupport(message: string): void;
  /** Admin opens the Stripe Customer Portal (add card / change plan / cancel). */
  onOpenBilling(): void;
  onMicToggle(): void;
  /** The settings panel's "open at login" box was ticked or cleared. */
  onSetAutostart(enabled: boolean): void;
  /** The settings panel's audio tab came up: list the devices (see
   *  `setAudioDevices`) and start the mic preview. */
  onOpenAudioSettings(): void;
  /** The audio tab went away (stop any mic preview). */
  onCloseAudioSettings(): void;
  /** Chose a microphone from the audio-settings panel ("" = system default). */
  onMicDeviceChange(deviceId: string): void;
  /** Chose a speaker from the audio-settings panel ("" = system default). */
  onSpeakerDeviceChange(deviceId: string): void;
  /** Chose what goes behind the user on camera (already saved). */
  onCameraBackgroundChange(background: CameraBackground): void;
  onLeave(): void;
  /** Cancel an in-progress auto-reconnect and return to the join screen. */
  onCancelReconnect(): void;
  /** Switch to another space (tab click). */
  onEnterSpace(spaceId: string): void;
  /** Create a new team space with the given name and layout (FR-14),
   *  locked from the start if `locked`. */
  onCreateSpace(name: string, layout: TeamLayout, locked: boolean): void;
  /** The HUD's lock button: lock or unlock the space we are in (ours). */
  onSetSpaceLock(locked: boolean): void;
  /** Delete the space `spaceId` — already confirmed. */
  onDeleteSpace(spaceId: string): void;
  /** Post a message, with `files` attached, to the current space's chat.
   *  Resolves to whether it went out: false leaves the draft as it is. */
  onPostNote(text: string, files: File[]): Promise<boolean>;
  /** Delete a message from the chat. */
  onRemoveNote(id: number): void;
  /** Add our reaction to a message, or take it back. */
  onReact(id: number, emoji: Reaction): void;
  /** The HUD chat button or the panel's close button: open / close the chat. */
  onSetChatOpen(open: boolean): void;
  /** How the room should meet the viewport: the phone layout fills its
   *  height unless the user asked for the whole room. */
  onFill(fill: Fill): void;
  /** The user moved the video panel (corner / top / side): lay it out again. */
  onVideoDockChange(): void;
  /** What a docked video panel covers of the room's top or right edge, CSS px. */
  onRoomInset(inset: RoomInset): void;
  /** Wave at a roster member. */
  onWave(memberId: string): void;
  /** The row's call button: page a roster member (FR-10), or ask to join
   *  the call they are in. */
  onPage(memberId: string): void;
  /** Forget the missed call from a roster member. */
  onDismissMissed(memberId: string): void;
  /** The banner's accept button: answer a page, or let in someone knocking
   *  or asking to join the call. */
  onPageAccept(): void;
  /** The banner's other button: hang up a live page, cancel an outgoing ring
   *  or request, or decline an incoming offer or request. */
  onHangUp(): void;
  /** Start or stop screen sharing in the current page link. */
  onScreenShareToggle(): void;
  /** Start or stop sending the camera to the call, or to the group place. */
  onCameraToggle(): void;
  /** Hide/stop the currently visible screen-share panel. */
  onCloseScreenShare(): void;
  /** A video in the corner or the strip was clicked: put it on the stage. */
  onVideoClick(key: string): void;
  /** Re-show a remote screen share after the panel was dismissed. */
  onReopenScreenShare(): void;
  /**
   * Set the user-controllable status flags. UI sends exclusive combinations:
   * Active → (false, false), Away → (true, false), DND → (false, true).
   */
  onSetStatus(away: boolean, dnd: boolean): void;
  /**
   * UI language changed via the in-app switcher. Re-render dynamic strings
   * (roster, call banner, space tabs, …) that were translated earlier.
   */
  onLocaleChange(): void;
}

/** Call banner mode: live conversation vs ring states. */
export type CallBannerMode = "in_call" | "outgoing" | "incoming";

/** What the call banner shows. `ask` makes a ring a request to be let in —
 *  a knock on a locked space, or asking to join a call: incoming lets them
 *  in or declines, outgoing withdraws. */
export interface CallBanner {
  mode: CallBannerMode;
  text: string;
  ask?: boolean;
}

/** The call banner's button labels for `state`. */
function callLabels(state: CallBanner): { accept: string; dismiss: string } {
  const accept = state.ask ? t.knockLetIn : t.pageAccept;
  if (state.mode === "incoming") return { accept, dismiss: t.pageDecline };
  if (state.mode === "outgoing") return { accept, dismiss: t.pageCancel };
  return { accept, dismiss: t.hangUp };
}

/** Who a screen share or camera would reach right now: the live call, the
 *  group place we stand in, or nobody (no share or camera button). */
export type ShareTarget = "call" | "place" | null;

/** One video in the panel. */
export interface PanelVideo {
  key: string;
  stream: MediaStream;
  label: string;
}

/** What the video panel shows, laid out by videolayout.ts: a stage with the
 *  corner picture-in-picture or a strip of `tiles` under it, or (no stage) a
 *  grid of `tiles`. */
export interface VideoPanelView {
  title: string;
  stage: PanelVideo | null;
  pip: PanelVideo | null;
  tiles: PanelVideo[];
  /** Where the panel sits; null while a screen share holds it (the corner,
   *  with no dock button). */
  dock: VideoDock | null;
}

/**
 * A roster row, fully prepared by main.ts (which knows the space catalog and
 * self state). The UI just renders it.
 */
export interface RosterEntry {
  id: string;
  name: string;
  color: string;
  /** Uploaded avatar data URL, shown in place of the color dot when present. */
  avatar?: string;
  /** Right-side status / space text (e.g. "Lobby", "In call", "Away"). */
  label: string;
  tone: "active" | "away" | "dnd" | "in_call" | "offline";
  isSelf: boolean;
  /** Whether to offer a wave button on this row. */
  canWave: boolean;
  /** Whether to offer a "page" button on this row. */
  canPage: boolean;
  /** They are in a call we are not in: the button asks to join it. */
  joins?: boolean;
  /** A call from them we did not take: when the last one came (ms epoch) and
   *  how many. The row says so and its button calls back. */
  missed?: { at: number; count: number };
}

/** The reconnect overlay's message, derived so `showReconnecting` and the
 *  locale re-render can't drift apart. */
/** Messages by one author closer together than this share a header. */
const CHAT_RUN_GAP_S = 5 * 60;

/** An author's colour as text on paper: avatar colours run light (they are
 *  made to carry a white initial), so pull towards the ink until it reads. */
function nameInk(hex: string): string {
  let c = hex;
  for (let i = 0; i < 6 && luminance(c) > 0.42; i++) c = mixHex(c, "#3a2e20", 0.3);
  return c;
}

/** Trailing punctuation that is prose, not part of a pasted URL. */
const URL_TRAIL = /[.,;:!?)\]}>'"。、）」』]+$/;

/** What the server lets a message carry (`attachments`). */
export interface ChatLimits {
  maxBytes: number;
  maxPerNote: number;
}

/** The types the server serves to be shown in place (files.rs
 *  `is_inline_image`); anything else comes as a download. */
const INLINE_IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Message text as nodes, with `http(s)://` runs as links that open outside
 *  the app (same `_blank` as the HUD's download link). */
function linkify(text: string): Array<Node> {
  const out: Array<Node> = [];
  let last = 0;
  // URL characters only (RFC 3986), so prose glued on in a language without
  // spaces — "…pdf。あとで" — stays prose.
  for (const m of text.matchAll(/https?:\/\/[\w\-.~:/?#[\]@!$&'()*+,;=%]+/g)) {
    let url = m[0];
    const trail = URL_TRAIL.exec(url)?.[0] ?? "";
    url = url.slice(0, url.length - trail.length);
    if (m.index > last) out.push(document.createTextNode(text.slice(last, m.index)));
    const a = document.createElement("a");
    a.href = url;
    a.textContent = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    out.push(a);
    last = m.index + url.length;
  }
  if (last < text.length) out.push(document.createTextNode(text.slice(last)));
  return out;
}

/** Local calendar day of a Unix-seconds timestamp, for grouping. */
function dayKey(ts: number): string {
  const d = new Date(ts * 1000);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** "Today", "Yesterday", or the date, for a day divider. */
function dayLabel(ts: number): string {
  const now = Date.now() / 1000;
  if (dayKey(ts) === dayKey(now)) return t.chatToday;
  if (dayKey(ts) === dayKey(now - 86_400)) return t.chatYesterday;
  return new Date(ts * 1000).toLocaleDateString(locale, {
    month: "short",
    day: "numeric",
    weekday: "short",
  });
}

function reconnectCopy(state: { attempt: number; max: number; offline: boolean }): string {
  if (state.offline) return t.reconnectOffline;
  return state.attempt <= 1 ? t.reconnecting : t.reconnectAttempt(state.attempt, state.max);
}

// ---------------------------------------------------------------------------
// UI manager
// ---------------------------------------------------------------------------

export class UIManager {
  private callbacks: UICallbacks;
  private custom = false; // whether the current color came from the custom picker
  private avatar = ""; // avatar data URL ("" = none, use initial+color)
  private look: Look | null = null; // the built-in look the avatar was rendered from (null = uploaded/none)
  private avatarTab: AvatarTab = "preset";
  private onboardTimer = 0;
  private roomHintTimer = 0;

  /** Running under Tauri: interactive login is possible and the session token
   *  lives in the OS keychain, so localStorage must NOT hold tokens. */
  private tauri: boolean;
  /** The phone layout shows the whole room rather than filling its height. */
  private wholeRoom = false;
  /** Chrome's install prompt, until the install offer has been answered. */
  private installPrompt: BeforeInstallPromptEvent | null = null;

  // Self status flags, mirrored on the exclusive Active / Away / DND control.
  // Server effective priority is in_call > dnd > away; the UI shows one choice
  // (dnd wins over away when both flags are set, e.g. idle while on DND).
  private away = false;
  private dnd = false;

  /** Role the next invite from the panel gets (its segmented control). */
  private inviteRole: InviteRole = "member";
  /** The link created last from the panel, and whether it reached the
   *  clipboard; kept so a locale switch can re-paint the status line and
   *  the list can mark the row. */
  private lastInviteResult: { token: string; copied: boolean } | null = null;

  // Last values for dynamic chrome so a mid-session locale switch can re-paint
  // without round-tripping through main.ts for UI-owned state.
  private lastMuted = true;
  /** Last value pushed to the level meter's ARIA state (0..100), so a 60 Hz
   *  meter loop only touches the DOM when the rounded level actually moves. */
  private lastMicLevelPct = 0;
  private lastCall: CallBanner | null = null;
  private lastScreenSharing = false;
  private lastShareTarget: ShareTarget = null;
  private lastCameraOn = false;
  /** Video tiles by key — see _setTiles. */
  private readonly videoTiles = new Map<string, HTMLButtonElement>();
  /** Key of the video in the corner picture-in-picture. */
  private pipKey = "";
  private lastScreenFullscreen = false;
  private lastScreenReopenVisible = false;
  private lastDock: VideoDock | null = null;
  /** Where the user keeps the video panel (LS_VIDEO_DOCK). */
  private videoDockPref: VideoDock = readVideoDock();
  private lastInvites: InviteEntry[] | null = null;
  private lastNotes: NoteInfo[] = [];
  private lastChatSpace = "";
  private lastChatNewFrom: number | null = null;
  private lastChatCanReact = false;
  /** Cancels an open "+" name input and its layout picker (null when closed). */
  private closeTabPopup: (() => void) | null = null;
  /** The message last sent, to put back in the input if the server refuses it. */
  private sentNote = "";
  private sentFiles: File[] = [];
  /** Where attachments live (`…/files`), and what the server takes; null
   *  when it takes none. */
  private chatFilesUrl = "";
  private chatLimits: ChatLimits | null = null;
  /** What the next message will carry, and the object URLs of its previews. */
  private stagedFiles: File[] = [];
  private stagedPreviews: string[] = [];
  private chatSending = false;
  private lastMembers: MemberEntry[] | null = null;
  private lastReconnect: { attempt: number; max: number; offline: boolean } | null = null;
  private lastUpdateVersion: string | null = null;
  private lastUpdateNotes: ReleaseNotes | null = null;
  private lastLoginBusy = false;
  private lastEmailBusy = false;
  private lastCodeBusy = false;
  /** Address a code was mailed to, while the code step is on screen. */
  private codeSentTo: string | null = null;
  private lastOrgSetupBusy = false;
  /** Where "get the desktop app" points for a guest who can become a member
   *  (see `setGetAppLink`), or `null`. */
  private memberPath: string | null = null;
  private lastInviteIssueBusy = false;
  private lastInviteSendBusy = false;
  /** Org named on the invite step while it is on screen. */
  private inviteSetupOrg: string | null = null;
  /** Outcome shown on the invite step after a send, kept for re-rendering. */
  private inviteSetupOutcome: { sent: string[]; failed: string[] } | null = null;
  /** Whether the auth backend can mail invites (`email` in GET /providers).
   *  Optimistic until told otherwise: the hosted service always can. */
  private emailInvitesAvailable = true;
  private lastTrial: TrialDisplay | null = null;
  private isAdmin = false;
  /** The decoration set the org has up (see `setDecor`). */
  private decor: Decor | null = null;
  /** Billing-lock notice currently shown on the join card, if any. */
  private lastBillingLock: { trial: boolean; admin: boolean } | null = null;
  /** What the signed-in chip shows, kept for re-rendering when the org list
   *  arrives (it comes from a separate, slower request than the session). */
  private lastAuth: AuthDisplay | null = null;
  private lastOrgs: OrgSummary[] = [];
  private lastOrgSlug = "";
  /** The signed-in account's address ("" until GET /orgs answers, or none). */
  private lastEmail = "";
  /** The settings panel's open tab; null while it is closed. */
  private settingsTab: SettingsTab | null = null;
  /** Pending send of a profile edit made in the office. */
  private profileTimer = 0;

  private readonly orgSelect: CustomSelect;
  private readonly micSelect: CustomSelect;
  private readonly speakerSelect: CustomSelect;
  private readonly backgroundSelect: CustomSelect;

  constructor(callbacks: UICallbacks, opts: { tauri: boolean }) {
    this.callbacks = callbacks;
    this.tauri = opts.tauri;
    applyStaticI18n(); // resolve data-i18n* before the user can read the DOM

    this.orgSelect = new CustomSelect(elAuthOrgSelect, {
      onChange: (orgSlug) => this.callbacks.onSwitchOrg(orgSlug),
      ariaLabel: t.orgSwitchAria,
    });
    this.micSelect = new CustomSelect(elMicSelectHost, {
      onChange: (deviceId) => this.callbacks.onMicDeviceChange(deviceId),
      ariaLabel: t.fieldMicrophone,
    });
    this.speakerSelect = new CustomSelect(elSpeakerSelectHost, {
      onChange: (deviceId) => this.callbacks.onSpeakerDeviceChange(deviceId),
      ariaLabel: t.fieldSpeaker,
    });
    this.backgroundSelect = new CustomSelect(elBackgroundSelectHost, {
      onChange: (kind) => void this._chooseBackground(kind),
      ariaLabel: t.fieldCameraBackground,
    });
    this._syncBackgroundSelect();

    this._buildSwatches();
    this._buildAvatarTabs();
    this._restoreFromStorage();
    this._bindForm();
    this._bindServerSettings();
    this._bindLangSwitch();
    this._bindAuth();
    this._bindOrgSetup();
    this._bindInviteSetup();
    this._bindBillingLock();
    this._bindInvitePanel();
    this._bindMembersPanel();
    this._bindDecor();
    this._bindFiles();
    this._bindRenameOrg();
    this._bindSupport();
    this._bindHud();
    this._bindScreenPerm();
    this._bindSettings();
    this._bindReconnect();
    this._bindSidebar();
    this._bindPhone();
    this._refreshAvatar();
    // The browser build signs members in only where its auth server offers
    // it (enableWebSignIn). Under Tauri a stored session may still be on its
    // way in, so the sign-in buttons wait rather than greet a signed-in user
    // with a login form.
    elJoinAuth.addEventListener("input", () => this._renderTermsNote());
    // The webview cannot leave the app, and without a handler it drops a
    // link that asks for a new window: every such link (the terms, a URL in
    // a chat message, an attachment) opens in the OS browser instead.
    if (this.tauri) {
      document.addEventListener("click", (e) => {
        if (!(e.target instanceof Element)) return;
        const a = e.target.closest<HTMLAnchorElement>('a[target="_blank"]');
        if (!a) return;
        e.preventDefault();
        void openExternal(a.href);
      });
    }
    if (this.tauri) this.setAuthRestoring(true);
    else {
      elAuthBlock.setAttribute("hidden", "");
      elHudGetApp.addEventListener("click", (e) => {
        if (this.memberPath || APP_FOR_THIS_OS !== "install") return;
        e.preventDefault();
        void this._install();
      });
      this._renderGetApp();
      // Picking the app is remembered: the next visit tries it unasked.
      elGuestOpenAppLink.addEventListener("click", () => setPrefersApp(true));
    }
  }

  /** Point "get the desktop app" at `url` — the invite page where a guest of
   *  an org that takes members becomes one before installing — or, with
   *  `null`, back at the site's download section. */
  setGetAppLink(url: string | null): void {
    this.memberPath = url;
    if (!this.tauri) this._renderGetApp();
  }

  /** The pill a browser guest gets: the invite page under a label that says it
   *  opens on a sign-in, else whatever this OS can run instead of the tab —
   *  the download section, Chrome's install once it has offered one, or no
   *  pill at all. */
  private _renderGetApp(): void {
    const url = this.memberPath;
    const install = APP_FOR_THIS_OS === "install";
    elHudGetApp.href = url ?? GET_APP_DEFAULT_HREF;
    elHudGetApp.textContent = url ? t.guestBecomeMember : install ? t.guestInstallApp : t.guestGetApp;
    elHudGetApp.hidden = !url && (install ? !this.installPrompt : APP_FOR_THIS_OS === null);
  }

  /** Browser guest entry (web build opened from an invite link): a hint says
   *  what will happen and, with `offerApp`, a member is shown the way into
   *  the app they already have. */
  setGuestMode(on: boolean, offerApp: boolean): void {
    if (on) {
      elGuestHint.textContent = t.guestJoinHint;
      elGuestHint.removeAttribute("hidden");
    } else {
      elGuestHint.setAttribute("hidden", "");
    }
    elGuestOpenApp.hidden = !(on && offerApp && DESKTOP_APP_FOR_THIS_OS);
    this._renderTermsNote();
  }

  /** The terms line under the enter button: on the hosted service, to someone
   *  with no session (about to sign in, or entering as a guest). A self-hosted
   *  server has its own terms, or none. */
  private _renderTermsNote(): void {
    elTermsNote.hidden = this.getAuthUrl() !== HOSTED_AUTH_SERVER || this.lastAuth !== null || !elAuthRestoring.hidden;
  }

  // -------------------------------------------------------------------------
  // State transitions
  // -------------------------------------------------------------------------

  /** Connect attempt in flight: the button becomes Cancel and the pulsing
   *  "Connecting…" line shows — without it a slow guest entry looks like a
   *  dead button. Also re-applies the current locale's labels. */
  private setConnecting(on: boolean): void {
    elJoinBtn.disabled = false;
    if (on) elJoinBtn.dataset.connecting = "true";
    else delete elJoinBtn.dataset.connecting;
    elJoinBtn.textContent = on ? t.cancel : t.enter;
    elJoinStatus.toggleAttribute("hidden", !on);
  }

  /** Enter the office with what the join form holds, as if the user had
   *  pressed its button: same validation (a missing name is pointed at, not
   *  guessed), same persistence, same `onJoin`. For the web sign-in handoff,
   *  whose joined page promises the app opens straight into the office. */
  submitJoin(): void {
    elJoinForm.requestSubmit();
  }

  /** Show the join overlay and hide everything else (leave / error / give-up). */
  showJoin(error?: string): void {
    elJoin.removeAttribute("hidden");
    elReconnect.setAttribute("hidden", "");
    elHud.setAttribute("hidden", "");
    this._closeSettings();
    elJoinProfileSlot.append(elProfileFields);
    elJoinAccountSlot.append(elAuthSession);
    elSidebar.setAttribute("hidden", "");
    elTabs.setAttribute("hidden", "");
    delete document.body.dataset.mtab;
    elInstallOffer.setAttribute("hidden", "");
    this.hideOrgSetup();
    this.hideInviteSetup();
    this.hideInvitePanel();
    this.setCall(null);
    this.hideMoveHint();
    this.setMuteNudge(false);
    this.setConnecting(false);
    if (error) {
      elJoinError.textContent = error;
      elJoinError.removeAttribute("hidden");
    } else {
      elJoinError.setAttribute("hidden", "");
    }
    // Land the keyboard where the user will type (or just hit Enter to rejoin).
    elJoinName.focus();
  }

  /** Hide the overlays and show the HUD + sidebar + tabs (on connection). */
  showSpace(): void {
    elJoin.setAttribute("hidden", "");
    elServerSettings.setAttribute("hidden", "");
    elReconnect.setAttribute("hidden", "");
    elSettingsProfileSlot.append(elProfileFields);
    elSettingsAccountSlot.append(elAuthSession);
    elHud.removeAttribute("hidden");
    elSidebar.removeAttribute("hidden");
    elTabs.removeAttribute("hidden");
    this._showPhoneTab(elChatPanel.hidden ? "office" : "chat");
    this._maybeOfferInstall();
    elJoinError.setAttribute("hidden", "");
    this.setConnecting(false);
    // Join via Enter can leave focus stranded on a now-hidden input. Shortcuts
    // already survive that (isTypingTarget ignores [hidden] subtrees); this
    // clears the stale focus itself, as a guard against WebView focus quirks.
    const ae = document.activeElement;
    if (ae instanceof HTMLElement && ae.closest("[hidden]")) ae.blur();
  }

  /** Show the reconnecting overlay during auto-reconnect backoff. `offline`
   *  means the OS reports no network: retries continue but cost nothing, so
   *  there is no budget worth counting down in front of the user. */
  showReconnecting(attempt: number, max: number, offline = false): void {
    this.lastReconnect = { attempt, max, offline };
    elJoin.setAttribute("hidden", "");
    elHud.setAttribute("hidden", "");
    elSidebar.setAttribute("hidden", "");
    elTabs.setAttribute("hidden", "");
    delete document.body.dataset.mtab;
    elInstallOffer.setAttribute("hidden", "");
    elReconnect.removeAttribute("hidden");
    elReconnectMsg.textContent = reconnectCopy(this.lastReconnect);
  }

  /**
   * Reflect the current mute state on the mic button.
   * aria-pressed semantics: pressed = live (unmuted).
   */
  setMuted(muted: boolean): void {
    this.lastMuted = muted;
    elMic.setAttribute("aria-pressed", muted ? "false" : "true");
    elMicLabel.textContent = muted ? t.muted : t.live;
    elMic.title = muted ? t.micTitleMuted : t.micTitleLive;
    if (!muted) this.setMuteNudge(false);
  }

  /** Fill the audio tab's mic/speaker selects; the answer to
   *  `onOpenAudioSettings`, and again when the language changes. */
  setAudioDevices(
    inputs: { id: string; label: string }[],
    outputs: { id: string; label: string }[],
    selectedMic: string,
    selectedSpeaker: string,
  ): void {
    this._fillDeviceSelect(this.micSelect, inputs, t.fieldMicrophone, selectedMic);
    this._fillDeviceSelect(this.speakerSelect, outputs, t.fieldSpeaker, selectedSpeaker);
  }

  /** Whether the app opens at login, as the OS has it: shows the settings
   *  panel's box (absent until this is called — the browser build never
   *  does) and sets it. */
  setAutostart(enabled: boolean): void {
    elAutostartField.hidden = false;
    elAutostartToggle.checked = enabled;
  }

  /** The audio tab is the one showing. */
  get audioSettingsOpen(): boolean {
    return this.settingsTab === "audio";
  }

  /** Open the settings panel on `tab`. */
  showSettings(tab: SettingsTab): void {
    elSettings.removeAttribute("hidden");
    this._showSettingsTab(tab);
  }

  private _closeSettings(): void {
    this._showSettingsTab(null);
    elSettings.setAttribute("hidden", "");
  }

  /** Switch tabs (null: none, the panel is closing). The tab being left
   *  settles first: the audio tab's mic preview stops, a profile edit goes out. */
  private _showSettingsTab(tab: SettingsTab | null): void {
    const left = this.settingsTab;
    if (left === tab) return;
    this.settingsTab = tab;
    if (left === "audio") {
      this.micSelect.close();
      this.speakerSelect.close();
      this.backgroundSelect.close();
      this.callbacks.onCloseAudioSettings();
    }
    if (left === "profile") this._settleProfile();
    if (left === "account") this.orgSelect.close();
    for (const b of elSettingsTabs.querySelectorAll<HTMLButtonElement>("[data-tab]")) {
      b.setAttribute("aria-pressed", b.dataset.tab === tab ? "true" : "false");
    }
    for (const pane of elSettings.querySelectorAll<HTMLElement>("[data-pane]")) {
      pane.toggleAttribute("hidden", pane.dataset.pane !== tab);
    }
    if (tab === "audio") this.callbacks.onOpenAudioSettings();
  }


  /** Update the input-level meter (0..1) while the audio-settings panel is open.
   *  The percentage drives both the bar width and role="meter"'s aria-valuenow,
   *  so assistive tech reads the same level the bar shows. */
  setMicLevel(level: number): void {
    const pct = Math.round(Math.max(0, Math.min(1, level)) * 100);
    elMicLevelBar.style.width = `${pct}%`;
    if (pct !== this.lastMicLevelPct) {
      this.lastMicLevelPct = pct;
      elMicLevel.setAttribute("aria-valuenow", String(pct));
      elMicLevel.setAttribute("aria-valuetext", `${pct}%`);
    }
  }

  private _fillDeviceSelect(
    select: CustomSelect,
    devices: { id: string; label: string }[],
    kindLabel: string,
    selected: string,
  ): void {
    const options: SelectOption[] = [
      { value: "", label: t.defaultDevice },
      ...devices.map((d, i) => ({
        value: d.id,
        // Labels are blank until the browser has granted mic permission once.
        label: d.label || `${kindLabel} ${i + 1}`,
      })),
    ];
    select.setOptions(options, selected);
  }

  /** (Re-)fill the background select; the picture is offered once one was picked. */
  private _syncBackgroundSelect(): void {
    const options: SelectOption[] = [
      { value: "none", label: t.backgroundNone },
      { value: "blur", label: t.backgroundBlur },
    ];
    if (localStorage.getItem(LS_CAMERA_BACKGROUND_IMAGE)) {
      options.push({ value: "image", label: t.backgroundImage });
    }
    this.backgroundSelect.setOptions(options, localStorage.getItem(LS_CAMERA_BACKGROUND) ?? "none", [
      { label: t.backgroundChoose, onSelect: () => elBackgroundFile.click() },
    ]);
  }

  private async _chooseBackground(kind: string): Promise<void> {
    if (kind === "none") localStorage.removeItem(LS_CAMERA_BACKGROUND);
    else localStorage.setItem(LS_CAMERA_BACKGROUND, kind);
    this.callbacks.onCameraBackgroundChange(await this.savedCameraBackground());
  }

  /** Store a newly picked picture and switch the background to it. */
  private async _setBackgroundFromFile(file: File): Promise<void> {
    const url = URL.createObjectURL(file);
    try {
      localStorage.setItem(LS_CAMERA_BACKGROUND_IMAGE, encodeBackground(await loadImage(url)));
      localStorage.setItem(LS_CAMERA_BACKGROUND, "image");
      this._syncBackgroundSelect();
      this.callbacks.onCameraBackgroundChange(await this.savedCameraBackground());
    } catch {
      this.showToast(t.errBackgroundImage, "error");
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /** The camera background the user last chose, its picture decoded. */
  async savedCameraBackground(): Promise<CameraBackground> {
    const kind = localStorage.getItem(LS_CAMERA_BACKGROUND);
    if (kind === "blur") return { kind: "blur" };
    if (kind === "image") {
      const data = localStorage.getItem(LS_CAMERA_BACKGROUND_IMAGE);
      if (!data) throw new Error("camera background picture is missing from storage");
      return { kind: "image", image: await loadImage(data) };
    }
    return { kind: "none" };
  }

  /** Show a non-fatal error in the join error area. */
  showError(msg: string): void {
    elJoinError.textContent = msg;
    elJoinError.removeAttribute("hidden");
  }

  // -------------------------------------------------------------------------
  // Auth (interactive OAuth login, FR-13)
  // -------------------------------------------------------------------------

  /** The browser build's auth server signs members in: the sign-in block
   *  appears, held on its placeholder until the session cookie has answered. */
  enableWebSignIn(): void {
    elAuthBlock.removeAttribute("hidden");
    this.setAuthRestoring(true);
  }

  /**
   * Hold the sign-in block back while the stored session is being restored.
   * The keychain read — plus, on the first launch of the day, a token-renewal
   * round-trip to the auth server — is asynchronous, and without this every
   * launch opens on "sign in with e-mail", which reads as being signed out.
   * {@link setAuthSession} is the settle point, whichever way it goes.
   */
  setAuthRestoring(active: boolean): void {
    if (!active) {
      elAuthRestoring.setAttribute("hidden", "");
      this._renderTermsNote();
      return;
    }
    elAuthRestoring.removeAttribute("hidden");
    elAuthActions.setAttribute("hidden", "");
    elAuthSession.setAttribute("hidden", "");
    this._renderTermsNote();
  }

  /** Reflect the signed-in state: chip with name/org, or the login buttons. */
  setAuthSession(session: AuthDisplay | null): void {
    this.setAuthRestoring(false);
    this.lastAuth = session;
    elSettingsGuest.toggleAttribute("hidden", session !== null);
    if (session) {
      this._renderAuthChip();
      elAuthSession.removeAttribute("hidden");
      elAuthActions.setAttribute("hidden", "");
    } else {
      this.lastOrgs = [];
      this.lastOrgSlug = "";
      this.lastEmail = "";
      elAuthSession.setAttribute("hidden", "");
      elAuthActions.removeAttribute("hidden");
      // Signing out mid-code-entry would otherwise leave a stale code step.
      this.showEmailStep();
    }
    this._renderTermsNote();
  }

  /**
   * The session's memberships, current org first as the backend orders them.
   * Two or more add switch targets to the chip's org menu (and put the escape
   * hatch on the billing-lock notice). The list arrives from a separate
   * request and may legitimately never come (offline, old backend); the menu
   * then holds just the session's own org.
   */
  setOrgList(orgs: OrgSummary[], currentSlug: string): void {
    this.lastOrgs = orgs;
    this.lastOrgSlug = currentSlug;
    this._renderAuthChip();
    this._renderBillingLockOrgs();
  }

  /** The address of the signed-in account, from the same request as the org
   *  list: shown under the name, which alone cannot tell two accounts apart. */
  setAccountEmail(email: string): void {
    this.lastEmail = email;
    this._renderAuthChip();
  }

  /** Freeze both switch surfaces while a switch is in flight — the refresh
   *  token is single-use, so there is exactly one rotation at a time. */
  setOrgSwitchBusy(busy: boolean): void {
    this.orgSelect.setDisabled(busy);
    for (const btn of elBillingLockOrgsList.querySelectorAll("button")) {
      btn.disabled = busy;
    }
  }

  private _renderAuthChip(): void {
    const session = this.lastAuth;
    if (!session) return;
    const orgLabel = (name: string, role: string) => (role === "admin" ? `${name} (admin)` : name);
    elAuthUser.textContent = session.name;
    elAuthEmail.textContent = this.lastEmail;
    // An account that signed in by mailed code is often named by its address.
    elAuthEmail.toggleAttribute("hidden", !this.lastEmail || this.lastEmail === session.name);
    this.orgSelect.setOptions(
      this.lastOrgs.length >= 2
        ? this.lastOrgs.map((o) => ({ value: o.slug, label: orgLabel(o.name, o.role) }))
        : [{ value: "", label: orgLabel(this.lastOrgs.find((o) => o.slug === this.lastOrgSlug)?.name ?? session.org, session.role) }],
      this.lastOrgs.length >= 2 ? this.lastOrgSlug : "",
      [
        { label: t.newOrgAction, onSelect: () => this.callbacks.onNewOrg() },
        { label: t.signOutAccount, onSelect: () => this.callbacks.onLogout() },
      ],
    );
  }

  /** Disable the login buttons while the browser dance is in flight. */
  setLoginBusy(busy: boolean): void {
    this.lastLoginBusy = busy;
    for (const { button, label, idleText } of OAUTH_LOGINS) {
      button.disabled = busy;
      label.textContent = busy ? t.waitingBrowser : t[idleText];
    }
  }

  /** Disable the address step while a code is being mailed. */
  setEmailBusy(busy: boolean): void {
    this.lastEmailBusy = busy;
    elLoginEmail.disabled = busy;
    elLoginEmailSend.disabled = busy;
    elLoginCodeResend.disabled = busy;
    elLoginEmailSendLabel.textContent = busy ? t.sendingCode : t.sendCode;
  }

  /** Disable the code step while the code is being redeemed. */
  setCodeBusy(busy: boolean): void {
    this.lastCodeBusy = busy;
    elLoginCode.disabled = busy;
    elLoginCodeVerify.disabled = busy;
    elLoginCodeVerifyLabel.textContent = busy ? t.verifyingCode : t.verifyCode;
  }

  /** Swap the address step for the code step once a code is on its way. */
  showCodeStep(email: string): void {
    this.codeSentTo = email;
    elCodeSentMsg.textContent = t.codeSentTo(email);
    elEmailStep.setAttribute("hidden", "");
    elCodeStep.removeAttribute("hidden");
    elLoginCode.value = "";
    elLoginCode.focus();
  }

  /** Back to the address step (wrong address, sign-out, or a fresh start). */
  showEmailStep(): void {
    this.codeSentTo = null;
    elCodeStep.setAttribute("hidden", "");
    elEmailStep.removeAttribute("hidden");
    elLoginCode.value = "";
  }

  /** The address a code was last mailed to, for a resend. */
  getCodeEmail(): string | null {
    return this.codeSentTo;
  }

  /** Fill the display name from the login profile unless the user typed one. */
  prefillName(name: string): void {
    if (!elJoinName.value.trim() && name) {
      elJoinName.value = name;
      this._refreshAvatar();
    }
  }

  /** Open the server-settings dialog (self-host connection details),
   *  optionally landing focus on the field the user must fix. */
  private showServerSettings(focus?: HTMLInputElement): void {
    elServerSettings.removeAttribute("hidden");
    focus?.focus();
  }

  private hideServerSettings(): void {
    elServerSettings.setAttribute("hidden", "");
    this.callbacks.onEndpointsChange();
  }

  private _bindServerSettings(): void {
    elJoinSettingsBtn.addEventListener("click", () => this.showServerSettings());
    elServerSettingsClose.addEventListener("click", () => this.hideServerSettings());
    bindOverlayDismiss(elServerSettings, () => this.hideServerSettings());
  }

  /** Wire the language switchers on the server-settings dialog and settings panel. */
  private _bindLangSwitch(): void {
    this._syncLangSwitch();
    const onClick = (e: Event) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-lang]");
      if (!btn) return;
      const next = btn.dataset.lang;
      if (!isLocale(next)) return;
      if (!setLocale(next)) return;
      this._onLocaleChanged();
    };
    elLangSwitchServerSettings.addEventListener("click", onClick);
    elLangSwitchSettings.addEventListener("click", onClick);
  }

  /** Highlight the active language on both switchers. */
  private _syncLangSwitch(): void {
    for (const root of [elLangSwitchServerSettings, elLangSwitchSettings]) {
      for (const btn of root.querySelectorAll<HTMLButtonElement>("[data-lang]")) {
        const active = btn.dataset.lang === locale;
        btn.classList.toggle("active", active);
        if (active) btn.setAttribute("aria-current", "true");
        else btn.removeAttribute("aria-current");
      }
    }
  }

  /**
   * After `setLocale`: re-apply UI-owned dynamic chrome, then let main.ts
   * rebuild session-dependent strings (roster, call banner, tabs, …).
   */
  private _onLocaleChanged(): void {
    this._syncLangSwitch();
    this._syncSwatchLabels();
    this._syncAvatarEditor();
    this._syncBackgroundSelect();

    // Join / auth / org-setup button labels.
    this.setConnecting(elJoinBtn.dataset.connecting === "true");
    this.setLoginBusy(this.lastLoginBusy);
    this.setEmailBusy(this.lastEmailBusy);
    this.setCodeBusy(this.lastCodeBusy);
    if (this.codeSentTo) elCodeSentMsg.textContent = t.codeSentTo(this.codeSentTo);
    this.setOrgSetupBusy(this.lastOrgSetupBusy);
    this.setInviteIssueBusy(this.lastInviteIssueBusy);
    this.setInviteSendBusy(this.lastInviteSendBusy);
    this._renderInviteSetup();
    this.setBillingLock(this.lastBillingLock);
    this._renderTrial();
    this._renderAuthChip();
    this.setGetAppLink(this.memberPath);

    // HUD chrome that UI owns directly.
    this.setMuted(this.lastMuted);
    this.setSelfStatus(this.away, this.dnd);
    this.setScreenSharing(this.lastScreenSharing);
    this.setCameraOn(this.lastCameraOn);
    this.setScreenFullscreen(this.lastScreenFullscreen);
    this.setScreenReopenVisible(this.lastScreenReopenVisible);
    this._setDock(this.lastDock);

    // Call banner button labels (text itself is re-translated by main).
    if (this.lastCall) {
      const labels = callLabels(this.lastCall);
      elCallAccept.textContent = labels.accept;
      elHangup.textContent = labels.dismiss;
    }

    // Admin panels, if they have data already loaded.
    this._renderInviteResultStatus();
    if (this.lastInvites && !elInvitePanel.hasAttribute("hidden")) {
      this.renderInviteList(this.lastInvites);
    }
    if (this.lastMembers && !elMembersPanel.hasAttribute("hidden")) {
      this.renderMemberList(this.lastMembers);
    }
    this.renderChat(this.lastNotes, this.lastChatSpace, this.lastChatNewFrom, this.lastChatCanReact);

    if (this.lastReconnect && !elReconnect.hasAttribute("hidden")) {
      elReconnectMsg.textContent = reconnectCopy(this.lastReconnect);
    }

    if (this.lastUpdateVersion && !elUpdateBanner.hasAttribute("hidden")) {
      elUpdateText.textContent = t.updateAvailable(this.lastUpdateVersion);
      if (!elUpdateInstall.disabled) {
        elUpdateInstall.textContent = t.updateInstall;
      } else {
        elUpdateInstall.textContent = t.updateDownloading;
      }
      this._renderUpdateNotes();
    }

    // Device selects keep their options; only the "System default" label needs a refresh.
    // main reopens/refills when the panel is open via onLocaleChange if needed.
    this.callbacks.onLocaleChange();
  }

  private _bindAuth(): void {
    // Every sign-in path needs the auth server; resolve it once, complaining
    // in the same way, and hand back null when it isn't set.
    const authUrl = (): string | null => {
      const url = elJoinAuth.value.trim();
      if (!url) {
        this.showError(t.errAuthUrl);
        this.showServerSettings(elJoinAuth);
        return null;
      }
      persistUrlDeviation(LS_AUTH, url, DEFAULT_AUTH_SERVER);
      elJoinError.setAttribute("hidden", "");
      return url;
    };

    for (const { provider, button } of OAUTH_LOGINS) {
      button.addEventListener("click", () => {
        const url = authUrl();
        if (url) this.callbacks.onLogin(provider, url);
      });
    }

    // ── E-mail one-time code ───────────────────────────────────────────────
    const sendCode = (email: string) => {
      const url = authUrl();
      if (!url) return;
      if (!email) {
        this.showError(t.errEmail);
        elLoginEmail.focus();
        return;
      }
      this.callbacks.onEmailStart(email, url);
    };
    elLoginEmailSend.addEventListener("click", () => sendCode(elLoginEmail.value.trim()));
    elLoginEmail.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      // The address input sits inside the join <form>; Enter here means
      // "send me a code", not "submit the form".
      e.preventDefault();
      sendCode(elLoginEmail.value.trim());
    });
    elLoginCodeResend.addEventListener("click", () => sendCode(this.codeSentTo ?? ""));
    elLoginCodeBack.addEventListener("click", () => {
      this.showEmailStep();
      elLoginEmail.focus();
    });

    const verify = () => {
      const url = authUrl();
      if (!url) return;
      const code = sanitizeCode(elLoginCode.value);
      if (code.length !== CODE_LENGTH) {
        this.showError(t.errCode);
        elLoginCode.focus();
        return;
      }
      this.callbacks.onEmailVerify(code, url);
    };
    elLoginCodeVerify.addEventListener("click", verify);
    // Typing/pasting only ever leaves digits in the field, and a full-length
    // code submits itself — the extra click adds nothing. The length cap lives
    // here rather than in a `maxlength`: the browser applies that *before* this
    // handler, so pasting "code: 012 345" would be truncated to its first six
    // characters and sanitize down to nothing.
    elLoginCode.addEventListener("input", () => {
      elLoginCode.value = sanitizeCode(elLoginCode.value);
      if (elLoginCode.value.length === CODE_LENGTH) verify();
    });
    elLoginCode.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      verify();
    });
  }

  /** The auth server base URL as currently configured (Advanced field). */
  getAuthUrl(): string {
    return elJoinAuth.value.trim().replace(/\/+$/, "");
  }

  /** The signaling WebSocket URL as currently configured (Advanced field). */
  getServerUrl(): string {
    return elJoinServer.value.trim();
  }

  // -------------------------------------------------------------------------
  // Org setup (first sign-in without an invite)
  // -------------------------------------------------------------------------

  /** Swap the join form body for the org-name step. `"first"` is the
   *  pending sign-in naming its org (an invitee who signed in before opening
   *  their invite is told where that invite is taken instead); `"another"` is
   *  a signed-in member founding one more, where that hint makes no sense
   *  and "back" just returns to the card. */
  showOrgSetup(mode: "first" | "another" = "first"): void {
    const another = mode === "another";
    elJoinForm.classList.add("org-setup-mode");
    elOrgSetup.removeAttribute("hidden");
    elJoinError.setAttribute("hidden", "");
    elOrgSetupDesc.textContent = another ? t.orgSetupAnotherDesc : t.orgSetupDesc;
    elOrgSetupBack.textContent = another ? t.cancel : t.backToLogin;
    elOrgSetupInvitedHint.toggleAttribute("hidden", another);
    this.setColleagueOrgs([]);
    elOrgSetupName.value = "";
    elOrgSetupName.focus();
  }

  /** Orgs this account could ask to join, above the "name your own" form;
   *  none hides the block. A row already asked says so in place of its
   *  button. */
  setColleagueOrgs(orgs: ColleagueOrgView[]): void {
    elOrgSetupColleagues.toggleAttribute("hidden", orgs.length === 0);
    elOrgSetupColleagueList.replaceChildren(
      ...orgs.map((org) => {
        const li = document.createElement("li");
        const label = document.createElement("div");
        label.className = "colleague-org";
        const name = document.createElement("span");
        name.className = "colleague-org-name";
        name.textContent = org.name;
        const members = document.createElement("span");
        members.className = "colleague-org-members";
        members.textContent = t.colleagueOrgMembers(org.members);
        label.append(name, members);
        li.append(label);
        if (org.requested) {
          const asked = document.createElement("span");
          asked.className = "colleague-org-asked";
          asked.textContent = t.askedToJoin;
          li.append(asked);
        } else {
          const ask = document.createElement("button");
          ask.type = "button";
          ask.className = "ghost-btn";
          ask.textContent = t.askToJoin;
          ask.addEventListener("click", () => {
            ask.disabled = true;
            this.callbacks.onAskToJoin(org.slug);
          });
          li.append(ask);
        }
        return li;
      }),
    );
  }

  /** Return the join form to its normal sign-in state. */
  hideOrgSetup(): void {
    elJoinForm.classList.remove("org-setup-mode");
    elOrgSetup.setAttribute("hidden", "");
    this.setOrgSetupBusy(false);
  }

  /** Freeze the whole step while its request is in flight. Create and back
   *  act on the same provisional token: going back mid-flight would let the
   *  late answer sign the user in behind a screen that no longer expects it. */
  setOrgSetupBusy(busy: boolean): void {
    this.lastOrgSetupBusy = busy;
    elOrgSetupName.disabled = busy;
    elOrgSetupBtn.disabled = busy;
    elOrgSetupBack.disabled = busy;
    elOrgSetupBtn.textContent = busy ? t.creatingOrg : t.createOrg;
  }

  private _bindOrgSetup(): void {
    const submit = () => {
      const name = elOrgSetupName.value.trim();
      if (!name) {
        this.showError(t.errOrgName);
        elOrgSetupName.focus();
        return;
      }
      // A self-hoster holding `ws://host/ws` finds this the only text field on
      // screen; creating a hosted org by that name helps nobody.
      if (/^wss?:\/\//i.test(name)) {
        this.showError(t.errOrgNameIsServerUrl);
        this.showServerSettings(elJoinServer);
        return;
      }
      elJoinError.setAttribute("hidden", "");
      this.callbacks.onCreateOrg(name);
    };
    elOrgSetupBtn.addEventListener("click", submit);
    elOrgSetupName.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      }
    });
    elOrgSetupBack.addEventListener("click", () => this.callbacks.onCancelOrgSetup());
  }

  // -------------------------------------------------------------------------
  // Invite step (right after the org is founded)
  // -------------------------------------------------------------------------

  /** Swap the join form body for the invite step. `org` names the org the
   *  invitees will land in. */
  showInviteSetup(org: string): void {
    this.inviteSetupOrg = org;
    this.inviteSetupOutcome = null;
    elInviteSetupEmails.value = "";
    elJoinForm.classList.add("invite-setup-mode");
    elInviteSetup.removeAttribute("hidden");
    elJoinError.setAttribute("hidden", "");
    this.setHeardFrom("asking");
    this._renderInviteSetup();
    if (this.emailInvitesAvailable) elInviteSetupEmails.focus();
  }

  /** The invite step's question: its choices, the thank-you that replaces
   *  them once answered, or nothing (a backend that doesn't take answers). */
  setHeardFrom(state: "asking" | "answered" | "gone"): void {
    elHeardFrom.toggleAttribute("hidden", state === "gone");
    elHeardFromOptions.toggleAttribute("hidden", state !== "asking");
    elHeardFromThanks.toggleAttribute("hidden", state !== "answered");
  }

  hideInviteSetup(): void {
    this.inviteSetupOrg = null;
    elJoinForm.classList.remove("invite-setup-mode");
    elInviteSetup.setAttribute("hidden", "");
    this.setInviteSendBusy(false);
  }

  /** Whether the invite step and the admin panel offer sending by e-mail.
   *  Without a mailer the link/code path is the only one, so it takes the lead. */
  setEmailInvitesAvailable(available: boolean): void {
    this.emailInvitesAvailable = available;
    elInviteSetup.classList.toggle("no-email", !available);
    // The panel: nothing to choose without a mailer, so the method cards go
    // and the link path gets a heading plus a note on why it stands alone.
    if (available) {
      elInviteMethodField.removeAttribute("hidden");
      elInviteLinkHead.setAttribute("hidden", "");
      elInviteNoEmail.setAttribute("hidden", "");
    } else {
      elInviteMethodField.setAttribute("hidden", "");
      elInviteLinkHead.removeAttribute("hidden");
      elInviteNoEmail.removeAttribute("hidden");
      this._setInviteMethod("link");
    }
    this._renderInviteSetup();
  }

  /** Both e-mail send buttons share one busy state: there is one request. */
  setInviteSendBusy(busy: boolean): void {
    this.lastInviteSendBusy = busy;
    elInviteSetupSend.disabled = busy;
    elInviteSetupEmails.disabled = busy;
    elInviteEmailSend.disabled = busy;
    elInviteEmail.disabled = busy;
    elInviteSetupSend.textContent = busy ? t.sendingInvites : t.sendInvites;
    elInviteEmailSend.textContent = busy ? t.sendingInvites : t.sendInvites;
  }

  /** Report a send from the invite step: what went out, what didn't. Once
   *  something was sent, entering the office becomes the primary action. */
  showInviteSetupOutcome(sent: string[], failed: string[]): void {
    this.inviteSetupOutcome = { sent, failed };
    if (sent.length > 0) elInviteSetupEmails.value = failed.join(", ");
    this._renderInviteSetup();
  }

  private _renderInviteSetup(): void {
    if (this.inviteSetupOrg === null) return;
    elInviteSetupDesc.textContent = this.emailInvitesAvailable
      ? t.inviteSetupDesc(this.inviteSetupOrg)
      : t.inviteSetupDescNoEmail(this.inviteSetupOrg);
    // Which button leads: sending, until something has been sent; the copy
    // button when the backend can't mail at all.
    const sentSome = (this.inviteSetupOutcome?.sent.length ?? 0) > 0;
    const copyLeads = !this.emailInvitesAvailable && !sentSome;
    elInviteSetupCopy.classList.toggle("setup-primary", copyLeads);
    elInviteSetupCopy.classList.toggle("ghost-btn", !copyLeads);
    elInviteSetupEnter.classList.toggle("setup-primary", sentSome);
    elInviteSetupEnter.classList.toggle("ghost-btn", !sentSome);
    const outcome = this.inviteSetupOutcome;
    if (!outcome) {
      elInviteSetupStatus.setAttribute("hidden", "");
      return;
    }
    const lines: string[] = [];
    if (outcome.sent.length > 0) lines.push(t.invitesSentTo(outcome.sent.join(", ")));
    if (outcome.failed.length > 0) lines.push(t.invitesFailedFor(outcome.failed.join(", ")));
    elInviteSetupStatus.textContent = lines.join(" ");
    elInviteSetupStatus.removeAttribute("hidden");
  }

  private _bindInviteSetup(): void {
    elInviteSetupSend.addEventListener("click", () => {
      const emails = parseEmailList(elInviteSetupEmails.value);
      if (emails.length === 0) {
        this.showError(t.errInviteEmails);
        elInviteSetupEmails.focus();
        return;
      }
      elJoinError.setAttribute("hidden", "");
      this.callbacks.onSendInviteEmails(emails, "member", "setup");
    });
    elInviteSetupCopy.addEventListener("click", () => this.callbacks.onCopyInviteLink());
    elHeardFromOptions.addEventListener("click", (e) => {
      const source = (e.target as HTMLElement).closest("button")?.dataset.source;
      if (!source) return;
      this.setHeardFrom("answered");
      this.callbacks.onHeardFrom(source);
    });
    // Leaving the step is entering the office: the join form still holds the
    // name/color the founder chose, and its submit handler does the rest.
    elInviteSetupEnter.addEventListener("click", () => {
      this.hideInviteSetup();
      elJoinForm.requestSubmit();
    });
  }

  // -------------------------------------------------------------------------
  // Trial countdown (hosted; shown on the join card and, to admins, in the
  // sidebar where a click opens billing)
  // -------------------------------------------------------------------------

  setTrialStatus(trial: TrialDisplay | null): void {
    this.lastTrial = trial;
    this._renderTrial();
  }

  private _renderTrial(): void {
    const trial = this.lastTrial;
    if (!trial) {
      elAuthTrial.setAttribute("hidden", "");
      elTrialPill.setAttribute("hidden", "");
      return;
    }
    const text = trial.daysLeft <= 0 ? t.trialEndsToday : t.trialDaysLeft(trial.daysLeft);
    elAuthTrial.textContent = text;
    elAuthTrial.removeAttribute("hidden");
    elTrialPill.textContent = text;
    elTrialPill.classList.toggle("urgent", trial.daysLeft <= 3);
    // Only an admin can act on it (the pill opens the Stripe portal).
    if (this.isAdmin) elTrialPill.removeAttribute("hidden");
    else elTrialPill.setAttribute("hidden", "");
  }

  // -------------------------------------------------------------------------
  // Billing lock (org's trial ended / subscription lapsed; hosted only)
  // -------------------------------------------------------------------------

  /**
   * Swap the join form body for the billing-lock notice, or restore it (null).
   * `trial` picks the copy (trial just ended vs. payment lapsed); `admin` adds
   * the Stripe portal CTA — members are pointed at their admin instead.
   */
  setBillingLock(lock: { trial: boolean; admin: boolean } | null): void {
    this.lastBillingLock = lock;
    if (!lock) {
      elJoinForm.classList.remove("billing-lock-mode");
      elBillingLock.setAttribute("hidden", "");
      return;
    }
    elJoinForm.classList.add("billing-lock-mode");
    elBillingLockTitle.textContent = lock.trial ? t.billingLockTrialTitle : t.billingLockInactiveTitle;
    elBillingLockDesc.textContent = lock.admin
      ? (lock.trial ? t.billingLockAdminTrialDesc : t.billingLockAdminInactiveDesc)
      : t.billingLockMemberDesc;
    if (lock.admin) {
      elBillingLockCta.textContent = lock.trial ? t.billingLockSubscribe : t.billingLockUpdate;
      elBillingLockCta.removeAttribute("hidden");
    } else {
      elBillingLockCta.setAttribute("hidden", "");
    }
    this._renderBillingLockOrgs();
    elBillingLock.removeAttribute("hidden");
    elJoinError.setAttribute("hidden", "");
  }

  /** The way out of a locked org: one button per *other* membership. */
  private _renderBillingLockOrgs(): void {
    const others = this.lastOrgs.filter((o) => o.slug !== this.lastOrgSlug);
    if (!this.lastBillingLock || others.length === 0) {
      elBillingLockOrgs.setAttribute("hidden", "");
      elBillingLockOrgsList.replaceChildren();
      return;
    }
    elBillingLockOrgsList.replaceChildren(
      ...others.map((org) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ghost-btn";
        btn.textContent = org.name;
        btn.addEventListener("click", () => this.callbacks.onSwitchOrg(org.slug));
        return btn;
      }),
    );
    elBillingLockOrgs.removeAttribute("hidden");
  }

  private _bindBillingLock(): void {
    elBillingLockCta.addEventListener("click", () => this.callbacks.onOpenBilling());
  }

  // -------------------------------------------------------------------------
  // Invite management panel (admin)
  // -------------------------------------------------------------------------

  /** Show / hide the admin-only gear menu (role=admin sessions only).
   *  The billing entry is shown for any admin; it reports gracefully if the
   *  deployment has no billing configured (self-host), so the client needn't
   *  know whether billing is on. */
  setAdminVisible(isAdmin: boolean): void {
    this.isAdmin = isAdmin;
    this._renderTrial();
    if (isAdmin) {
      elAdminMenuBtn.removeAttribute("hidden");
      elRosterInviteBtn.removeAttribute("hidden");
    } else {
      elAdminMenuBtn.setAttribute("hidden", "");
      elRosterInviteBtn.setAttribute("hidden", "");
      this._setAdminMenuOpen(false);
    }
  }

  private _setAdminMenuOpen(open: boolean): void {
    if (open) {
      elAdminMenu.removeAttribute("hidden");
    } else {
      elAdminMenu.setAttribute("hidden", "");
    }
    elAdminMenuBtn.setAttribute("aria-expanded", open ? "true" : "false");
  }

  showInvitePanel(): void {
    elInvitePanel.removeAttribute("hidden");
    elInvitePanelError.setAttribute("hidden", "");
    this.lastInviteResult = null;
    elInviteResult.setAttribute("hidden", "");
    elInviteLinkIdle.removeAttribute("hidden");
    elInviteCount.setAttribute("hidden", "");
    elInviteList.replaceChildren();
    this._setInviteMethod("mail");
  }

  hideInvitePanel(): void {
    elInvitePanel.setAttribute("hidden", "");
  }

  private _setInviteRole(role: InviteRole): void {
    this.inviteRole = role;
    for (const btn of elInviteRoleGroup.querySelectorAll<HTMLButtonElement>("[data-role]")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.role === role));
    }
  }

  /** Show one method's form. Without a mailer only the link path exists. */
  private _setInviteMethod(method: InviteMethod): void {
    if (!this.emailInvitesAvailable) method = "link";
    for (const btn of elInviteMethodGroup.querySelectorAll<HTMLButtonElement>("[data-method]")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.method === method));
    }
    if (method === "mail") {
      elInviteMail.removeAttribute("hidden");
      elInviteLink.setAttribute("hidden", "");
    } else {
      elInviteMail.setAttribute("hidden", "");
      elInviteLink.removeAttribute("hidden");
    }
  }

  setInviteIssueBusy(busy: boolean): void {
    this.lastInviteIssueBusy = busy;
    elInviteIssueBtn.disabled = busy;
    elInviteIssueAgainBtn.disabled = busy;
    elInviteIssueBtn.textContent = busy ? t.creatingInviteLink : t.createInviteLink;
  }

  showInvitePanelError(msg: string): void {
    elInvitePanelError.textContent = msg;
    elInvitePanelError.removeAttribute("hidden");
  }

  /** After a send from the panel: keep only the addresses that failed. */
  showInvitePanelSendOutcome(sent: string[], failed: string[]): void {
    if (sent.length > 0) elInviteEmail.value = failed.join(", ");
  }

  /** Show the link just created from the panel in place of the create
   *  button. `copied` says whether it already reached the clipboard. */
  showInviteResult(token: string, copied: boolean): void {
    this.lastInviteResult = { token, copied };
    elInviteResultLink.textContent = inviteLinkUrl(this.getAuthUrl(), token);
    this._renderInviteResultStatus();
    elInviteLinkIdle.setAttribute("hidden", "");
    elInviteResult.removeAttribute("hidden");
  }

  private _renderInviteResultStatus(): void {
    if (!this.lastInviteResult) return;
    elInviteResultStatus.textContent = this.lastInviteResult.copied
      ? t.inviteLinkReady
      : t.inviteLinkReadyNoClipboard;
  }

  /** Rebuild the pending-invite list: each row says how the invite went out
   *  (mailed to an address, or a link to share), its role, expiry and who
   *  issued it. Link rows can be copied again; every row can be revoked. */
  renderInviteList(invites: InviteEntry[]): void {
    this.lastInvites = invites;
    elInviteList.replaceChildren();
    if (invites.length === 0) {
      elInviteCount.setAttribute("hidden", "");
      const li = document.createElement("li");
      li.className = "invite-empty";
      li.textContent = t.noActiveInvites;
      elInviteList.appendChild(li);
      return;
    }
    elInviteCount.textContent = String(invites.length);
    elInviteCount.removeAttribute("hidden");
    for (const inv of invites) {
      const byMail = inv.email !== null;
      const li = document.createElement("li");
      li.className = "invite-row";
      if (inv.token === this.lastInviteResult?.token) li.classList.add("is-fresh");
      li.appendChild(spriteIcon(byMail ? "i-mail" : "i-link", "invite-row-icon"));

      const main = document.createElement("div");
      main.className = "invite-row-main";
      const primary = document.createElement("span");
      primary.className = "invite-row-primary";
      primary.textContent = inv.email ?? t.inviteLinkLabel;
      main.appendChild(primary);

      const meta = document.createElement("span");
      meta.className = "invite-row-meta";
      const expiry = new Date(inv.expiresAt * 1000).toLocaleString(locale, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
      const parts = [inv.role === "admin" ? t.roleAdmin : t.roleMember, t.inviteExpiresAt(expiry)];
      if (inv.creator) parts.push(byMail ? t.inviteSentBy(inv.creator) : t.inviteCreatedBy(inv.creator));
      meta.textContent = parts.join(" · ");
      main.appendChild(meta);
      // The row truncates on narrow panels; the tooltip repeats what is shown
      // rather than leaking the invite token into a hover.
      li.title = `${primary.textContent} · ${meta.textContent}`;
      li.appendChild(main);

      if (!byMail) {
        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "invite-row-copy-btn";
        copyBtn.textContent = t.copy;
        copyBtn.addEventListener("click", () =>
          copyToClipboard(copyBtn, inviteLinkUrl(this.getAuthUrl(), inv.token), t.copy),
        );
        li.appendChild(copyBtn);
      }

      const revoke = document.createElement("button");
      revoke.type = "button";
      revoke.className = "invite-revoke-btn";
      revoke.textContent = t.revokeInvite;
      revoke.addEventListener("click", () => this.callbacks.onRevokeInvite(inv.token));
      li.appendChild(revoke);

      elInviteList.appendChild(li);
    }
  }

  // -------------------------------------------------------------------------
  // Member management panel (admin)
  // -------------------------------------------------------------------------

  showMembersPanel(): void {
    elMembersPanel.removeAttribute("hidden");
    elMembersPanelError.setAttribute("hidden", "");
    elMemberList.replaceChildren();
  }

  hideMembersPanel(): void {
    elMembersPanel.setAttribute("hidden", "");
  }

  showMembersPanelError(msg: string): void {
    elMembersPanelError.textContent = msg;
    elMembersPanelError.removeAttribute("hidden");
  }

  /** Rebuild the member list. Removal is two-step (arm, then confirm) so a
   *  stray click can't kick someone; re-rendering resets any armed button. */
  renderMemberList(members: MemberEntry[]): void {
    this.lastMembers = members;
    elMemberList.replaceChildren();
    for (const m of members) {
      const li = document.createElement("li");
      li.className = "invite-row member-row";

      const role = document.createElement("span");
      role.className = "invite-row-role";
      role.textContent = m.role === "admin" ? t.roleAdmin : t.roleMember;
      li.appendChild(role);

      const name = document.createElement("span");
      name.className = "invite-row-meta member-row-name";
      name.textContent = m.isSelf ? t.youName(m.name) : m.name;
      name.title = m.subject;
      li.appendChild(name);

      if (!m.isSelf) {
        const toRole = m.role === "admin" ? "member" : "admin";
        const setRole = document.createElement("button");
        setRole.type = "button";
        setRole.className = "invite-row-copy-btn";
        setRole.textContent = toRole === "admin" ? t.makeAdmin : t.makeMember;
        setRole.addEventListener("click", () => {
          setRole.disabled = true;
          this.callbacks.onSetMemberRole(m.subject, toRole);
        });
        li.appendChild(setRole);

        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "invite-revoke-btn";
        remove.textContent = t.removeMember;
        remove.addEventListener("click", () => {
          if (remove.dataset.armed) {
            this.callbacks.onRemoveMember(m.subject);
          } else {
            remove.dataset.armed = "1";
            remove.textContent = t.confirmRemoveMember;
          }
        });
        li.appendChild(remove);
      }

      elMemberList.appendChild(li);
    }
  }

  private _bindMembersPanel(): void {
    elMembersPanelBtn.addEventListener("click", () => {
      this._setAdminMenuOpen(false);
      this.callbacks.onOpenMembersPanel();
    });
    elMembersPanelClose.addEventListener("click", () => this.hideMembersPanel());
    bindOverlayDismiss(elMembersPanel, () => this.hideMembersPanel());
  }

  // -------------------------------------------------------------------------
  // Rename the organization (admin)
  // -------------------------------------------------------------------------

  hideRenameOrg(): void {
    elRenameOrgPanel.setAttribute("hidden", "");
  }

  /** The rename was refused or didn't get through: let the admin try again. */
  showRenameOrgError(msg: string): void {
    elRenameOrgSave.disabled = false;
    elRenameOrgError.textContent = msg;
    elRenameOrgError.removeAttribute("hidden");
  }

  // -------------------------------------------------------------------------
  // Contact support (settings panel)
  // -------------------------------------------------------------------------

  /** Offer "Contact support" in the settings panel: for a signed-in member
   *  whose auth backend has a support address. */
  setSupportAvailable(available: boolean): void {
    elSupportOpen.hidden = !available;
    if (!available) elSupportPanel.setAttribute("hidden", "");
  }

  /** Delivered: clear the draft and say where the answer will come. */
  showSupportSent(): void {
    elSupportMessage.value = "";
    elSupportMessage.disabled = false;
    elSupportSend.disabled = false;
    elSupportSent.removeAttribute("hidden");
  }

  /** Not delivered: the draft stays for another try. */
  showSupportError(msg: string): void {
    elSupportMessage.disabled = false;
    elSupportSend.disabled = false;
    elSupportError.textContent = msg;
    elSupportError.removeAttribute("hidden");
  }

  private _bindSupport(): void {
    const hide = () => elSupportPanel.setAttribute("hidden", "");
    elSupportOpen.addEventListener("click", () => {
      // Through the settings panel's own close, so its mic preview stops.
      this._closeSettings();
      elSupportSent.setAttribute("hidden", "");
      elSupportError.setAttribute("hidden", "");
      elSupportPanel.removeAttribute("hidden");
      elSupportMessage.focus();
    });
    elSupportSend.addEventListener("click", () => {
      const message = elSupportMessage.value.trim();
      if (!message) {
        elSupportMessage.focus();
        return;
      }
      elSupportMessage.disabled = true;
      elSupportSend.disabled = true;
      elSupportSent.setAttribute("hidden", "");
      elSupportError.setAttribute("hidden", "");
      this.callbacks.onSendSupport(message);
    });
    elSupportClose.addEventListener("click", hide);
    bindOverlayDismiss(elSupportPanel, hide);
  }

  /** The org's decorations as the server reports them; `undefined` when it
   *  is from before decorations, and the menu has no entry for them. */
  setDecor(decor: Decor | null | undefined): void {
    elDecorBtn.hidden = decor === undefined;
    this.decor = decor ?? null;
    this._markDecorNew(decor !== undefined && localStorage.getItem(LS_DECOR_SEEN) === null);
  }

  /** Point an admin at the decorations until they have opened them once: a
   *  dot on the gear, and NEW on the menu entry. */
  private _markDecorNew(fresh: boolean): void {
    elDecorNew.hidden = !fresh;
    elAdminMenuBtn.classList.toggle("has-new", fresh);
  }

  /** The decorations panel: a thumbnail per set (and one for none); picking
   *  one puts it up for everyone and closes the panel. */
  private _bindDecor(): void {
    const hide = () => elDecorPanel.setAttribute("hidden", "");
    const choices = [null, ...DECORS].map((decor) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "layout-choice";
      button.setAttribute("role", "radio");
      const canvas = document.createElement("canvas");
      const label = document.createElement("span");
      button.append(canvas, label);
      button.addEventListener("click", () => {
        hide();
        if (decor !== this.decor) this.callbacks.onSetDecor(decor);
      });
      elDecorChoices.appendChild(button);
      return { decor, button, canvas, label };
    });
    elDecorBtn.addEventListener("click", () => {
      this._setAdminMenuOpen(false);
      localStorage.setItem(LS_DECOR_SEEN, "1");
      this._markDecorNew(false);
      elDecorPanel.removeAttribute("hidden");
      for (const c of choices) {
        c.button.setAttribute("aria-checked", String(c.decor === this.decor));
        c.label.textContent = t.decorNames[c.decor ?? "none"]; // in the language of the moment
        paintLayoutPreview(c.canvas, "meeting", c.decor);
      }
    });
    elDecorClose.addEventListener("click", hide);
    bindOverlayDismiss(elDecorPanel, hide);
  }

  private _bindFiles(): void {
    const hide = () => elFilesPanel.setAttribute("hidden", "");
    elFilesClose.addEventListener("click", hide);
    bindOverlayDismiss(elFilesPanel, hide);
  }

  private _bindRenameOrg(): void {
    elRenameOrgBtn.addEventListener("click", () => {
      this._setAdminMenuOpen(false);
      elRenameOrgName.value = elOrgName.textContent ?? "";
      elRenameOrgSave.disabled = false;
      elRenameOrgError.setAttribute("hidden", "");
      elRenameOrgPanel.removeAttribute("hidden");
      elRenameOrgName.focus();
      elRenameOrgName.select();
    });
    const submit = () => {
      const name = elRenameOrgName.value.trim();
      if (!name) {
        this.showRenameOrgError(t.errOrgName);
        elRenameOrgName.focus();
        return;
      }
      if (name === elOrgName.textContent) {
        this.hideRenameOrg();
        return;
      }
      elRenameOrgSave.disabled = true;
      elRenameOrgError.setAttribute("hidden", "");
      this.callbacks.onRenameOrg(name);
    };
    elRenameOrgSave.addEventListener("click", submit);
    elRenameOrgName.addEventListener("keydown", (e) => {
      // Enter that confirms an IME conversion is not a submit.
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        if (!elRenameOrgSave.disabled) submit();
      }
    });
    elRenameOrgClose.addEventListener("click", () => this.hideRenameOrg());
    bindOverlayDismiss(elRenameOrgPanel, () => this.hideRenameOrg());
  }

  private _bindInvitePanel(): void {
    elAdminMenuBtn.addEventListener("click", (e) => {
      e.stopPropagation(); // keep the document close-handler from undoing the toggle
      this._setAdminMenuOpen(elAdminMenu.hasAttribute("hidden"));
    });
    document.addEventListener("click", (e) => {
      if (!elAdminMenu.contains(e.target as Node)) this._setAdminMenuOpen(false);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this._setAdminMenuOpen(false);
    });
    elInvitePanelBtn.addEventListener("click", () => {
      this._setAdminMenuOpen(false);
      this.callbacks.onOpenInvitePanel();
    });
    elRosterInviteBtn.addEventListener("click", () => {
      this.callbacks.onOpenInvitePanel();
    });
    elBillingBtn.addEventListener("click", () => {
      this._setAdminMenuOpen(false);
      this.callbacks.onOpenBilling();
    });
    elTrialPill.addEventListener("click", () => this.callbacks.onOpenBilling());
    const sendFromPanel = () => {
      const emails = parseEmailList(elInviteEmail.value);
      if (emails.length === 0) {
        this.showInvitePanelError(t.errInviteEmails);
        elInviteEmail.focus();
        return;
      }
      elInvitePanelError.setAttribute("hidden", "");
      this.callbacks.onSendInviteEmails(emails, this.inviteRole, "panel");
    };
    elInviteEmailSend.addEventListener("click", sendFromPanel);
    elInviteEmail.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        sendFromPanel();
      }
    });
    elInvitePanelClose.addEventListener("click", () => this.hideInvitePanel());
    bindOverlayDismiss(elInvitePanel, () => this.hideInvitePanel());
    for (const btn of elInviteRoleGroup.querySelectorAll<HTMLButtonElement>("[data-role]")) {
      btn.addEventListener("click", () =>
        this._setInviteRole(btn.dataset.role === "admin" ? "admin" : "member"),
      );
    }
    for (const btn of elInviteMethodGroup.querySelectorAll<HTMLButtonElement>("[data-method]")) {
      btn.addEventListener("click", () =>
        this._setInviteMethod(btn.dataset.method === "link" ? "link" : "mail"),
      );
    }
    const issue = () => this.callbacks.onIssueInvite(this.inviteRole);
    elInviteIssueBtn.addEventListener("click", issue);
    elInviteIssueAgainBtn.addEventListener("click", issue);
    elInviteCopyLink.addEventListener("click", () => {
      if (!this.lastInviteResult) return;
      copyToClipboard(
        elInviteCopyLink,
        inviteLinkUrl(this.getAuthUrl(), this.lastInviteResult.token),
        t.copy,
      );
    });
  }

  // -------------------------------------------------------------------------
  // Ambient prompts
  // -------------------------------------------------------------------------

  /** Show the first-run movement hint. */
  showMoveHint(): void {
    window.clearTimeout(this.onboardTimer);
    elOnboard.classList.remove("fading");
    elOnboard.removeAttribute("hidden");
  }

  /** Fade out and remove the movement hint (called on first movement). */
  hideMoveHint(): void {
    if (elOnboard.hasAttribute("hidden")) return;
    elOnboard.classList.add("fading");
    this.onboardTimer = window.setTimeout(() => {
      elOnboard.setAttribute("hidden", "");
    }, 650);
  }

  /** Show the meeting-room hint for a few seconds on every entry. */
  showRoomHint(): void {
    window.clearTimeout(this.roomHintTimer);
    elRoomHint.removeAttribute("hidden");
    this.roomHintTimer = window.setTimeout(() => this.hideRoomHint(), ROOM_HINT_MS);
  }

  /** Hide it early (on walking back out, or leaving the space). */
  hideRoomHint(): void {
    window.clearTimeout(this.roomHintTimer);
    elRoomHint.setAttribute("hidden", "");
  }

  /** Toggle the "someone's nearby — unmute to talk" nudge + mic pulse. */
  setMuteNudge(visible: boolean): void {
    if (visible) {
      elNudge.removeAttribute("hidden");
      elMic.classList.add("attention");
    } else {
      elNudge.setAttribute("hidden", "");
      elMic.classList.remove("attention");
    }
  }

  // -------------------------------------------------------------------------
  // Sidebar roster (org scope, FR-02/03)
  // -------------------------------------------------------------------------

  /** Set the org name shown atop the sidebar. Long names ellipsize, so the
   *  tooltip is the only way to read one in full. */
  setOrgName(name: string): void {
    elOrgName.textContent = name;
    elOrgName.title = name;
  }

  /** Rebuild the member list. `entries` is prepared by main.ts (incl. self). */
  renderRoster(entries: RosterEntry[]): void {
    elRoster.replaceChildren();
    for (const e of entries) {
      const li = document.createElement("li");
      li.className = "roster-row";
      li.dataset.tone = e.tone;
      if (e.isSelf) li.classList.add("is-self");
      if (e.tone === "offline") li.classList.add("is-offline");

      const dot = document.createElement("span");
      dot.className = "roster-dot";
      if (e.avatar) {
        dot.classList.add("has-avatar");
        dot.style.background = `url("${e.avatar}") center / cover, ${e.color}`;
      } else {
        dot.style.background = e.color;
      }
      li.appendChild(dot);

      const text = document.createElement("span");
      text.className = "roster-text";
      const nm = document.createElement("span");
      nm.className = "roster-name";
      nm.textContent = e.isSelf ? t.youName(e.name) : e.name;
      // Both lines ellipsize in the narrow sidebar — tooltips carry the rest.
      nm.title = nm.textContent;
      const st = document.createElement("span");
      st.className = "roster-status";
      st.textContent = e.missed
        ? t.missedCall(
            new Date(e.missed.at).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }),
            e.missed.count,
          )
        : e.label;
      st.title = st.textContent;
      if (e.missed) li.classList.add("has-missed");
      text.append(nm, st);
      li.appendChild(text);

      if (e.isSelf) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "self-settings-btn";
        btn.title = t.settingsTitle;
        btn.setAttribute("aria-label", t.settingsTitle);
        btn.innerHTML = GEAR_SVG;
        li.appendChild(btn);
        li.addEventListener("click", () => this.showSettings("profile"));
      }

      // A row with a missed call has no room for a third button.
      if (e.canWave && !e.missed) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "page-btn wave-btn";
        btn.title = t.waveTitle(e.name);
        btn.setAttribute("aria-label", t.waveTitle(e.name));
        btn.textContent = "👋";
        btn.addEventListener("click", () => this.callbacks.onWave(e.id));
        li.appendChild(btn);
      }

      if (e.canPage) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "page-btn";
        const title = e.joins ? t.joinAskTitle(e.name) : t.callTitle(e.name);
        btn.title = title;
        btn.setAttribute("aria-label", title);
        btn.textContent = e.joins ? t.joinAskBtn : e.missed ? t.callBackBtn : t.callBtn;
        btn.addEventListener("click", () => this.callbacks.onPage(e.id));
        li.appendChild(btn);
      }

      if (e.missed) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "missed-dismiss";
        btn.title = t.missedDismiss;
        btn.setAttribute("aria-label", t.missedDismiss);
        btn.textContent = "×";
        btn.addEventListener("click", () => this.callbacks.onDismissMissed(e.id));
        li.appendChild(btn);
      }

      elRoster.appendChild(li);
    }

    // Empty floor: a gentle hint instead of a bare one-row list.
    if (entries.length <= 1) {
      const hint = document.createElement("li");
      hint.className = "roster-empty";
      hint.textContent = t.rosterEmpty;
      elRoster.appendChild(hint);
    }
  }

  /**
   * Reflect the self away/dnd flags on the exclusive status control.
   * Exactly one of Active / Away / DND is checked (DND wins if both flags are set).
   */
  setSelfStatus(away: boolean, dnd: boolean): void {
    this.away = away;
    this.dnd = dnd;
    const mode: "active" | "away" | "dnd" = dnd ? "dnd" : away ? "away" : "active";
    elStatusActive.setAttribute("aria-checked", mode === "active" ? "true" : "false");
    elStatusAway.setAttribute("aria-checked", mode === "away" ? "true" : "false");
    elStatusDnd.setAttribute("aria-checked", mode === "dnd" ? "true" : "false");
  }

  /**
   * User picked one of the exclusive status choices. Maps to wire flags and
   * toasts when DND is entered or left (easy to miss on an always-on tool).
   */
  private _selectStatus(away: boolean, dnd: boolean): void {
    if (this.away === away && this.dnd === dnd) return;
    const wasDnd = this.dnd;
    this.setSelfStatus(away, dnd);
    this.callbacks.onSetStatus(away, dnd);
    if (dnd && !wasDnd) this.showToast(t.dndEnabled);
    else if (!dnd && wasDnd) this.showToast(t.dndDisabled);
  }

  // -------------------------------------------------------------------------
  // Space tabs (FR-05)
  // -------------------------------------------------------------------------

  /** Rebuild the space tabs from the catalog, marking the current one active,
   *  and show the HUD's lock button while the current one is ours. */
  renderTabs(spaces: SpaceDescriptor[], currentSpaceId: string): void {
    // A popup lives outside the tab row, so rebuilding the row won't take it along.
    this.closeTabPopup?.();
    elTabs.replaceChildren();
    for (const sp of spaces) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "tab";
      b.dataset.kind = sp.kind;
      if (sp.id === currentSpaceId) {
        b.classList.add("active");
        b.setAttribute("aria-current", "true");
      }
      const label = spaceLabel(sp.id, sp.name);
      if (sp.locked) {
        b.dataset.locked = "";
        b.innerHTML = lockSvg(true, 12);
      }
      b.append(label);
      b.title =
        sp.locked && !sp.mine ? t.lockedTitle(label) : sp.kind === "team" ? t.teamTitle(label) : label;
      b.addEventListener("click", () => {
        if (sp.id !== currentSpaceId) this.callbacks.onEnterSpace(sp.id);
      });
      elTabs.appendChild(b);

      // Only an empty space is deleted, and we are standing in the current one.
      if (sp.removable && sp.id !== currentSpaceId) {
        b.classList.add("has-delete");
        const del = document.createElement("button");
        del.type = "button";
        del.className = "tab-delete";
        del.textContent = "×";
        del.title = t.deleteSpaceTitle(label);
        del.setAttribute("aria-label", del.title);
        del.addEventListener("click", () => this._confirmDeleteSpace(sp.id, label, del));
        elTabs.appendChild(del);
      }
    }

    // "+" — create a new team space via a small inline input.
    const add = document.createElement("button");
    add.type = "button";
    add.className = "tab tab-add";
    add.textContent = "+";
    add.title = t.createTeam;
    add.setAttribute("aria-label", t.createTeam);
    add.addEventListener("click", () => this._beginCreateSpace(add));
    elTabs.appendChild(add);

    // The row scrolls horizontally once it overflows; keep the current space visible.
    elTabs.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });

    const current = spaces.find((sp) => sp.id === currentSpaceId);
    elSpaceLock.toggleAttribute("hidden", !current?.mine);
    const locked = current?.locked === true;
    elSpaceLock.innerHTML = lockSvg(locked, 15);
    elSpaceLock.setAttribute("aria-pressed", String(locked));
    elSpaceLock.title = locked ? t.spaceUnlock : t.spaceLock;
    elSpaceLock.setAttribute("aria-label", elSpaceLock.title);
  }

  /** Swap the "+" button for an inline input to name a new space, with a
   *  layout picker under it. Focus stays in the input throughout. */
  private _beginCreateSpace(addBtn: HTMLButtonElement): void {
    const input = document.createElement("input");
    input.type = "text";
    input.className = "tab-add-input";
    input.maxLength = 32;
    input.placeholder = t.teamName;

    // Outside the tab row: its overflow would clip a dropdown.
    const picker = document.createElement("div");
    picker.className = "layout-picker";
    const group = document.createElement("div");
    group.className = "layout-choices";
    group.setAttribute("role", "radiogroup");
    group.setAttribute("aria-label", t.layoutLabel);
    const hint = document.createElement("div");
    hint.className = "layout-hint";
    hint.textContent = t.layoutHint;
    picker.append(group);

    // Locking needs an account to own the space (a guest's is new each visit).
    // Out of the page's tab order: Tab in the input reaches it (below).
    let locked = false;
    const lock = this.lastAuth && this.lastAuth.role !== "guest" ? document.createElement("button") : null;
    if (lock) {
      lock.type = "button";
      lock.className = "layout-lock";
      lock.tabIndex = -1;
      lock.setAttribute("role", "switch");
      lock.setAttribute("aria-checked", "false");
      const text = document.createElement("span");
      text.textContent = t.lockOption;
      lock.addEventListener("mousedown", (e) => e.preventDefault());
      lock.addEventListener("click", () => {
        locked = !locked;
        lock.setAttribute("aria-checked", String(locked));
        lock.innerHTML = lockSvg(locked, 14);
        lock.append(text);
      });
      lock.innerHTML = lockSvg(false, 14);
      lock.append(text);
      picker.append(lock);
    }
    picker.append(hint);

    let layout: TeamLayout = "meeting";
    const choices = TEAM_LAYOUTS.map((l) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "layout-choice";
      b.tabIndex = -1;
      b.setAttribute("role", "radio");
      const canvas = document.createElement("canvas");
      const label = document.createElement("span");
      label.textContent = t.layoutNames[l];
      b.append(canvas, label);
      // Keep focus (and the typed name) in the input; a blur would cancel.
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", () => pick(l));
      group.appendChild(b);
      return { layout: l, button: b, canvas };
    });
    const pick = (l: TeamLayout) => {
      layout = l;
      for (const c of choices) c.button.setAttribute("aria-checked", String(c.layout === l));
    };
    pick(layout);

    // One-shot: removing the focused input fires `blur` synchronously in
    // Chromium, so without the guard Enter would re-enter here and create the
    // space twice. Blur cancels rather than commits — a catalog re-render
    // while typing (someone else created a space) must not create one for us.
    let done = false;
    const close = () => {
      if (done) return;
      done = true;
      this.closeTabPopup = null;
      picker.remove();
      input.replaceWith(addBtn);
    };
    const commit = () => {
      if (done) return;
      const name = input.value.trim();
      close();
      if (name) this.callbacks.onCreateSpace(name, layout, locked);
    };
    input.addEventListener("keydown", (e) => {
      if (e.isComposing) return; // Enter confirming an IME candidate is not a submit
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        close();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        const i = TEAM_LAYOUTS.indexOf(layout);
        pick(TEAM_LAYOUTS[(i + step + TEAM_LAYOUTS.length) % TEAM_LAYOUTS.length]);
      } else if (e.key === "Tab" && !e.shiftKey && lock) {
        e.preventDefault();
        lock.focus();
      }
    });
    // Focus moving between the input and the lock switch stays in the picker;
    // anywhere else cancels.
    const blur = (e: FocusEvent) => {
      if (e.relatedTarget !== input && e.relatedTarget !== lock) close();
    };
    input.addEventListener("blur", blur);
    if (lock) {
      // Space toggles it (a button's own click); Enter creates, as in the input.
      lock.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
        } else if (e.key === "Escape") {
          close();
        } else if (e.key === "Tab") {
          e.preventDefault();
          input.focus();
        }
      });
      lock.addEventListener("blur", blur);
    }
    this.closeTabPopup = close;
    addBtn.replaceWith(input);

    // Focus first: it can scroll the tab row, which moves the input.
    input.focus();
    document.body.appendChild(picker);
    for (const c of choices) paintLayoutPreview(c.canvas, c.layout);
    placeUnder(picker, input);
  }

  /** Ask before deleting a space, in a popup under its tab: the chat goes
   *  with it. Escape, a click anywhere else, or a catalog re-render cancels. */
  private _confirmDeleteSpace(spaceId: string, label: string, anchor: HTMLElement): void {
    this.closeTabPopup?.();
    const box = document.createElement("div");
    box.className = "layout-picker space-delete";
    box.setAttribute("role", "alertdialog");
    box.setAttribute("aria-label", t.deleteSpaceTitle(label));
    const msg = document.createElement("div");
    msg.textContent = t.deleteSpaceConfirm(label);
    const actions = document.createElement("div");
    actions.className = "space-delete-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "ghost-btn";
    cancel.textContent = t.cancel;
    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "space-delete-confirm";
    confirm.textContent = t.deleteSpaceBtn;
    actions.append(cancel, confirm);
    box.append(msg, actions);

    const outside = (e: PointerEvent) => {
      if (!box.contains(e.target as Node)) close();
    };
    const close = () => {
      this.closeTabPopup = null;
      document.removeEventListener("pointerdown", outside, true);
      box.remove();
    };
    cancel.addEventListener("click", close);
    confirm.addEventListener("click", () => {
      close();
      this.callbacks.onDeleteSpace(spaceId);
    });
    box.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      close();
      anchor.focus();
    });
    document.addEventListener("pointerdown", outside, true);
    this.closeTabPopup = close;

    document.body.appendChild(box);
    placeUnder(box, anchor);
    cancel.focus();
  }

  // -------------------------------------------------------------------------
  // Call banner (ringing out/in, or live page)
  // -------------------------------------------------------------------------

  /**
   * Show the call banner, or hide it (`null`).
   * - `in_call`: screen share / camera / hang up
   * - `outgoing`: cancel only
   * - `incoming`: answer + decline
   */
  setCall(state: CallBanner | null): void {
    this.lastCall = state;
    if (!state) {
      elCallBanner.setAttribute("hidden", "");
      elCallBanner.removeAttribute("data-mode");
      elCallAccept.setAttribute("hidden", "");
      return;
    }
    elCallText.textContent = state.text;
    elCallBanner.dataset.mode = state.mode;
    elCallBanner.removeAttribute("hidden");
    elCallAccept.toggleAttribute("hidden", state.mode !== "incoming");
    const labels = callLabels(state);
    elCallAccept.textContent = labels.accept;
    elHangup.textContent = labels.dismiss;
  }

  /** Reflect whether the local user is currently sharing their screen. */
  setScreenSharing(sharing: boolean): void {
    this.lastScreenSharing = sharing;
    elScreenShare.textContent = sharing ? t.stopSharing : t.shareScreen;
    elScreenShare.title = sharing
      ? t.stopSharingTitle
      : this.lastShareTarget === "place"
        ? t.shareScreenRoomTitle
        : t.shareScreenTitle;
    elScreenShare.setAttribute("aria-pressed", sharing ? "true" : "false");
  }

  /** Show the share and camera buttons while there is someone to show them
   *  to, and say who. */
  setShareTarget(target: ShareTarget): void {
    this.lastShareTarget = target;
    for (const btn of [elScreenShare, elCameraToggle]) {
      if (target) btn.removeAttribute("hidden");
      else btn.setAttribute("hidden", "");
    }
    this.setScreenSharing(this.lastScreenSharing);
    this.setCameraOn(this.lastCameraOn);
  }

  /** Reflect whether the local user is currently sending their camera. */
  setCameraOn(on: boolean): void {
    this.lastCameraOn = on;
    elCameraToggle.textContent = on ? t.cameraOff : t.cameraOn;
    elCameraToggle.title = on
      ? t.cameraOffTitle
      : this.lastShareTarget === "place"
        ? t.cameraOnRoomTitle
        : t.cameraOnTitle;
    elCameraToggle.setAttribute("aria-pressed", on ? "true" : "false");
  }

  /** Explain the missing macOS Screen Recording permission. The OS hands the
   *  capture black frames instead of an error, so this replaces the generic
   *  failure toast with the actual fix: enable Hiroba in System Settings and
   *  relaunch (macOS applies a fresh grant only after a restart). */
  showScreenPermissionHelp(onOpenSettings: () => void, onRelaunch: () => void): void {
    // Plain assignment (not addEventListener) so a re-show never stacks handlers.
    elScreenPermOpen.onclick = onOpenSettings;
    elScreenPermRelaunch.onclick = onRelaunch;
    elScreenPerm.removeAttribute("hidden");
  }

  private hideScreenPerm(): void {
    elScreenPerm.setAttribute("hidden", "");
  }

  private _bindScreenPerm(): void {
    elScreenPermClose.addEventListener("click", () => this.hideScreenPerm());
    bindOverlayDismiss(elScreenPerm, () => this.hideScreenPerm());
  }

  /** Show the video panel as laid out, or hide it (`null`). */
  setVideoPanel(view: VideoPanelView | null): void {
    if (!view) {
      playIn(elScreenVideo, null);
      this._setPip(null);
      this._setTiles([], "grid");
      elScreenPanel.setAttribute("hidden", "");
      this.setScreenFullscreen(false); // syncs the room inset too
      return;
    }
    elScreenTitle.textContent = view.title;
    playIn(elScreenVideo, view.stage?.stream ?? null);
    elScreenVideo.toggleAttribute("hidden", !view.stage);
    this._setPip(view.pip);
    this._setTiles(view.tiles, view.stage ? "strip" : "grid");
    this._setDock(view.dock);
    elScreenPanel.removeAttribute("hidden");
    this.setScreenReopenVisible(false);
    this._syncRoomInset();
  }

  /** The panel's place, and the button that moves it on to the next one. */
  private _setDock(dock: VideoDock | null): void {
    this.lastDock = dock;
    if (dock === null || dock === "corner") delete elScreenPanel.dataset.dock;
    else elScreenPanel.dataset.dock = dock;
    elScreenDock.toggleAttribute("hidden", dock === null);
    const next = NEXT_DOCK[dock ?? "corner"];
    for (const icon of elScreenDock.querySelectorAll("svg")) icon.toggleAttribute("hidden", icon.dataset.dock !== next);
    const label = next === "top" ? t.dockTop : next === "side" ? t.dockSide : t.dockCorner;
    elScreenDock.title = label;
    elScreenDock.setAttribute("aria-label", label);
  }

  /** Hand the room what a docked panel covers of it, measured here so the
   *  stylesheet alone says where a dock sits. Nothing while the panel is
   *  hidden, in the corner, or fullscreen (over the room anyway). */
  private _syncRoomInset(): void {
    const dock = elScreenPanel.dataset.dock;
    let inset: RoomInset = { top: 0, right: 0 };
    if (dock && !elScreenPanel.hidden && !elScreenPanel.classList.contains("fullscreen")) {
      const r = elScreenPanel.getBoundingClientRect();
      inset = dock === "top" ? { top: r.bottom + DOCK_GAP, right: 0 } : { top: 0, right: window.innerWidth - r.left + DOCK_GAP };
    }
    this.callbacks.onRoomInset(inset);
  }

  /** The corner picture-in-picture over the stage. */
  private _setPip(video: PanelVideo | null): void {
    this.pipKey = video?.key ?? "";
    playIn(elSelfVideo, video?.stream ?? null);
    elSelfView.toggleAttribute("hidden", !video);
  }

  /** Grid or strip. A tile is kept per video key, so a video that stays live
   *  keeps playing through a re-layout instead of restarting. Only strip
   *  tiles can be clicked onto the stage: a grid has no stage to swap with. */
  private _setTiles(videos: PanelVideo[], layout: "grid" | "strip"): void {
    const live = new Set(videos.map((v) => v.key));
    for (const [key, tile] of this.videoTiles) {
      if (live.has(key)) continue;
      playIn(tile.querySelector("video")!, null);
      tile.remove();
      this.videoTiles.delete(key);
    }
    videos.forEach((v, i) => {
      let tile = this.videoTiles.get(v.key);
      if (!tile) {
        tile = videoTile(v.key);
        this.videoTiles.set(v.key, tile);
      }
      if (elVideoTiles.children[i] !== tile) elVideoTiles.insertBefore(tile, elVideoTiles.children[i] ?? null);
      tile.disabled = layout === "grid";
      tile.title = layout === "strip" ? t.selfViewTitle : "";
      tile.querySelector(".video-tile-name")!.textContent = v.label;
      playIn(tile.querySelector("video")!, v.stream);
    });
    elVideoTiles.dataset.layout = layout;
    const n = videos.length;
    // A strip stays one row however many it holds, so it never eats the stage.
    const cols = layout === "strip" ? Math.max(4, n) : n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4;
    elVideoTiles.style.setProperty("--cols", String(cols));
    elVideoTiles.toggleAttribute("hidden", videos.length === 0);
  }

  /** Expand or restore the screen-share panel to fill the window. */
  setScreenFullscreen(fullscreen: boolean): void {
    this.lastScreenFullscreen = fullscreen;
    elScreenPanel.classList.toggle("fullscreen", fullscreen);
    elScreenFullscreen.textContent = fullscreen ? "⤡" : "⤢";
    elScreenFullscreen.title = fullscreen ? t.exitFullscreen : t.enterFullscreen;
    elScreenFullscreen.setAttribute("aria-label", fullscreen ? t.exitFullscreen : t.enterFullscreen);
    this._syncRoomInset();
  }

  /** Offer to reopen a dismissed remote screen-share panel. */
  setScreenReopenVisible(visible: boolean): void {
    this.lastScreenReopenVisible = visible;
    if (visible) {
      elScreenReopen.title = t.viewScreenTitle;
      elScreenReopen.removeAttribute("hidden");
    } else {
      elScreenReopen.setAttribute("hidden", "");
    }
  }

  // -------------------------------------------------------------------------
  // Transient toasts
  // -------------------------------------------------------------------------

  /** Pop a short-lived toast (e.g. "Sora is in do-not-disturb"). */
  // -------------------------------------------------------------------------
  // Space chat
  // -------------------------------------------------------------------------

  /** Open / close the chat panel. `focus` lands the keyboard in the input
   *  (opened on purpose from the button); a walk-up open leaves the movement
   *  keys alone. */
  setChatVisible(visible: boolean, focus = false): void {
    elChatPanel.hidden = !visible;
    this._syncRoomInset(); // a dock stops short of the chat
    elChatToggle.setAttribute("aria-pressed", visible ? "true" : "false");
    // In a space, the phone layout shows the chat as its own tab.
    if (document.body.dataset.mtab) {
      if (visible) this._showPhoneTab("chat");
      else if (document.body.dataset.mtab === "chat") this._showPhoneTab("office");
    }
    if (visible) {
      this.scrollChatToEnd();
      // Not on a phone: there the focus would throw up the keyboard over
      // the messages just opened to read.
      if (focus && !phoneLayout.matches) elChatInput.focus();
    } else {
      // A hidden input cannot keep focus; say so explicitly so the movement
      // keys are ours again the moment the panel closes.
      elChatInput.blur();
    }
  }

  /** Missed-call badge on the phone layout's members tab (0 hides it). */
  setMissedCalls(count: number): void {
    elMMissed.textContent = String(count);
    elMMissed.hidden = count === 0;
  }

  /** Unread badge on the HUD chat button (0 hides it). */
  setChatUnread(count: number): void {
    for (const el of [elChatUnread, elMChatUnread]) {
      el.textContent = count > 99 ? "99+" : String(count);
      el.hidden = count === 0;
    }
  }

  /** The server refused the message: hand it back to fix or re-send, unless
   *  something newer is already being typed. */
  restoreChatDraft(): void {
    if (elChatInput.value || this.stagedFiles.length > 0) return;
    elChatInput.value = this.sentNote;
    this.setStaged(this.sentFiles);
  }

  /** Where this server keeps attachments, and what it takes (`limits` null:
   *  none — the attach button goes, messages that carry files still show). */
  setChatFiles(url: string, limits: ChatLimits | null): void {
    this.chatFilesUrl = url;
    this.chatLimits = limits;
    elChatAttach.hidden = limits === null;
    if (!limits) this.setStaged([]);
  }

  /** Add `files` to what the next message will carry, as far as the
   *  server's limits allow; say why for each one left out. */
  private stageFiles(files: File[]): void {
    const limits = this.chatLimits;
    if (!limits || this.chatSending) return;
    const staged = [...this.stagedFiles];
    for (const file of files) {
      if (file.size === 0) {
        // A folder, or a file with nothing in it.
        this.showToast(t.chatUploadFailed, "error");
      } else if (file.size > limits.maxBytes) {
        this.showToast(t.chatFileTooBig(file.name, fileSize(limits.maxBytes)), "error");
      } else if (staged.length >= limits.maxPerNote) {
        this.showToast(t.chatTooManyFiles(limits.maxPerNote), "error");
        break;
      } else {
        staged.push(file);
      }
    }
    this.setStaged(staged);
  }

  private setStaged(files: File[]): void {
    for (const url of this.stagedPreviews) URL.revokeObjectURL(url);
    this.stagedPreviews = [];
    this.stagedFiles = files;
    elChatStaged.hidden = files.length === 0;
    elChatStaged.replaceChildren(
      ...files.map((file) => {
        const li = document.createElement("li");
        li.className = "chat-staged-file";
        if (INLINE_IMAGES.has(file.type)) {
          const url = URL.createObjectURL(file);
          this.stagedPreviews.push(url);
          const img = document.createElement("img");
          img.src = url;
          img.alt = "";
          li.appendChild(img);
        }
        const name = document.createElement("span");
        name.className = "chat-file-name";
        name.textContent = file.name;
        const size = document.createElement("span");
        size.className = "chat-file-size";
        size.textContent = fileSize(file.size);
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "chat-staged-remove";
        remove.title = t.chatRemoveFile;
        remove.setAttribute("aria-label", t.chatRemoveFile);
        remove.textContent = "×";
        remove.addEventListener("click", () => {
          if (!this.chatSending) this.setStaged(this.stagedFiles.filter((f) => f !== file));
        });
        li.append(name, size, remove);
        return li;
      }),
    );
  }

  /** While a message's files upload, the draft is neither changed nor sent
   *  again. */
  private setChatSending(sending: boolean): void {
    this.chatSending = sending;
    elChatForm.classList.toggle("is-sending", sending);
    elChatStaged.classList.toggle("is-sending", sending);
    for (const el of [elChatInput, elChatSend, elChatAttach]) el.disabled = sending;
  }

  /** Whether this server takes attachments. */
  get takesFiles(): boolean {
    return this.chatLimits !== null;
  }

  /** Open the library's shelves on `files` (newest first): each a link that
   *  opens the file outside the app, with where and when it was posted. */
  showFiles(files: ShelvedFile[], spaceName: (spaceId: string) => string): void {
    elFilesList.replaceChildren();
    if (files.length === 0) {
      const li = document.createElement("li");
      li.className = "chat-empty";
      li.textContent = t.filesEmpty;
      elFilesList.appendChild(li);
    }
    for (const file of files) {
      const url = `${this.chatFilesUrl}/${file.id}`;
      const a = document.createElement("a");
      a.className = "shelf-file";
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      if (INLINE_IMAGES.has(file.mime)) {
        const img = document.createElement("img");
        img.src = url;
        img.alt = "";
        img.loading = "lazy";
        a.appendChild(img);
      }
      const name = document.createElement("span");
      name.className = "chat-file-name";
      name.textContent = file.name;
      const meta = document.createElement("span");
      meta.className = "shelf-file-meta";
      meta.textContent = [spaceName(file.spaceId), file.by, dayLabel(file.ts), fileSize(file.size)].join(" · ");
      a.append(name, meta);
      const li = document.createElement("li");
      li.appendChild(a);
      elFilesList.appendChild(li);
    }
    elFilesPanel.removeAttribute("hidden");
  }

  /** One attachment of a message: an image shows and opens at full size, any
   *  other file is a link that downloads it (outside the app, like a link in
   *  the text). */
  private chatFile(file: FileInfo): HTMLElement {
    const url = `${this.chatFilesUrl}/${file.id}`;
    if (INLINE_IMAGES.has(file.mime)) {
      const open = document.createElement("button");
      open.type = "button";
      open.className = "chat-image";
      open.title = file.name;
      open.setAttribute("aria-label", file.name);
      const img = document.createElement("img");
      img.src = url;
      img.alt = "";
      img.loading = "lazy";
      open.appendChild(img);
      open.addEventListener("click", () => {
        elChatLightboxImg.src = url;
        elChatLightboxName.textContent = file.name;
        elChatLightboxOpen.href = url;
        elChatLightbox.hidden = false;
      });
      return open;
    }
    const a = document.createElement("a");
    a.className = "chat-file";
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    const name = document.createElement("span");
    name.className = "chat-file-name";
    name.textContent = file.name;
    const size = document.createElement("span");
    size.className = "chat-file-size";
    size.textContent = fileSize(file.size);
    a.append(name, size);
    return a;
  }

  /** The whole chat, oldest first, as a message log: consecutive messages by
   *  one author within a few minutes share a header, a day change gets a
   *  divider, and the first message not yet read when the panel opened
   *  (`newFrom`, an id) gets a "new" rule. Without `canReact` reactions show
   *  but cannot be added. Keeps the reader's place unless they were at the
   *  end. */
  renderChat(notes: NoteInfo[], spaceName: string, newFrom: number | null, canReact: boolean): void {
    this.lastNotes = notes;
    this.lastChatSpace = spaceName;
    this.lastChatNewFrom = newFrom;
    this.lastChatCanReact = canReact;
    elChatSpace.textContent = spaceName;
    const atEnd = elChatLog.scrollHeight - elChatLog.scrollTop - elChatLog.clientHeight < 48;
    elChatLog.replaceChildren();
    if (notes.length === 0) {
      const li = document.createElement("li");
      li.className = "chat-empty";
      li.textContent = t.chatEmpty;
      elChatLog.appendChild(li);
      return;
    }
    let prev: NoteInfo | null = null;
    for (const note of notes) {
      const day = dayKey(note.ts);
      if (!prev || dayKey(prev.ts) !== day) {
        const li = document.createElement("li");
        li.className = "chat-day";
        li.textContent = dayLabel(note.ts);
        elChatLog.appendChild(li);
      }
      const isNew = newFrom !== null && note.id >= newFrom && (!prev || prev.id < newFrom);
      if (isNew) {
        const li = document.createElement("li");
        li.className = "chat-new";
        li.textContent = t.chatNew;
        elChatLog.appendChild(li);
      }
      // A run never crosses a divider: what follows one says who is talking.
      const sameRun =
        prev !== null &&
        !isNew &&
        dayKey(prev.ts) === day &&
        prev.authorName === note.authorName &&
        prev.authorColor === note.authorColor &&
        note.ts - prev.ts < CHAT_RUN_GAP_S;
      elChatLog.appendChild(this.chatMessage(note, !sameRun, canReact));
      prev = note;
    }
    if (atEnd) this.scrollChatToEnd();
  }

  private chatMessage(note: NoteInfo, head: boolean, canReact: boolean): HTMLLIElement {
    const li = document.createElement("li");
    li.className = head ? "chat-msg" : "chat-msg is-cont";
    if (note.mine) li.classList.add("is-mine");
    const when = new Date(note.ts * 1000).toLocaleTimeString(locale, {
      hour: "2-digit",
      minute: "2-digit",
    });

    if (head) {
      const dot = document.createElement("span");
      dot.className = "chat-avatar";
      dot.style.background = note.authorColor;
      dot.textContent = (note.authorName[0] ?? "?").toUpperCase();
      li.appendChild(dot);

      const meta = document.createElement("span");
      meta.className = "chat-meta";
      const name = document.createElement("span");
      name.className = "chat-name";
      name.textContent = note.authorName;
      name.style.color = nameInk(note.authorColor);
      const time = document.createElement("time");
      time.className = "chat-time";
      time.textContent = when;
      meta.append(name, time);
      li.appendChild(meta);
    } else {
      // Continuations show their time in the avatar's column on hover.
      const time = document.createElement("time");
      time.className = "chat-time chat-time-gutter";
      time.textContent = when;
      li.appendChild(time);
    }

    const text = document.createElement("span");
    text.className = "chat-text";
    text.append(...linkify(note.text));
    li.appendChild(text);

    const files = note.files ?? [];
    if (files.length > 0) {
      const row = document.createElement("div");
      row.className = "chat-files";
      row.append(...files.map((f) => this.chatFile(f)));
      li.appendChild(row);
    }

    const reactions = note.reactions ?? [];
    if (reactions.length > 0) {
      const row = document.createElement("div");
      row.className = "chat-reactions";
      for (const r of reactions) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "chat-reaction";
        chip.disabled = !canReact;
        chip.setAttribute("aria-pressed", String(r.mine));
        const count = document.createElement("span");
        count.textContent = String(r.count);
        chip.append(r.emoji, count);
        chip.addEventListener("click", () => this.callbacks.onReact(note.id, r.emoji));
        row.appendChild(chip);
      }
      li.appendChild(row);
    }

    if (canReact) {
      const bar = document.createElement("div");
      bar.className = "chat-react-bar";
      bar.setAttribute("role", "group");
      bar.setAttribute("aria-label", t.chatReact);
      for (const emoji of REACTIONS) {
        const pick = document.createElement("button");
        pick.type = "button";
        pick.className = "chat-react";
        pick.textContent = emoji;
        pick.addEventListener("click", () => this.callbacks.onReact(note.id, emoji));
        bar.appendChild(pick);
      }
      li.appendChild(bar);
    }

    if (note.removable) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "chat-delete";
      remove.title = t.chatDelete;
      remove.setAttribute("aria-label", t.chatDelete);
      remove.textContent = "×";
      remove.addEventListener("click", () => this.callbacks.onRemoveNote(note.id));
      li.appendChild(remove);
    }
    return li;
  }

  /** To the newest message — but never past the "new" rule, so what came in
   *  while the panel was closed is read from its start. */
  private scrollChatToEnd(): void {
    elChatLog.scrollTop = elChatLog.scrollHeight;
    const rule = elChatLog.querySelector<HTMLElement>(".chat-new");
    if (rule && rule.offsetTop < elChatLog.scrollTop + 8) elChatLog.scrollTop = rule.offsetTop - 8;
  }

  /** `action` adds a button that runs it and closes the toast. Such a toast
   *  is for someone who may be in another window, so it stays longer and its
   *  clock starts only once this window has the focus; a later one with the
   *  same `key` takes its place rather than piling up beside it. */
  showToast(
    message: string,
    kind: "info" | "error" | "wave" = "info",
    action?: { key: string; label: string; run: () => void },
  ): void {
    const el = document.createElement("div");
    el.className = "toast";
    el.dataset.kind = kind;
    el.textContent = message;
    if (action) {
      el.classList.add("has-action");
      for (const old of elToasts.querySelectorAll<HTMLElement>(".toast.has-action")) {
        if (old.dataset.key === action.key) old.remove();
      }
      el.dataset.key = action.key;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "toast-action";
      btn.textContent = action.label;
      btn.addEventListener("click", () => {
        el.remove();
        action.run();
      });
      el.appendChild(btn);
    }
    elToasts.appendChild(el);
    const life = action ? 8000 : 2600;
    const leave = () => {
      window.setTimeout(() => el.classList.add("leaving"), life);
      window.setTimeout(() => el.remove(), life + 500);
    };
    if (action && !document.hasFocus()) window.addEventListener("focus", leave, { once: true });
    else leave();
  }

  // -------------------------------------------------------------------------
  // Update banner (desktop auto-update; driven by updater.ts)
  // -------------------------------------------------------------------------

  /** Offer an available update. `onInstall` downloads, installs, relaunches;
   *  `notes` (when the release has readable ones) backs the "What's new"
   *  panel. A superseding offer closes a panel left open on the old one. */
  showUpdateBanner(version: string, notes: ReleaseNotes | null, onInstall: () => void): void {
    this.lastUpdateVersion = version;
    this.lastUpdateNotes = notes;
    elUpdateText.textContent = t.updateAvailable(version);
    this._setUpdateNotesOpen(false);
    elUpdateNotesToggle.toggleAttribute("hidden", notes === null);
    elUpdateNotesToggle.onclick = () => this._setUpdateNotesOpen(elUpdateNotes.hidden);
    this._renderUpdateNotes();
    elUpdateInstall.disabled = false;
    elUpdateInstall.textContent = t.updateInstall;
    // Plain assignment (not addEventListener) so a re-offer never stacks handlers.
    elUpdateInstall.onclick = () => {
      elUpdateInstall.disabled = true;
      elUpdateInstall.textContent = t.updateDownloading;
      elUpdateLater.setAttribute("hidden", "");
      onInstall();
    };
    elUpdateLater.onclick = () => elUpdateBanner.setAttribute("hidden", "");
    elUpdateLater.removeAttribute("hidden");
    elUpdateBanner.removeAttribute("hidden");
  }

  private _setUpdateNotesOpen(open: boolean): void {
    elUpdateNotes.toggleAttribute("hidden", !open);
    elUpdateNotesToggle.setAttribute("aria-expanded", String(open));
  }

  /** Fill the "What's new" panel in the active language. */
  private _renderUpdateNotes(): void {
    if (!this.lastUpdateVersion || !this.lastUpdateNotes) return;
    elUpdateNotesTitle.textContent = t.updateNotesTitle(this.lastUpdateVersion);
    elUpdateNotesList.replaceChildren(
      ...notesIn(this.lastUpdateNotes, locale).map((text) => {
        const li = document.createElement("li");
        li.textContent = text;
        return li;
      }),
    );
  }

  /** Re-arm the banner after a failed download/install and say so. */
  updateBannerFailed(): void {
    elUpdateInstall.disabled = false;
    elUpdateInstall.textContent = t.updateInstall;
    elUpdateLater.removeAttribute("hidden");
    this.showToast(t.updateFailed, "error");
  }

  /** Whether the phone layout is in effect (a narrow portrait screen). */
  phoneLayout(): boolean {
    return phoneLayout.matches;
  }

  /** Where the video panel goes. The phone layout has one place for it. */
  videoDock(): VideoDock {
    return phoneLayout.matches ? "corner" : this.videoDockPref;
  }

  private _bindPhone(): void {
    for (const btn of elMTabButtons) {
      btn.addEventListener("click", () => {
        const tab = btn.dataset.mtab as MobileTab;
        // The chat tab is the chat panel: opening it goes through the app,
        // which comes back through setChatVisible.
        if (tab === "chat") {
          this.callbacks.onSetChatOpen(true);
          return;
        }
        if (!elChatPanel.hidden) this.callbacks.onSetChatOpen(false);
        this._showPhoneTab(tab);
      });
    }
    elMFit.addEventListener("click", () => {
      this.wholeRoom = !this.wholeRoom;
      this._applyFill();
    });
    phoneLayout.addEventListener("change", () => this._applyFill());
    this._applyFill();

    elInstallAdd.addEventListener("click", () => void this._install());
    const later = () => {
      this._closeInstallOffer();
      putOffInstall();
    };
    elInstallLater.addEventListener("click", later);
    bindOverlayDismiss(elInstallOffer, later);
  }

  /** Chrome found the browser build installable. The phone layout offers it
   *  once in a space, unless it was put off lately; the desktop layout leaves
   *  it to Chrome's own install button. */
  offerInstall(prompt: BeforeInstallPromptEvent): void {
    this.installPrompt = prompt;
    this._renderGetApp();
    this._maybeOfferInstall();
  }

  private _maybeOfferInstall(): void {
    if (!this.installPrompt || !phoneLayout.matches || document.body.dataset.mtab === undefined) return;
    if (Date.now() - Number(localStorage.getItem(LS_INSTALL_LATER)) < INSTALL_LATER_MS) return;
    elInstallOffer.removeAttribute("hidden");
  }

  private async _install(): Promise<void> {
    const prompt = this.installPrompt;
    if (!prompt) throw new Error("install offer shown without Chrome's prompt");
    this._closeInstallOffer();
    await prompt.prompt();
    if ((await prompt.userChoice).outcome === "dismissed") putOffInstall();
  }

  /** A prompt shows once, so an answered offer drops it. */
  private _closeInstallOffer(): void {
    this.installPrompt = null;
    elInstallOffer.setAttribute("hidden", "");
    this._renderGetApp();
  }

  private _showPhoneTab(tab: MobileTab): void {
    document.body.dataset.mtab = tab;
    for (const btn of elMTabButtons) {
      if (btn.dataset.mtab === tab) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    }
  }

  private _applyFill(): void {
    const fill: Fill = phoneLayout.matches && !this.wholeRoom ? "height" : "fit";
    // The button offers the other view.
    elMFitWhole.hidden = fill !== "height";
    elMFitZoom.hidden = fill === "height";
    this.callbacks.onFill(fill);
  }

  private _bindSidebar(): void {
    // Exclusive 3-way: Active / Away / DND (maps to away+dnd flags on the wire).
    elStatusActive.addEventListener("click", () => {
      this._selectStatus(false, false);
    });
    elStatusAway.addEventListener("click", () => {
      this._selectStatus(true, false);
    });
    elStatusDnd.addEventListener("click", () => {
      this._selectStatus(false, true);
    });
    elScreenShare.addEventListener("click", () => this.callbacks.onScreenShareToggle());
    elCameraToggle.addEventListener("click", () => this.callbacks.onCameraToggle());
    elScreenReopen.addEventListener("click", () => this.callbacks.onReopenScreenShare());
    elScreenClose.addEventListener("click", () => this.callbacks.onCloseScreenShare());
    elScreenFullscreen.addEventListener("click", () => {
      this.setScreenFullscreen(!elScreenPanel.classList.contains("fullscreen"));
    });
    elScreenDock.addEventListener("click", () => {
      this.videoDockPref = NEXT_DOCK[this.videoDockPref];
      if (this.videoDockPref === "corner") localStorage.removeItem(LS_VIDEO_DOCK);
      else localStorage.setItem(LS_VIDEO_DOCK, this.videoDockPref);
      this.callbacks.onVideoDockChange();
    });
    elScreenVideo.addEventListener("dblclick", () => {
      this.setScreenFullscreen(!elScreenPanel.classList.contains("fullscreen"));
    });
    elSelfView.addEventListener("click", () => this.callbacks.onVideoClick(this.pipKey));
    elVideoTiles.addEventListener("click", (e) => {
      const tile = (e.target as HTMLElement).closest<HTMLButtonElement>(".video-tile");
      if (tile && !tile.disabled) this.callbacks.onVideoClick(tile.dataset.key!);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && elScreenPanel.classList.contains("fullscreen")) {
        this.setScreenFullscreen(false);
      }
    });
    elCallAccept.addEventListener("click", () => this.callbacks.onPageAccept());
    elHangup.addEventListener("click", () => this.callbacks.onHangUp());
  }

  // -------------------------------------------------------------------------
  // Join form internals
  // -------------------------------------------------------------------------

  private _buildSwatches(): void {
    for (const { hex } of PALETTE) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "swatch";
      b.style.background = hex;
      b.style.setProperty("--swatch-glow", hex);
      b.dataset.color = hex;
      // Plain buttons: Tab-navigable and Enter/Space-activatable out of the box.
      // (Not role="radio", which would also require arrow-key roving focus.)
      b.setAttribute("aria-pressed", "false");
      b.addEventListener("click", () => this._selectColor(hex, /* custom */ false));
      elSwatches.appendChild(b);
    }

    // Custom-color swatch: opens the native picker for anything off-palette.
    const custom = document.createElement("button");
    custom.type = "button";
    custom.className = "swatch swatch-custom";
    custom.setAttribute("aria-pressed", "false");
    custom.dataset.custom = "1";
    custom.addEventListener("click", () => elJoinColor.click());
    elSwatches.appendChild(custom);

    this._syncSwatchLabels();

    // The hidden native input is the source of truth for custom colors.
    elJoinColor.addEventListener("input", () => {
      this._selectColor(elJoinColor.value, /* custom */ true);
    });
  }

  private _selectColor(color: string, custom: boolean): void {
    elJoinColor.value = color;
    this.custom = custom;
    this._syncSwatchSelection();
    this._syncAvatarEditor();
    this._refreshAvatar();
    this._profileChanged();
    // The look wears the colour, so it has to be re-rendered.
    if (this.look) void this._renderLook();
  }

  // -------------------------------------------------------------------------
  // Built-in avatar: a look put together part by part
  // -------------------------------------------------------------------------

  private _buildAvatarTabs(): void {
    for (const tab of AVATAR_TABS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "avatar-tab";
      b.dataset.tab = tab;
      b.addEventListener("click", () => {
        this.avatarTab = tab;
        this._syncAvatarEditor();
      });
      elAvatarTabs.appendChild(b);
    }
    elAvatarShuffle.addEventListener("click", () => this._selectLook(randomLook()));
  }

  /** The option groups of the open tab. */
  private _avatarGroups(): AvatarGroup[] {
    const choices = (label: string, part: AvatarPart): AvatarGroup => ({
      label,
      options: AVATAR_OPTIONS[part].map((choice) => ({ patch: { [part]: choice } })),
    });
    const colours = (label: string, part: "skin" | "hair", table: Record<string, string>): AvatarGroup => ({
      label,
      options: AVATAR_OPTIONS[part].map((choice) => ({ patch: { [part]: choice }, hex: table[choice] })),
    });
    switch (this.avatarTab) {
      case "preset":
        return [{ label: t.avatarTabPreset, options: AVATAR_PRESETS.map((patch) => ({ patch })) }];
      case "hair":
        return [choices(t.avatarStyle, "style"), colours(t.avatarHairColor, "hair", HAIR)];
      case "face":
        return [colours(t.avatarSkin, "skin", SKIN), choices(t.avatarEyes, "eyes"), choices(t.avatarMouth, "mouth")];
      case "extra": {
        const base = this._baseLook();
        return [
          choices(t.avatarGlasses, "glasses"),
          choices(t.avatarFacial, "facial"),
          {
            label: t.avatarAccents,
            // Worn together, so each is a switch rather than a choice.
            options: (["earrings", "freckles"] as const).map((k) => ({
              patch: { [k]: !base[k] },
              show: { [k]: true },
              on: base[k],
            })),
          },
        ];
      }
      case "outfit":
        return [choices(t.avatarTabOutfit, "outfit")];
    }
  }

  /** What the options are drawn on and applied to: the look in use, or the
   *  first preset while the avatar is a photo or the initial. */
  private _baseLook(): Look {
    return this.look ?? AVATAR_PRESETS[0];
  }

  /** (Re-)draw the tabs and the open tab's options: in the active language,
   *  tinted with the current colour, the choices in use marked. */
  private _syncAvatarEditor(): void {
    const color = elJoinColor.value;
    const base = this._baseLook();
    for (const b of elAvatarTabs.querySelectorAll<HTMLButtonElement>(".avatar-tab")) {
      b.textContent = AVATAR_TAB_LABEL[b.dataset.tab as AvatarTab]();
      b.setAttribute("aria-pressed", b.dataset.tab === this.avatarTab ? "true" : "false");
    }
    const groups = this._avatarGroups();
    elAvatarOptions.replaceChildren(
      ...groups.map((group) => {
        const box = document.createElement("div");
        box.className = "avatar-group";
        box.setAttribute("role", "group");
        box.setAttribute("aria-label", group.label);
        if (groups.length > 1) {
          const label = document.createElement("span");
          label.className = "avatar-group-label";
          label.textContent = group.label;
          box.appendChild(label);
        }
        const row = document.createElement("div");
        row.className = "swatches";
        group.options.forEach((option, i) => {
          const picked = { ...base, ...option.patch };
          const b = document.createElement("button");
          b.type = "button";
          b.className = "swatch";
          if (option.hex) {
            b.style.background = option.hex;
            b.style.setProperty("--swatch-glow", option.hex);
          } else {
            b.classList.add("swatch-look");
            b.innerHTML = lookSvg({ ...picked, ...option.show }, color);
          }
          const on = option.on ?? (this.look !== null && sameLook(picked, this.look));
          const label = `${group.label} ${i + 1}`;
          b.setAttribute("aria-pressed", on ? "true" : "false");
          b.setAttribute("aria-label", label);
          b.title = label;
          b.addEventListener("click", () => this._selectLook(picked));
          row.appendChild(b);
        });
        box.appendChild(row);
        return box;
      }),
    );
  }

  private _selectLook(look: Look): void {
    this.look = look;
    localStorage.setItem(LS_AVATAR_LOOK, JSON.stringify(look));
    this._syncAvatarEditor();
    void this._renderLook();
  }

  /** Rasterize the look in the current colour into `this.avatar`.
   *  A stale render (colour or look changed meanwhile) is dropped. */
  private async _renderLook(): Promise<void> {
    const look = this.look;
    if (!look) return;
    const color = elJoinColor.value;
    try {
      const data = await encodeLook(look, color);
      if (look !== this.look || color !== elJoinColor.value) return;
      this._setAvatar(data);
    } catch {
      this._avatarFailed();
    }
  }

  /** The join card has a line for errors; the settings panel has the toasts. */
  private _avatarFailed(): void {
    if (elProfileFields.parentElement === elSettingsProfileSlot) this.showToast(t.errAvatar, "error");
    else this.showError(t.errAvatar);
  }

  private _setAvatar(data: string): void {
    this.avatar = data;
    localStorage.setItem(LS_AVATAR, data);
    elJoinError.setAttribute("hidden", "");
    this._refreshAvatar();
    this._profileChanged();
  }

  /** (Re-)label the swatches in the active language. */
  private _syncSwatchLabels(): void {
    for (const s of elSwatches.querySelectorAll<HTMLButtonElement>(".swatch")) {
      const label = s.dataset.custom
        ? t.colorCustom
        : PALETTE.find((p) => p.hex === s.dataset.color)?.name();
      if (label) {
        s.setAttribute("aria-label", label);
        s.title = label;
      }
    }
  }

  private _syncSwatchSelection(): void {
    const current = elJoinColor.value.toLowerCase();
    const swatches = elSwatches.querySelectorAll<HTMLButtonElement>(".swatch");
    let matched = false;
    for (const s of swatches) {
      if (s.dataset.custom) continue;
      const on = !this.custom && s.dataset.color?.toLowerCase() === current;
      s.setAttribute("aria-pressed", on ? "true" : "false");
      if (on) matched = true;
    }
    const customSwatch = elSwatches.querySelector<HTMLButtonElement>(".swatch-custom");
    if (customSwatch) {
      const on = this.custom || !matched;
      customSwatch.setAttribute("aria-pressed", on ? "true" : "false");
      customSwatch.style.setProperty("--swatch-glow", elJoinColor.value);
      if (on) customSwatch.style.background = elJoinColor.value;
      else customSwatch.style.removeProperty("background");
    }
  }

  private _refreshAvatar(): void {
    const name = elJoinName.value.trim();
    const color = elJoinColor.value;
    elAvatarInitial.textContent = (name[0] ?? "?").toUpperCase();
    elAvatar.style.setProperty("--avatar-glow", hexToGlow(color));
    elAvatarInitial.style.color = pickInk(color);
    if (this.avatar) {
      elAvatar.classList.add("has-image");
      elAvatar.style.background = `url("${this.avatar}") center / cover, ${color}`;
      elAvatarRemove.removeAttribute("hidden");
    } else {
      elAvatar.classList.remove("has-image");
      elAvatar.style.background = color;
      elAvatarRemove.setAttribute("hidden", "");
    }
  }

  // -------------------------------------------------------------------------
  // Avatar upload (Slack-style profile photo)
  // -------------------------------------------------------------------------

  /** Encode the picked image like a preset; a photo replaces any preset. */
  private async _setAvatarFromFile(file: File): Promise<void> {
    const url = URL.createObjectURL(file);
    try {
      const data = encodeAvatar(await loadImage(url));
      this.look = null;
      localStorage.removeItem(LS_AVATAR_LOOK);
      this._syncAvatarEditor();
      this._setAvatar(data);
    } catch {
      this._avatarFailed();
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  private _clearAvatar(): void {
    this.avatar = "";
    this.look = null;
    localStorage.removeItem(LS_AVATAR);
    localStorage.removeItem(LS_AVATAR_LOOK);
    this._syncAvatarEditor();
    this._refreshAvatar();
    this._profileChanged();
  }

  /** A profile field changed. On the join card the form's submit carries it;
   *  in the office it goes out once the edits pause, so that typing a name is
   *  one change to everyone else, not one per key. */
  private _profileChanged(): void {
    if (elProfileFields.parentElement !== elSettingsProfileSlot) return;
    window.clearTimeout(this.profileTimer);
    this.profileTimer = window.setTimeout(() => this._sendProfile(), 400);
  }

  /** Save and announce the profile — unless the name is empty, which is a
   *  name half retyped rather than one to wear. */
  private _sendProfile(): void {
    this.profileTimer = 0;
    const name = elJoinName.value.trim();
    if (!name) return;
    const color = elJoinColor.value;
    this._persistProfile(name, color);
    this.callbacks.onProfileChange({ name, color, avatar: this.avatar });
  }

  /** Leaving the profile tab: a pending edit goes out now, and a name left
   *  empty goes back to the one in use. */
  private _settleProfile(): void {
    if (this.profileTimer) {
      window.clearTimeout(this.profileTimer);
      this._sendProfile();
    }
    if (!elJoinName.value.trim()) {
      elJoinName.value = localStorage.getItem(LS_NAME) ?? "";
      this._refreshAvatar();
    }
  }

  private _persistProfile(name: string, color: string): void {
    localStorage.setItem(LS_NAME, name);
    localStorage.setItem(LS_COLOR, color);
  }

  private _restoreFromStorage(): void {
    // Seed the (build-time injectable) defaults first; saved values override.
    elJoinServer.value = DEFAULT_SERVER;
    elJoinAuth.value = DEFAULT_AUTH_SERVER;
    const name = localStorage.getItem(LS_NAME);
    const color = localStorage.getItem(LS_COLOR);
    const avatar = localStorage.getItem(LS_AVATAR);
    // Only trust what we wrote ourselves: a small image data URL.
    if (avatar && avatar.startsWith("data:image/") && avatar.length <= AVATAR_MAX_CHARS) {
      this.avatar = avatar;
    }
    const look = localStorage.getItem(LS_AVATAR_LOOK);
    const preset = localStorage.getItem(LS_AVATAR_PRESET);
    if (look) {
      this.look = parseLook(look);
    } else if (preset) {
      // A preset picked before the look editor: carry it over as its look.
      this.look = presetLook(preset);
      if (this.look) localStorage.setItem(LS_AVATAR_LOOK, JSON.stringify(this.look));
      localStorage.removeItem(LS_AVATAR_PRESET);
    }
    const server = localStorage.getItem(LS_SERVER);
    const authServer = localStorage.getItem(LS_AUTH);
    // Under Tauri the session lives in the keychain; purge any token a
    // previous (pre-keychain) build left in localStorage.
    if (this.tauri) localStorage.removeItem(LS_TOKEN);
    const token = this.tauri ? null : localStorage.getItem(LS_TOKEN);
    if (token) {
      elJoinToken.value = token;
    }
    if (authServer) {
      if (!import.meta.env.DEV && isLoopbackUrl(authServer)) {
        localStorage.removeItem(LS_AUTH);
      } else {
        elJoinAuth.value = authServer;
      }
    }
    if (name) elJoinName.value = name;
    if (color) {
      elJoinColor.value = color;
      this.custom = !PALETTE.some((p) => p.hex.toLowerCase() === color.toLowerCase());
    }
    if (server) {
      if (!import.meta.env.DEV && isLoopbackUrl(server)) {
        localStorage.removeItem(LS_SERVER);
      } else {
        elJoinServer.value = server;
      }
    }
    this._syncSwatchSelection();
    this._syncAvatarEditor();
    // Re-render the look so artwork changes between versions reach peers.
    if (this.look) void this._renderLook();
  }

  private _persistToStorage(name: string, color: string, serverUrl: string, token: string): void {
    this._persistProfile(name, color);
    persistUrlDeviation(LS_SERVER, serverUrl, DEFAULT_SERVER);
    persistUrlDeviation(LS_AUTH, elJoinAuth.value.trim(), DEFAULT_AUTH_SERVER);
    // Plain-browser fallback only: under Tauri, tokens live in the keychain
    // and never touch localStorage (AUTH_PLAN §2).
    if (token && !this.tauri) localStorage.setItem(LS_TOKEN, token);
    else localStorage.removeItem(LS_TOKEN);
  }

  private _bindForm(): void {
    elJoinName.addEventListener("input", () => {
      this._refreshAvatar();
      this._profileChanged();
    });

    // Avatar upload: the preview circle opens the picker; × clears the photo.
    elAvatar.addEventListener("click", () => elAvatarFile.click());
    elAvatarFile.addEventListener("change", () => {
      const file = elAvatarFile.files?.[0];
      elAvatarFile.value = ""; // re-picking the same file must re-fire change
      if (file) void this._setAvatarFromFile(file);
    });
    elAvatarRemove.addEventListener("click", () => this._clearAvatar());

    elChatForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const text = elChatInput.value.trim();
      const files = this.stagedFiles;
      if ((!text && files.length === 0) || this.chatSending) return;
      this.setChatSending(true);
      void this.callbacks.onPostNote(text, files).then((sent) => {
        this.setChatSending(false);
        if (!sent) return;
        // Cleared now rather than on the next `notes`: that may be someone
        // else's change. A refusal reaches only us (restoreChatDraft).
        this.sentNote = text;
        this.sentFiles = files;
        elChatInput.value = "";
        this.setStaged([]);
      });
    });
    // Three ways in for a file: the button, the clipboard, a drop on the panel.
    elChatAttach.addEventListener("click", () => elChatFile.click());
    elChatFile.addEventListener("change", () => {
      const files = [...(elChatFile.files ?? [])];
      elChatFile.value = ""; // re-picking the same file must re-fire change
      this.stageFiles(files);
    });
    elChatInput.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.length === 0 || !this.chatLimits) return;
      e.preventDefault();
      this.stageFiles(files);
    });
    const carriesFiles = (e: DragEvent) =>
      this.chatLimits !== null && (e.dataTransfer?.types.includes("Files") ?? false);
    elChatPanel.addEventListener("dragover", (e) => {
      if (carriesFiles(e)) elChatPanel.classList.add("is-dropping");
    });
    elChatPanel.addEventListener("dragleave", (e) => {
      if (!elChatPanel.contains(e.relatedTarget as Node | null)) elChatPanel.classList.remove("is-dropping");
    });
    elChatPanel.addEventListener("drop", (e) => {
      elChatPanel.classList.remove("is-dropping");
      if (carriesFiles(e)) this.stageFiles([...e.dataTransfer!.files]);
    });
    // A file dropped on the window — the chat or anywhere else — must never
    // make the webview navigate to it.
    for (const type of ["dragover", "drop"] as const) {
      window.addEventListener(type, (e) => e.preventDefault());
    }
    const hideLightbox = () => {
      elChatLightbox.hidden = true;
      elChatLightboxImg.removeAttribute("src");
    };
    bindOverlayDismiss(elChatLightbox, hideLightbox);
    elChatLightboxClose.addEventListener("click", hideLightbox);
    // Escape hands the keyboard back to walking.
    elChatInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") elChatInput.blur();
    });
    elChatToggle.addEventListener("click", () => this.callbacks.onSetChatOpen(elChatPanel.hidden));
    elSpaceLock.addEventListener("click", () =>
      this.callbacks.onSetSpaceLock(elSpaceLock.getAttribute("aria-pressed") !== "true"),
    );
    elChatClose.addEventListener("click", () => this.callbacks.onSetChatOpen(false));

    elJoinForm.addEventListener("submit", (e) => {
      e.preventDefault();

      const name = elJoinName.value.trim();
      const color = elJoinColor.value;
      const serverUrl = elJoinServer.value.trim();
      const token = elJoinToken.value.trim();

      if (!name) {
        this.showError(t.errName);
        elJoinName.focus();
        return;
      }
      if (!serverUrl) {
        this.showError(t.errServer);
        this.showServerSettings(elJoinServer);
        return;
      }

      if (elJoinBtn.dataset.connecting === "true") {
        this.callbacks.onCancelConnect();
        return;
      }
      this.setConnecting(true);
      elJoinError.setAttribute("hidden", "");

      this._persistToStorage(name, color, serverUrl, token);
      this.callbacks.onJoin({ name, color, avatar: this.avatar, serverUrl, token });
    });
  }

  private _bindHud(): void {
    elMic.addEventListener("click", () => this.callbacks.onMicToggle());
    elLeave.addEventListener("click", () => this.callbacks.onLeave());
  }

  private _bindSettings(): void {
    elSettingsBtn.addEventListener("click", () => this.showSettings("audio"));
    elSettingsTabs.addEventListener("click", (e) => {
      const tab = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-tab]")?.dataset.tab;
      if (tab) this._showSettingsTab(tab as SettingsTab);
    });
    elBackgroundFile.addEventListener("change", () => {
      const file = elBackgroundFile.files?.[0];
      elBackgroundFile.value = ""; // re-picking the same file must re-fire change
      if (file) void this._setBackgroundFromFile(file);
    });
    elSettingsClose.addEventListener("click", () => this._closeSettings());
    elAutostartToggle.addEventListener("change", () => {
      this.callbacks.onSetAutostart(elAutostartToggle.checked);
    });
    bindOverlayDismiss(elSettings, () => this._closeSettings());
  }

  private _bindReconnect(): void {
    elReconnectCancel.addEventListener("click", () => this.callbacks.onCancelReconnect());
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Choose dark or light ink for legibility on a given background color. */
function pickInk(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return "#fff";
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum > 0.6 ? "#3a2e20" : "#ffffff";
}

/** A translucent version of a hex color, used for the avatar's soft glow. */
function hexToGlow(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return "rgba(181, 79, 44, 0.6)";
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, 0.5)`;
}

/**
 * A picked background as a JPEG data URL, scaled down to just cover a
 * 1280×720 frame — more than a camera sends, and a photo straight off a
 * phone would crowd localStorage.
 */
function encodeBackground(img: HTMLImageElement): string {
  const { naturalWidth: w, naturalHeight: h } = img;
  if (w === 0 || h === 0) throw new Error("empty image");
  const scale = Math.min(1, Math.max(1280 / w, 720 / h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no 2d context");
  // Flatten transparency onto white (JPEG has no alpha channel).
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.85);
}

/**
 * Point a video element at `stream` (null: stop it). Playback starts only
 * when the stream changed, so a live video doesn't restart. Every panel video
 * is muted: remote video streams carry no audio (voice goes through the Web
 * Audio gain path) and the local preview must not feed back — muting also
 * keeps autoplay policy from ever blocking playback.
 */
function playIn(video: HTMLVideoElement, stream: MediaStream | null): void {
  if (video.srcObject === stream) return;
  if (!stream) video.pause();
  video.srcObject = stream;
  if (stream) {
    void video.play().catch(() => {
      /* Autoplay policy; muted playback is normally always allowed. */
    });
  }
}

/** An empty grid/strip tile for the video `key`: the video, and a name label. */
function videoTile(key: string): HTMLButtonElement {
  const tile = document.createElement("button");
  tile.type = "button";
  tile.className = "video-tile";
  tile.dataset.key = key;
  const video = document.createElement("video");
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true;
  const name = document.createElement("span");
  name.className = "video-tile-name";
  tile.append(video, name);
  return tile;
}
