// End-to-end protocol smoke test for the Hiroba server (wire v2).
// Drives the running server with simulated WebSocket clients and asserts the
// wire protocol behaves per PROTOCOL.md. Uses Node's global WebSocket.
//
// Usage: HIROBA_WS=ws://127.0.0.1:8799/ws node smoke.mjs
const URL = process.env.HIROBA_WS || "ws://127.0.0.1:8799/ws";

let failures = 0;
function ok(cond, msg) {
  console.log(`${cond ? "  ✓" : "  ✗ FAIL"} ${msg}`);
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Client {
  constructor(name) {
    this.name = name;
    this.msgs = [];
    this.closed = false;
    this.ws = new WebSocket(URL);
    this.ws.addEventListener("message", (e) => this.msgs.push(JSON.parse(e.data)));
    this.ws.addEventListener("close", () => { this.closed = true; });
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener("open", res);
      this.ws.addEventListener("error", rej);
    });
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  // Wait until a message matching pred arrives (or timeout). Returns it.
  async wait(pred, ms = 2000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const m = this.msgs.find(pred);
      if (m) return m;
      await sleep(20);
    }
    return null;
  }
  async waitClosed(ms = 2000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && !this.closed) await sleep(20);
    return this.closed;
  }
  drain(t) { return this.msgs.filter((m) => m.t === t); }
  clear() { this.msgs.length = 0; }
  close() { this.ws.close(); }
}

(async () => {
  console.log(`Connecting to ${URL}`);

  // ── 1) A joins → welcome (both scopes) ──────────────────────────────────
  const A = new Client("A");
  await A.ready;
  A.send({ t: "hello", name: "Aoi", color: "#4f9dde" });
  const wA = await A.wait((m) => m.t === "welcome");
  ok(!!wA, "A receives welcome");
  ok(typeof wA?.id === "string", "welcome.id is a string");
  ok(wA?.org?.id && wA?.org?.name, "welcome.org has id + name");
  ok(wA?.spaceId === "lobby", "A lands in the lobby");
  ok(wA?.space?.kind === "lobby", "welcome.space.kind = lobby");
  ok(wA?.space?.nearRadius === 150, "lobby nearRadius = 150 (camelCase)");
  ok(wA?.space?.farRadius === 180, "lobby farRadius = 180 (camelCase)");
  ok(wA?.space?.capacity === 10, "lobby capacity = 10");
  ok(wA?.space?.tickHz >= 10 && wA?.space?.tickHz <= 15, "lobby tickHz in 10..15");
  ok(typeof wA?.space?.capacity === "number", "space carries a capacity");
  ok(wA?.you?.muted === true, "A starts muted (FR-12)");
  ok(Array.isArray(wA?.peers) && wA.peers.length === 0, "A sees no in-space peers yet");
  ok(Array.isArray(wA?.roster) && wA.roster.length === 0, "A sees an empty roster");
  const lobby = wA.spaces.find((s) => s.id === "lobby");
  const team = wA.spaces.find((s) => s.kind === "team");
  ok(!!lobby && !!team, "catalog has a lobby + a default team space");
  ok(team?.nearRadius >= Math.hypot(team.width, team.height) - 1, "team radius ≥ diagonal (group call)");
  const idA = wA.id;

  // ── 2) B joins → A gets presence (org) + space_joined (lobby) ────────────
  const B = new Client("B");
  await B.ready;
  B.send({ t: "hello", name: "Ren", color: "#e0708a" });
  const wB = await B.wait((m) => m.t === "welcome");
  ok(!!wB, "B receives welcome");
  ok(wB?.roster?.some((m) => m.id === idA), "B's roster contains A (org scope)");
  ok(wB?.peers?.some((p) => p.id === idA), "B's in-space peers contains A (same space)");
  const idB = wB.id;

  const presBonA = await A.wait((m) => m.t === "presence" && m.member?.id === idB);
  ok(!!presBonA, "A receives presence for B (org roster upsert)");
  ok(presBonA?.member?.spaceId === "lobby", "presence.member.spaceId = lobby");
  ok(presBonA?.member?.status === "active", "B's effective status is active");
  const joinedBonA = await A.wait((m) => m.t === "space_joined" && m.peer?.id === idB);
  ok(!!joinedBonA, "A receives space_joined for B (space scope)");
  ok(joinedBonA?.peer?.name === "Ren", "space_joined carries B's name");

  // ── 2.5) Bulletin board: one per space, full list on every change ───────
  const boardA = await A.wait((m) => m.t === "notes");
  ok(boardA?.spaceId === "lobby" && boardA.notes.length === 0, "A receives the lobby's (empty) board after welcome");
  A.clear(); B.clear();
  A.send({ t: "post_note", text: "  back at 15:00\n " });
  const postedA = await A.wait((m) => m.t === "notes" && m.notes.length === 1);
  const postedB = await B.wait((m) => m.t === "notes" && m.notes.length === 1);
  ok(postedA?.notes[0].text === "back at 15:00", "a posted note reaches its author, trimmed to one line");
  ok(postedB?.notes[0].authorName === "Aoi", "…and everyone else in the space, with the author's name");
  ok(postedA?.notes[0].removable && postedB?.notes[0].removable, "without accounts everyone may remove any note");
  ok(!("authorSub" in (postedB?.notes[0] ?? {})), "the author's sub never goes on the wire");
  ok(postedA?.canReact === false, "without accounts nobody may react");
  A.clear();
  A.send({ t: "react", id: postedA.notes[0].id, emoji: "👍" });
  ok(!!(await A.wait((m) => m.t === "error" && m.code === "forbidden")), "…and a reaction is refused with forbidden");
  A.clear();
  A.send({ t: "post_note", text: "again" });
  ok(!!(await A.wait((m) => m.t === "error" && m.code === "note_rate")), "a second post within the cooldown is refused with note_rate");
  B.clear();
  B.send({ t: "post_note", text: " \n " });
  ok(!!(await B.wait((m) => m.t === "error" && m.code === "note_empty")), "a blank note is refused with note_empty");
  A.clear(); B.clear();
  B.send({ t: "remove_note", id: postedB.notes[0].id });
  const removedA = await A.wait((m) => m.t === "notes");
  ok(removedA?.notes.length === 0, "removing a note broadcasts the board again");
  B.send({ t: "post_note", text: "lobby only" });
  await B.wait((m) => m.t === "notes" && m.notes.length === 1);

  // ── 3) Lobby proximity (v1 mechanics, now space-scoped) ─────────────────
  const { width, height } = wA.space;
  A.send({ t: "move", x: 50, y: 50 });
  B.send({ t: "move", x: width - 50, y: height - 50 });
  await sleep(400);
  A.clear(); B.clear();
  await sleep(300);
  ok(A.drain("proximity").length === 0, "no proximity connect while far apart");
  ok(A.drain("state").length === 0, "a still space sends no state");

  // Same space, neither DND, but the proximity engine has not linked them: the
  // server does not relay — B's client would otherwise answer an offer from
  // across the room with its microphone (GHSA-w23x-82p8-437m).
  B.clear();
  A.send({ t: "signal", to: idB, data: { kind: "offer", sdp: "UNLINKED_SDP" } });
  await sleep(300);
  ok(!B.drain("signal").some((m) => m.data?.sdp === "UNLINKED_SDP"), "signal between same-space peers the server has not linked is dropped");

  B.send({ t: "move", x: width - 60, y: height - 50 });
  const stateA = await A.wait((m) => m.t === "state" && m.peers?.some((p) => p.id === idB && p.x === width - 60));
  ok(!!stateA, "A receives state with B's new position");
  ok(!stateA?.peers?.some((p) => p.id === idA), "state excludes the recipient (A)");

  A.clear(); B.clear();
  A.send({ t: "move", x: 500, y: 500 });
  B.send({ t: "move", x: 510, y: 505 });
  const proxA = await A.wait((m) => m.t === "proximity" && m.connect?.length);
  const proxB = await B.wait((m) => m.t === "proximity" && m.connect?.length);
  const cA = proxA?.connect?.find((c) => c.id === idB);
  const cB = proxB?.connect?.find((c) => c.id === idA);
  ok(!!cA && !!cB, "each peer is told to connect to the other");
  const aSmaller = Number(idA) < Number(idB);
  ok(cA?.initiator === aSmaller && cB?.initiator === !aSmaller, "initiator tie-break by smaller id");
  ok(cA?.initiator !== cB?.initiator, "exactly one initiator per pair (no glare)");

  // signal relay (used by both proximity + page links)
  B.clear();
  A.send({ t: "signal", to: idB, data: { kind: "offer", sdp: "FAKE_SDP" } });
  const sig = await B.wait((m) => m.t === "signal");
  ok(sig?.from === idA && sig?.data?.sdp === "FAKE_SDP", "signal relayed verbatim with from = A");

  // mute → space `mute` + org `presence`
  A.clear();
  B.send({ t: "mute", muted: false });
  const muteOnA = await A.wait((m) => m.t === "mute" && m.id === idB);
  ok(muteOnA?.muted === false, "A receives B's space mute change");
  const presMute = await A.wait((m) => m.t === "presence" && m.member?.id === idB && m.member?.muted === false);
  ok(!!presMute, "mute is also reflected in the org roster (presence)");

  // move apart → proximity disconnect (hysteresis)
  A.clear();
  A.send({ t: "move", x: 50, y: 50 });
  B.send({ t: "move", x: width - 50, y: height - 50 });
  const disc = await A.wait((m) => m.t === "proximity" && m.disconnect?.includes(idB), 3000);
  ok(!!disc, "A receives proximity disconnect after moving apart");

  // ── 3.5) DND gates proximity voice (issue #1) ───────────────────────────
  // B goes DND while far from A; A walks up → no link on either side.
  A.clear(); B.clear();
  B.send({ t: "set_status", dnd: true });
  await A.wait((m) => m.t === "presence" && m.member?.id === idB && m.member?.status === "dnd");
  A.clear(); B.clear();
  A.send({ t: "move", x: 500, y: 500 });
  B.send({ t: "move", x: 510, y: 505 });
  await sleep(600);
  ok(!A.drain("proximity").some((m) => m.connect?.length), "walking up to a DND member: no connect for the approacher");
  ok(!B.drain("proximity").some((m) => m.connect?.length), "walking up to a DND member: no connect for the DND member");

  // Signals to a DND member are dropped (no page link between A and B).
  B.clear();
  A.send({ t: "signal", to: idB, data: { kind: "offer", sdp: "BLOCKED_SDP" } });
  await sleep(300);
  ok(!B.drain("signal").some((m) => m.data?.sdp === "BLOCKED_SDP"), "signal to a DND member is dropped");

  // Clearing DND while still in range → the pair links automatically.
  A.clear(); B.clear();
  B.send({ t: "set_status", dnd: false });
  const relinkA = await A.wait((m) => m.t === "proximity" && m.connect?.some((c) => c.id === idB));
  ok(!!relinkA, "clearing DND re-links automatically while still in range");

  // Enabling DND while linked tears the live link down on both sides.
  A.clear(); B.clear();
  B.send({ t: "set_status", dnd: true });
  const dndDiscA = await A.wait((m) => m.t === "proximity" && m.disconnect?.includes(idB));
  const dndDiscB = await B.wait((m) => m.t === "proximity" && m.disconnect?.includes(idA));
  ok(!!dndDiscA && !!dndDiscB, "enabling DND while linked disconnects both sides");

  // Restore: DND off, move apart again for the following sections.
  B.send({ t: "set_status", dnd: false });
  A.send({ t: "move", x: 50, y: 50 });
  B.send({ t: "move", x: width - 50, y: height - 50 });
  await sleep(500);

  // ── 4) Space switch + isolation ─────────────────────────────────────────
  // Link the pair first, so the switch exercises the live-link teardown path.
  A.clear(); B.clear();
  A.send({ t: "move", x: 500, y: 500 });
  B.send({ t: "move", x: 510, y: 505 });
  await A.wait((m) => m.t === "proximity" && m.connect?.some((c) => c.id === idB));

  A.clear(); B.clear();
  B.send({ t: "enter_space", spaceId: team.id });
  const snapB = await B.wait((m) => m.t === "space_snapshot");
  ok(snapB?.spaceId === team.id, "B receives space_snapshot for the team space");
  ok(snapB?.space?.kind === "team", "snapshot carries the team space config");
  ok(Array.isArray(snapB?.peers) && snapB.peers.length === 0, "team space is empty for B");
  const teamBoard = await B.wait((m) => m.t === "notes");
  ok(teamBoard?.spaceId === team.id && teamBoard.notes.length === 0, "the team space has its own board, sent after the snapshot");
  ok(B.msgs.indexOf(teamBoard) > B.msgs.indexOf(snapB), "notes follows space_snapshot");
  const leftBonA = await A.wait((m) => m.t === "space_left" && m.id === idB);
  ok(!!leftBonA, "A receives space_left for B (B left the lobby)");
  const switchDisc = await A.wait((m) => m.t === "proximity" && m.disconnect?.includes(idB));
  ok(!!switchDisc, "A receives a server-authoritative proximity disconnect when B switches space");
  const presMove = await A.wait((m) => m.t === "presence" && m.member?.id === idB && m.member?.spaceId === team.id);
  ok(!!presMove, "A still sees B in the org roster, now in the team space");

  // Now in different spaces: positions must not cross over.
  A.clear(); B.clear();
  A.send({ t: "move", x: 500, y: 500 });
  B.send({ t: "move", x: 300, y: 300 });
  await sleep(500);
  ok(!A.drain("state").some((m) => m.peers?.some((p) => p.id === idB)), "A never sees B's position across spaces");
  ok(A.drain("proximity").length === 0, "no cross-space proximity between A and B");

  // Signaling must not cross spaces either (no page link between A and B).
  B.clear();
  A.send({ t: "signal", to: idB, data: { kind: "offer", sdp: "CROSS_SPACE_SDP" } });
  await sleep(300);
  ok(!B.drain("signal").some((m) => m.data?.sdp === "CROSS_SPACE_SDP"), "signal never crosses spaces without a page link");

  // ── 5) create_space → catalog broadcast ─────────────────────────────────
  A.clear(); B.clear();
  A.send({ t: "create_space", name: "Design" });
  const spacesA = await A.wait((m) => m.t === "spaces" && m.spaces?.some((s) => s.name === "Design"));
  const spacesB = await B.wait((m) => m.t === "spaces" && m.spaces?.some((s) => s.name === "Design"));
  ok(!!spacesA && !!spacesB, "create_space broadcasts the new catalog to the whole org");
  const design = spacesA?.spaces?.find((s) => s.name === "Design");
  ok(design?.kind === "team" && design?.capacity === 10, "created space is a team (capacity 10)");
  ok(design?.layout === "meeting", "create_space without a layout gets the meeting layout");
  ok(spacesA?.spaces?.find((s) => s.kind === "lobby")?.layout === undefined, "the lobby carries no layout");
  A.clear();
  A.send({ t: "create_space", name: "Studio", layout: "desks" });
  const withLayout = await A.wait((m) => m.t === "spaces" && m.spaces?.some((s) => s.name === "Studio"));
  ok(withLayout?.spaces?.find((s) => s.name === "Studio")?.layout === "desks", "create_space keeps the chosen layout");
  A.clear();
  A.send({ t: "create_space", name: " Design " });
  const dup = await A.wait((m) => m.t === "error" && m.code === "space_exists");
  ok(!!dup, "create_space with an existing name is rejected with space_exists");

  // delete_space: refused while someone is inside, then gone for the whole org.
  A.clear(); B.clear();
  A.send({ t: "enter_space", spaceId: design.id });
  await A.wait((m) => m.t === "space_snapshot" && m.spaceId === design.id);
  B.send({ t: "delete_space", spaceId: design.id });
  ok(!!(await B.wait((m) => m.t === "error" && m.code === "space_occupied")), "delete_space is refused while someone is inside");
  A.send({ t: "enter_space", spaceId: "lobby" });
  await A.wait((m) => m.t === "space_snapshot" && m.spaceId === "lobby");
  A.clear(); B.clear();
  B.send({ t: "delete_space", spaceId: design.id });
  const gone = (m) => m.t === "spaces" && !m.spaces?.some((s) => s.id === design.id);
  ok(!!(await A.wait(gone)) && !!(await B.wait(gone)), "delete_space broadcasts the catalog without the space");
  B.send({ t: "delete_space", spaceId: "lobby" });
  ok(!!(await B.wait((m) => m.t === "error" && m.code === "forbidden")), "the lobby cannot be deleted");

  // ── 6) set_status → presence ────────────────────────────────────────────
  A.clear(); B.clear();
  A.send({ t: "set_status", dnd: true });
  const presDnd = await B.wait((m) => m.t === "presence" && m.member?.id === idA && m.member?.status === "dnd");
  ok(!!presDnd, "set_status dnd is reflected in A's roster status (seen by B)");

  // ── 7) Paging (cross-space 1:1): ring → accept ──────────────────────────
  // A is DND → page is rejected before ring.
  B.clear();
  B.send({ t: "page", to: idA });
  const rej = await B.wait((m) => m.t === "page_rejected" && m.to === idA);
  ok(rej?.reason === "dnd", "paging a DND member is rejected with reason=dnd");
  const missedA = await A.wait((m) => m.t === "page_missed" && m.from === idB);
  ok(!!missedA, "a DND member is told who paged them (page_missed), without a ring");
  ok(!A.drain("page_offer").length, "a DND member is not rung");

  // A wave at a DND member is dropped, and not confirmed to the sender.
  A.clear(); B.clear();
  B.send({ t: "wave", to: idA });
  await sleep(150);
  ok(!A.drain("wave").length && !B.drain("waved").length, "a wave at a DND member is dropped and not confirmed");

  // A clears DND → B pages A → ring (no media / no in_call yet).
  A.clear(); B.clear();
  A.send({ t: "set_status", dnd: false });
  await B.wait((m) => m.t === "presence" && m.member?.id === idA && m.member?.status === "active");

  // Waving: the target is told who, the sender that it landed; a second one
  // straight after is dropped.
  B.send({ t: "wave", to: idA });
  const waveA = await A.wait((m) => m.t === "wave" && m.from === idB);
  const wavedB = await B.wait((m) => m.t === "waved" && m.to === idA);
  ok(!!waveA && !!wavedB, "a wave reaches its target (wave) and is confirmed to the sender (waved)");
  A.clear(); B.clear();
  B.send({ t: "wave", to: idA });
  await sleep(150);
  ok(!A.drain("wave").length && !B.drain("waved").length, "a second wave within the cooldown is dropped");
  B.clear(); A.clear();
  B.send({ t: "page", to: idA });
  const ringB = await B.wait((m) => m.t === "page_ringing" && m.to === idA);
  const offerA = await A.wait((m) => m.t === "page_offer" && m.from === idB);
  ok(!!ringB && !!offerA, "page places a ring (ringing to caller, offer to callee)");
  ok(
    !B.drain("presence").some((m) => m.member?.id === idA && m.member?.status === "in_call"),
    "in_call is not set while still ringing",
  );

  // Callee declines → caller gets page_rejected{declined}.
  A.clear(); B.clear();
  A.send({ t: "page_end", to: idB });
  const declined = await B.wait((m) => m.t === "page_rejected" && m.to === idA);
  ok(declined?.reason === "declined", "declining a ring rejects the caller with reason=declined");

  // Ring again; callee accepts → page_connect + in_call.
  B.clear(); A.clear();
  B.send({ t: "page", to: idA });
  await B.wait((m) => m.t === "page_ringing" && m.to === idA);
  await A.wait((m) => m.t === "page_offer" && m.from === idB);
  A.clear(); B.clear();
  A.send({ t: "page_accept", to: idB });
  const pcB = await B.wait((m) => m.t === "page_connect" && m.peer === idA);
  const pcA = await A.wait((m) => m.t === "page_connect" && m.peer === idB);
  ok(!!pcA && !!pcB, "both peers receive page_connect after accept");
  ok(pcA.initiator !== pcB.initiator, "page has exactly one initiator (tie-break)");
  const callPres = await B.wait((m) => m.t === "presence" && m.member?.id === idA && m.member?.status === "in_call");
  ok(!!callPres, "paged peer's status becomes in_call after accept");

  // A page link is the one sanctioned cross-space audio path: its signaling
  // relays even though A and B are in different spaces (PROTOCOL.md §page).
  B.clear();
  A.send({ t: "signal", to: idB, data: { kind: "offer", sdp: "PAGE_SDP" } });
  const pageSig = await B.wait((m) => m.t === "signal" && m.data?.sdp === "PAGE_SDP");
  ok(!!pageSig, "signal relays across spaces over an established page link (by design)");

  // Joining the live call: C asks, both in it are asked, and until one of
  // them says yes C has no link — nothing C sends reaches the call.
  const C = new Client("C");
  await C.ready;
  C.send({ t: "hello", name: "Chika", color: "#7bd88f" });
  const idC = (await C.wait((m) => m.t === "welcome")).id;
  A.clear(); B.clear();
  C.send({ t: "join_ask", to: idA });
  const asking = await C.wait((m) => m.t === "join_asking" && m.to === idA);
  const askA = await A.wait((m) => m.t === "join_ask" && m.id === idC);
  const askB = await B.wait((m) => m.t === "join_ask" && m.id === idC);
  ok(!!asking && !!askA && !!askB, "join_ask is put to everyone in the call (join_asking to the asker)");
  C.send({ t: "signal", to: idB, data: { kind: "offer", sdp: "JOIN_PENDING_SDP" } });
  await sleep(150);
  ok(!B.drain("signal").some((m) => m.data?.sdp === "JOIN_PENDING_SDP"), "no signal reaches the call before the asker is let in");
  ok(!C.drain("page_connect").length, "the asker is linked to nobody while waiting");

  B.send({ t: "join_answer", id: idC, admit: true });
  const joinEndA = await A.wait((m) => m.t === "join_end" && m.id === idC);
  ok(!!joinEndA, "the others asked are told the request is over (join_end)");
  const pcCA = await C.wait((m) => m.t === "page_connect" && m.peer === idA);
  const pcCB = await C.wait((m) => m.t === "page_connect" && m.peer === idB);
  const pcAC = await A.wait((m) => m.t === "page_connect" && m.peer === idC);
  const pcBC = await B.wait((m) => m.t === "page_connect" && m.peer === idC);
  ok(!!pcCA && !!pcCB && !!pcAC && !!pcBC, "let in, the asker is linked to everyone in the call");
  ok(pcCA?.initiator !== pcAC?.initiator, "each new link has exactly one initiator");
  const joinPres = await A.wait((m) => m.t === "presence" && m.member?.id === idC && m.member?.status === "in_call");
  ok(!!joinPres, "the one let in becomes in_call");

  // A request turned away, and C leaving ends its links.
  C.send({ t: "page_end", to: idA });
  C.send({ t: "page_end", to: idB });
  await B.wait((m) => m.t === "page_end" && m.from === idC);
  C.clear();
  C.send({ t: "join_ask", to: idB });
  await A.wait((m) => m.t === "join_ask" && m.id === idC && m !== askA);
  A.send({ t: "join_answer", id: idC, admit: false });
  const joinRej = await C.wait((m) => m.t === "join_rejected");
  ok(joinRej?.reason === "declined", "a request turned away is join_rejected{declined}");
  C.send({ t: "bye" });
  await A.wait((m) => m.t === "presence_left" && m.id === idC);

  // page_end on live link → other side notified, in_call cleared.
  A.clear(); B.clear();
  B.send({ t: "page_end", to: idA });
  const endA = await A.wait((m) => m.t === "page_end" && m.from === idB);
  ok(!!endA, "page_end is relayed to the other peer");
  const clearPres = await B.wait((m) => m.t === "presence" && m.member?.id === idA && m.member?.status !== "in_call");
  ok(!!clearPres, "in_call is cleared after page_end");

  // ── 8) Disconnect → presence_left ───────────────────────────────────────
  A.clear();
  B.send({ t: "bye" });
  const leftOrg = await A.wait((m) => m.t === "presence_left" && m.id === idB);
  ok(!!leftOrg, "A receives presence_left after B says bye");

  // ── 9) Limits: message size and inbound rate ────────────────────────────
  const big = new Client("Big");
  await big.ready;
  big.send({ t: "hello", name: "Big" });
  await big.wait((m) => m.t === "welcome");
  big.send({ t: "post_note", text: "x".repeat(256 * 1024) });
  ok(await big.waitClosed(), "an oversized message closes the connection");

  const flood = new Client("Flood");
  await flood.ready;
  flood.send({ t: "hello", name: "Flood" });
  await flood.wait((m) => m.t === "welcome");
  for (let i = 0; i < 1500; i++) flood.send({ t: "move", x: 100, y: 100 });
  ok(await flood.waitClosed(), "a client flooding past its inbound allowance is disconnected");

  A.close(); B.close();
  await sleep(100);

  console.log(failures === 0 ? "\nALL PROTOCOL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error("smoke test crashed:", e); process.exit(2); });
