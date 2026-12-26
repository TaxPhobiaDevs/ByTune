/**
 * Rooms on the player's side. The room (backend/services/rooms.ts) is the authority on what plays: its state
 * is applied to the player here, and what the listener does while in one (another song, play, pause,
 * a seek, the queue) is sent to the room rather than just happening here. A start or a seek waits for
 * the room's answer, which anchors it 600 ms ahead, so it begins on everyone's computer at once.
 *
 * While in a room the listener's own queue is set aside (room:stash) and comes back on leaving;
 * crossfade, Automix, skip silence, playback speed and AutoPlay sit out (inRoom, read by lib/audio and
 * lib/autoplay), shuffle and repeat are off, and songs from this computer can't play.
 */
import { hasBridge, requireBridge } from "./bridge";
import { ipcMessage } from "./spotify";
import {
  canPlayback,
  canQueueAdd,
  canQueueEdit,
  canSkip,
  effectivePerms,
  MAX_ROOM_QUEUE,
  offBy,
  roomCodeIn,
  roomPosition,
  sanitizeTrackAttribution,
} from "./roomSync";
import { createSlidingWindowLimiter, RENDERER_IN_LIMITS, sanitizeChatText } from "./roomSocial";
import { usePlayer, type RepeatMode } from "../stores/player";
import { inRoom, stoppingHere, useRoom, type LocalStop } from "../stores/room";
import { useSettings } from "../stores/settings";
import { useUI } from "../stores/ui";
import type {
  RoomChange,
  RoomCreateOptions,
  RoomEphemeralEvent,
  RoomMemberRole,
  RoomSettingsPatch,
  RoomView,
  Track,
} from "../types";

const isLocal = (t: Track | null | undefined): boolean => !!t && (t.id.startsWith("local:") || !!t.localPath);
const ids = (list: readonly Track[]): string => list.map((t) => t.id).join(" ");
const toast = (text: string, kind: "info" | "error" = "info"): void => useUI.getState().toast(text, kind);

/** What of the player's upcoming songs the room gets: none from this computer, and only as many as it holds. */
const roomQueue = (p: { queue: Track[]; index: number }): Track[] =>
  p.queue
    .slice(p.index + 1)
    .filter((t) => !isLocal(t))
    .slice(0, MAX_ROOM_QUEUE);

/** True while the room's state is being applied: those player changes are the room's, not the listener's. */
let applying = false;
/** Set while the room's start is still ahead: the player waits for it paused. */
let startTimer = 0;
/** This computer stopped on its own (stores/room stopHere): it follows the room quietly, not playing. */
let sittingOut: LocalStop | null = null;

function setSittingOut(next: LocalStop | null): void {
  sittingOut = next;
  const active = next !== null;
  if (useRoom.getState().sittingOut !== active) {
    useRoom.setState({ sittingOut: active });
  }
}

/** Re-join room playback immediately after sitting out locally (sleep timer, audio device lost, etc.). */
export function rejoinRoomPlayback(): void {
  setSittingOut(null);
  const view = useRoom.getState().view;
  if (view.state) apply(view);
}

function cancelStart(): void {
  window.clearTimeout(startTimer);
  startTimer = 0;
}

function quietly(change: () => void): void {
  applying = true;
  try {
    change();
  } finally {
    applying = false;
  }
}

/** Puts the player where the room is: its song, its queue, its moment, playing or not. */
function apply(view: RoomView): void {
  const s = view.state;
  if (!s) return;
  cancelStart();
  // A song this computer couldn't play is behind it once the room has moved on.
  if (sittingOut?.until === "next song" && sittingOut.song !== s.track?.id) setSittingOut(null);
  const at = roomPosition(s, Date.now() + view.offsetMs);
  const playing = s.playing && !sittingOut;
  const startNow = playing && at.startsInMs === 0;
  quietly(() => {
    const p = usePlayer.getState();
    const current = p.queue[p.index];
    if (!s.track) {
      // Joining or sitting in an empty room must clear the listener's stashed personal queue
      // so pressing Play doesn't broadcast the old personal queue into the room.
      if (p.queue.length > 0 || p.playing) {
        usePlayer.setState({
          queue: [],
          index: -1,
          position: 0,
          playing: false,
          autoplayCount: 0,
          awaitingAutoplay: false,
          playingFrom: null,
          unshuffled: null,
        });
      }
      return;
    }
    if (current?.id !== s.track.id) {
      // One change: the engine loads the song from `position` (its resume point), paused or playing.
      usePlayer.setState({
        queue: [s.track, ...s.queue],
        index: 0,
        position: at.ms / 1000,
        playing: startNow,
        error: null,
        autoplayCount: 0,
        awaitingAutoplay: false,
        contextId: p.contextId + 1,
        playingFrom: null,
        unshuffled: null,
      });
    } else {
      if (ids(p.queue.slice(p.index + 1)) !== ids(s.queue)) {
        usePlayer.setState({ queue: [...p.queue.slice(0, p.index + 1), ...s.queue], autoplayCount: 0 });
      }
      if (offBy(p.position * 1000, at.ms)) p.seek(at.ms / 1000);
      if (p.playing !== startNow) usePlayer.getState().setPlaying(startNow);
    }
  });
  // A start anchored ahead: everyone begins at the same moment.
  if (playing && at.startsInMs > 0) {
    startTimer = window.setTimeout(() => {
      startTimer = 0;
      if (useRoom.getState().view.state?.seq === s.seq && !sittingOut) quietly(() => usePlayer.getState().setPlaying(true));
    }, at.startsInMs);
  }
}

/* ---------------- what the listener does, sent to the room ---------------- */

/**
 * A song new to the room, signed by the listener. A saved song may still name who added it to an
 * earlier room, and the server refuses a new song signed by someone else.
 */
function signedByMe(t: Track, me: string | null, meName: string | null): Track {
  return { ...t, addedBy: sanitizeTrackAttribution({ userId: me, name: meName }) };
}

/** Preserves existing server queue objects untouched (for JSONB prefix checks) and stamps `addedBy` on new tracks. */
function prepareRoomQueue(localQueue: Track[], serverQueue: readonly Track[], me: string | null, meName: string | null): Track[] {
  const pool = new Map<string, Track[]>();
  for (const t of serverQueue) {
    const bucket = pool.get(t.id);
    if (bucket) bucket.push(t);
    else pool.set(t.id, [t]);
  }
  return localQueue.map((t) => {
    const bucket = pool.get(t.id);
    if (bucket && bucket.length > 0) return bucket.shift()!;
    return signedByMe(t, me, meName);
  });
}

function prepareRoomTrack(
  localTrack: Track | null,
  serverTrack: Track | null,
  serverQueue: readonly Track[],
  me: string | null,
  meName: string | null
): Track | null {
  if (!localTrack) return null;
  if (serverTrack && serverTrack.id === localTrack.id) return serverTrack;
  const fromQueue = serverQueue.find((t) => t.id === localTrack.id);
  return fromQueue ?? signedByMe(localTrack, me, meName);
}

/** `says`: what the listener is told when it goes (songs of theirs that stay out of the room). */
let intent: { lead: boolean; note: string; says: string[]; ended: boolean } | null = null;
let sending: Promise<void> = Promise.resolve();
/** Number of queued/in-flight room updates: while > 0, incoming echoes must not revert local state. */
let pendingSends = 0;
let endJitterTimer = 0;
/** Renderer-side anti-spam limiter & dedup ring for incoming ephemeral events. */
const ephemeralInLimiter = createSlidingWindowLimiter();
const seenEphemeralIds = new Set<string>();
const MAX_SEEN_EPHEMERAL_IDS = 128;

function rememberEphemeralId(id: string): boolean {
  if (seenEphemeralIds.has(id)) return false;
  seenEphemeralIds.add(id);
  if (seenEphemeralIds.size > MAX_SEEN_EPHEMERAL_IDS) {
    const oldest = seenEphemeralIds.values().next().value;
    if (oldest !== undefined) seenEphemeralIds.delete(oldest);
  }
  return true;
}

function resetEphemeralSession(): void {
  ephemeralInLimiter.clear();
  seenEphemeralIds.clear();
  useRoom.getState().clearSessionExtras();
}

/** Collects one action's changes (it may make several) and sends them once. */
function propose(lead: boolean, note: string, says: string[] = [], ended = false): void {
  const first = !intent;
  intent = intent
    ? {
        lead: intent.lead || lead,
        note: note || intent.note,
        says: [...new Set([...intent.says, ...says])],
        ended: intent.ended && ended,
      }
    : { lead, note, says, ended };
  if (first) {
    pendingSends++;
    queueMicrotask(() => {
      sending = sending.then(send).finally(() => {
        pendingSends = Math.max(0, pendingSends - 1);
      });
    });
  }
}

async function send(): Promise<void> {
  const want = intent;
  intent = null;
  const room = useRoom.getState().view;
  const s = room.state;
  if (!want || !s) return;
  const p = usePlayer.getState();
  const rawTrack = p.queue[p.index] ?? null;
  if (isLocal(rawTrack)) {
    toast("Songs from this computer can't play in a room");
    apply(room);
    return;
  }
  const rawQueue = roomQueue(p);
  // Stopped here only to wait for the room's common start, or on its own (stopHere): for the room
  // it's still playing.
  const playing = p.playing || (s.playing && (startTimer !== 0 || sittingOut !== null));

  // Client-side granular permission guard (server also enforces authoritatively in room_update).
  const trackChanged = rawTrack?.id !== s.track?.id;
  const playingChanged = playing !== s.playing;
  const queueChanged = ids(rawQueue) !== ids(s.queue);
  const isPureAppend =
    queueChanged &&
    rawQueue.length > s.queue.length &&
    ids(rawQueue.slice(0, s.queue.length)) === ids(s.queue);
  const hostOnlyBlocked = s.hostOnly && effectivePerms(s, room.me) === 0;

  if (!want.ended) {
    if (trackChanged && !canSkip(s, room.me)) {
      toast(hostOnlyBlocked ? "Only the host controls the music in this room" : "Only the host or DJs can change tracks in this room");
      apply(room);
      return;
    }
    // Jumping deep into the shared queue (dropping intermediate tracks) requires QUEUE_EDIT.
    if (trackChanged && queueChanged) {
      const isSimpleNext = s.queue.length > 0 && rawTrack?.id === s.queue[0]?.id && ids(rawQueue) === ids(s.queue.slice(1));
      if (!isSimpleNext && !canQueueEdit(s, room.me)) {
        toast(hostOnlyBlocked ? "Only the host controls the music in this room" : "Only the host or DJs can edit the queue in this room");
        apply(room);
        return;
      }
    }
    if (!trackChanged && (playingChanged || want.lead) && !canPlayback(s, room.me)) {
      toast(hostOnlyBlocked ? "Only the host controls the music in this room" : "Only the host or DJs can control playback in this room");
      apply(room);
      return;
    }
    if (!trackChanged && queueChanged) {
      if (isPureAppend && !canQueueAdd(s, room.me)) {
        toast(hostOnlyBlocked ? "Only the host controls the music in this room" : "Only the host or DJs can add songs to the queue in this room");
        apply(room);
        return;
      }
      if (!isPureAppend && !canQueueEdit(s, room.me)) {
        toast(hostOnlyBlocked ? "Only the host controls the music in this room" : "Only the host or DJs can edit the queue in this room");
        apply(room);
        return;
      }
    }
  }

  // Said only for songs the listener added: one played from a playlist that has a few just leaves them out.
  for (const text of want.says) toast(text);
  // Nothing new for the room (none of the songs added could go in): the queue goes back to the room's.
  if (!want.lead && !want.note && rawTrack?.id === s.track?.id && playing === s.playing && ids(rawQueue) === ids(s.queue)) {
    apply(room);
    return;
  }
  const meName = s.members.find((m) => m.userId === room.me)?.name ?? null;
  const track = prepareRoomTrack(rawTrack, s.track, s.queue, room.me, meName);
  const queue = prepareRoomQueue(rawQueue, s.queue, room.me, meName);
  const change: RoomChange = {
    baseSeq: s.seq,
    track,
    positionMs: Math.round(p.position * 1000),
    playing,
    queue,
    lead: want.lead && playing,
    note: want.note,
  };
  // A start or a seek waits here for the room's moment, so it starts with everyone else.
  if (change.lead) quietly(() => usePlayer.getState().setPlaying(false));
  try {
    const view = await requireBridge().roomUpdate(change);
    useRoom.setState({ view });
    useRoom.getState().noteTrackPlayed(view.state?.track ?? null);
    // Only apply immediately if no subsequent user action is already queued behind this one.
    if (!intent && pendingSends <= 1) apply(view);
  } catch (err) {
    toast(ipcMessage(err, "The room didn't take that"), "error");
    if (!intent && pendingSends <= 1) apply(useRoom.getState().view);
  }
}

function watchPlayer(): () => void {
  return usePlayer.subscribe((p, prev) => {
    if (applying || !inRoom()) return;
    const here = stoppingHere();
    if (here) {
      // Stopped on this computer only: the room plays on without it.
      if (prev.playing && !p.playing) setSittingOut(here);
      return;
    }
    // Play, another song, next: the listener wants to hear the room again.
    if (p.playing && !prev.playing) setSittingOut(null);
    const cur = p.queue[p.index];
    const before = prev.queue[prev.index];
    // Every computer reaches a song's end together: moving on (or stopping at the queue's end) needs
    // no common start, and nobody did it.
    const ended = !!before && prev.duration > 0 && prev.position >= prev.duration - 2;
    if (cur?.id !== before?.id) {
      if (ended) {
        const rv = useRoom.getState().view;
        const isHost = !!rv.state && rv.state.hostId === rv.me;
        const seqAtEnd = rv.state?.seq;
        window.clearTimeout(endJitterTimer);
        if (isHost) {
          propose(false, "", [], true);
        } else {
          // Non-hosts yield briefly so the host advances first without an RPC stampede.
          const delay = 350 + Math.floor(Math.random() * 550);
          endJitterTimer = window.setTimeout(() => {
            endJitterTimer = 0;
            if (useRoom.getState().view.state?.seq === seqAtEnd) {
              propose(false, "", [], true);
            }
          }, delay);
        }
      } else {
        propose(true, `played ${cur?.title ?? "a song"}`, [], false);
      }
    } else if (p.seekNonce !== prev.seekNonce) {
      propose(true, "");
    } else if (p.playing !== prev.playing) {
      const s = useRoom.getState().view.state;
      if (p.playing && s?.playing && s.track?.id === cur?.id) {
        // The room never stopped: play joins it again at its moment, without moving it.
        queueMicrotask(() => apply(useRoom.getState().view));
        return;
      }
      propose(p.playing, p.playing ? "pressed play" : ended ? "" : "paused", [], ended);
    } else if (ids(p.queue.slice(p.index + 1)) !== ids(prev.queue.slice(prev.index + 1))) {
      // Named by what reaches the room: none from this computer, and only what fits in its queue.
      const had = new Set(prev.queue.slice(prev.index + 1).map((t) => t.id));
      const added = p.queue.slice(p.index + 1).filter((t) => !had.has(t.id));
      const shared = added.filter((t) => !isLocal(t));
      const fit = roomQueue(p).filter((t) => !had.has(t.id));
      const note = fit.length === 1 ? `added ${fit[0].title}` : fit.length > 1 ? `added ${fit.length} songs` : added.length ? "" : "changed the queue";
      const says: string[] = [];
      if (shared.length < added.length) says.push("Songs from this computer stay out of the room's queue");
      if (fit.length < shared.length) says.push(`The room's queue is full (${MAX_ROOM_QUEUE} songs)`);
      propose(false, note, says);
    }
  });
}

/** Past a song's end by this much with no computer saying so, the room moves on by itself. */
const END_GRACE_MS = 10_000;

/** Every few seconds: a computer that drifted (a slow load, a hiccup) seeks back to the room's moment. */
function watchDrift(): () => void {
  const timer = window.setInterval(() => {
    const view = useRoom.getState().view;
    const s = view.state;
    const p = usePlayer.getState();
    if (!s?.track || applying || intent || pendingSends > 0) return;
    const at = roomPosition(s, Date.now() + view.offsetMs);
    const effectiveDurMs = (s.track.duration > 0 ? s.track.duration : p.duration) * 1000;
    // It played on no computer (or everyone stepped out): on to the next song, as a song ending does.
    if (s.playing && effectiveDurMs > 0 && at.ms >= effectiveDurMs + END_GRACE_MS) return moveOn(view);
    if (p.queue[p.index]?.id !== s.track.id) return apply(view);
    if (s.playing && at.startsInMs === 0 && p.playing && offBy(p.position * 1000, at.ms)) quietly(() => p.seek(at.ms / 1000));
  }, 5000);
  return () => window.clearInterval(timer);
}

/** The room's song is over and no computer said so: the next one, the way a song ending moves on. */
function moveOn(view: RoomView): void {
  const s = view.state;
  if (!s?.track) return;
  const [next, ...rest] = s.queue;
  const change: RoomChange = next
    ? { baseSeq: s.seq, track: next, positionMs: 0, playing: true, queue: rest, lead: false, note: "" }
    : { baseSeq: s.seq, track: s.track, positionMs: 0, playing: false, queue: [], lead: false, note: "" };
  pendingSends++;
  sending = sending
    .then(async () => {
      if (useRoom.getState().view.state?.seq !== s.seq) return;
      try {
        const answer = await requireBridge().roomUpdate(change);
        useRoom.setState({ view: answer });
        if (!intent && pendingSends <= 1) apply(answer);
      } catch {
        if (!intent && pendingSends <= 1) apply(useRoom.getState().view);
      }
    })
    .finally(() => {
      pendingSends = Math.max(0, pendingSends - 1);
    });
}

/* ---------------- entering and leaving ---------------- */

interface Snapshot {
  queue: Track[];
  index: number;
  position: number;
  shuffle: boolean;
  repeat: RepeatMode;
  playingFrom: string | null;
}

/** The listener's own queue goes aside while in a room. */
async function setAside(): Promise<void> {
  const p = usePlayer.getState();
  const snapshot: Snapshot = { queue: p.queue, index: p.index, position: p.position, shuffle: p.shuffle, repeat: p.repeat, playingFrom: p.playingFrom };
  await requireBridge().roomStash(snapshot);
}

/** ...and comes back (paused) after leaving, or after a room Ritmo quit in. */
async function bringBack(): Promise<void> {
  const s = (await requireBridge().roomUnstash().catch(() => null)) as Snapshot | null;
  if (!s || !Array.isArray(s.queue) || !s.queue.every((t) => t && typeof t.id === "string")) return;
  cancelStart();
  quietly(() =>
    usePlayer.setState({
      queue: s.queue,
      index: Math.min(Math.max(0, Number(s.index) || 0), Math.max(0, s.queue.length - 1)),
      position: Number(s.position) || 0,
      playing: false,
      shuffle: s.shuffle === true,
      repeat: s.repeat === "all" || s.repeat === "one" ? s.repeat : "off",
      playingFrom: typeof s.playingFrom === "string" ? s.playingFrom : null,
      unshuffled: null,
      autoplayCount: 0,
      contextId: usePlayer.getState().contextId + 1,
    })
  );
}

async function enter(
  open: () => Promise<RoomView>,
  starting: boolean,
  silent = false
): Promise<{ ok: boolean; error?: string }> {
  if (useRoom.getState().busy) return { ok: false, error: "Room action already in progress" };
  useRoom.setState({ busy: true });
  setSittingOut(null);
  const wasInRoom = inRoom();
  try {
    // Only stash the personal queue when entering from outside a Room; switching Room A -> Room B
    // must preserve the original personal queue stash intact.
    if (!wasInRoom) await setAside();
    const view = await open();
    resetEphemeralSession();
    useRoom.setState({ view });
    useRoom.getState().noteTrackPlayed(view.state?.track ?? null);
    quietly(() => {
      usePlayer.getState().dropAutoplay();
      usePlayer.setState({ shuffle: false, repeat: "off", unshuffled: null });
    });
    const p = usePlayer.getState();
    const mine = p.queue[p.index];
    if (starting && view.state && !view.state.track && mine && !isLocal(mine)) {
      // A new room starts with what its host is playing.
      propose(false, `played ${mine.title}`);
    } else {
      apply(view);
    }
    if (useUI.getState().view.name !== "room") {
      useUI.setState({ rightPanel: "room" });
    }
    return { ok: true };
  } catch (err) {
    const msg = ipcMessage(err, "Couldn't open the room");
    if (!silent) toast(msg, "error");
    // Nothing of the player changed: the copy set aside just goes.
    if (!wasInRoom && !inRoom()) await requireBridge().roomUnstash().catch(() => undefined);
    return { ok: false, error: msg };
  } finally {
    useRoom.setState({ busy: false });
  }
}

export const startRoom = (opts?: RoomCreateOptions): Promise<{ ok: boolean; error?: string }> =>
  enter(() => (opts ? requireBridge().roomCreate(opts) : requireBridge().roomCreate()), true);
export const joinRoom = (code: string, opts?: { silent?: boolean }): Promise<{ ok: boolean; error?: string }> =>
  enter(() => requireBridge().roomJoin(code), false, opts?.silent === true);

export async function leaveRoom(): Promise<void> {
  useRoom.setState({ busy: true });
  try {
    await requireBridge().roomLeave(); // the room:state that follows brings the queue back
  } finally {
    useRoom.setState({ busy: false });
  }
}

export async function updateRoomSettings(patch: RoomSettingsPatch): Promise<boolean> {
  try {
    const view = await requireBridge().roomUpdateSettings(patch);
    useRoom.setState({ view });
    return true;
  } catch (err) {
    toast(ipcMessage(err, "Couldn't update room settings"), "error");
    return false;
  }
}

export async function setMemberPerms(userId: string, role: RoomMemberRole, permsOverride?: number | null): Promise<boolean> {
  try {
    const view = await requireBridge().roomSetMemberPerms(userId, role, permsOverride ?? null);
    useRoom.setState({ view });
    useRoom.getState().dismissControlRequest(userId);
    return true;
  } catch (err) {
    toast(ipcMessage(err, "Couldn't update member permissions"), "error");
    return false;
  }
}

export async function voteSkip(): Promise<boolean> {
  try {
    const view = await requireBridge().roomVoteSkip();
    useRoom.setState({ view });
    useRoom.getState().noteTrackPlayed(view.state?.track ?? null);
    apply(view);
    return true;
  } catch (err) {
    toast(ipcMessage(err, "Couldn't vote to skip"), "error");
    return false;
  }
}

export async function resyncRoom(): Promise<boolean> {
  try {
    const view = await requireBridge().roomResync();
    useRoom.setState({ view });
    if (view.state) apply(view);
    return true;
  } catch (err) {
    toast(ipcMessage(err, "Couldn't resync with the room"), "error");
    return false;
  }
}

export async function sendRoomChat(text: string): Promise<boolean> {
  const clean = sanitizeChatText(text);
  if (!clean) return false;
  try {
    await requireBridge().roomBroadcastEphemeral({ kind: "chat", text: clean });
    return true;
  } catch (err) {
    toast(ipcMessage(err, "Couldn't send message"), "error");
    return false;
  }
}

export async function requestRoomControl(): Promise<boolean> {
  try {
    await requireBridge().roomBroadcastEphemeral({ kind: "control_request" });
    toast("Asked the host for control");
    return true;
  } catch (err) {
    toast(ipcMessage(err, "Couldn't ask for control"), "error");
    return false;
  }
}

export async function setRoomAvatarPrivacy(show: boolean): Promise<boolean> {
  useSettings.getState().setShareGoogleAvatarInRooms(show);
  if (!hasBridge()) return true;
  try {
    await requireBridge().authSetRoomAvatarPrivacy(show);
    return true;
  } catch (err) {
    toast(ipcMessage(err, "Couldn't update room avatar visibility"), "error");
    return false;
  }
}

function receivedEphemeral(evt: RoomEphemeralEvent): void {
  const { state, me, offsetMs } = useRoom.getState().view;
  if (!state) return;
  if (!rememberEphemeralId(evt.id)) return;
  // Belt-and-suspenders anti-spam on remote senders (sidecar also rate-limits).
  if (evt.senderId !== me) {
    const lim = RENDERER_IN_LIMITS[evt.kind];
    if (!ephemeralInLimiter.take(`${evt.kind}:${evt.senderId}`, lim.max, lim.windowMs)) return;
  }
  // Align ephemeral timestamp to server clock so relative ages match RoomView/RoomPanel.
  const syncedEvt: RoomEphemeralEvent = { ...evt, sentAt: Date.now() + offsetMs };
  if (syncedEvt.kind === "chat") {
    useRoom.getState().pushChat(syncedEvt);
  } else if (syncedEvt.kind === "control_request") {
    // Only the host needs to display pending "Pass the aux" requests.
    if (me !== state.hostId || syncedEvt.senderId === state.hostId) return;
    useRoom.getState().pushControlRequest(syncedEvt);
  }
}

/** A room's change of state from main: applied, or (the room gone) the listener's own queue back. */
function received(view: RoomView): void {
  const prevState = useRoom.getState().view.state;
  const was = prevState !== null;
  if (prevState && view.state && prevState.id !== view.state.id) {
    resetEphemeralSession();
  }
  useRoom.setState({ view });
  if (view.state) {
    const store = useRoom.getState();
    store.noteTrackPlayed(view.state.track);
    store.pruneControlRequests(view.state, Date.now());
    if (!intent && pendingSends === 0) apply(view);
  } else if (was) {
    cancelStart();
    window.clearTimeout(endJitterTimer);
    endJitterTimer = 0;
    setSittingOut(null);
    resetEphemeralSession();
    if (view.problem) toast(view.problem);
    void bringBack();
  }
}

/** An invite link (ritmo://room/CODE): asks before joining. */
async function takeInvite(): Promise<void> {
  const code = await requireBridge().roomTakeInvite();
  if (!code || !roomCodeIn(code)) return;
  if (useRoom.getState().view.state?.code === code) {
    useUI.setState({ rightPanel: "room" });
    return;
  }
  useUI.getState().openDialog({
    title: `Join room ${code}?`,
    body: inRoom()
      ? "You'll leave the room you're in. What you were playing before stays aside until you leave this one."
      : "Everyone in a room hears the same song at the same moment. What you're playing is set aside and comes back when you leave.",
    confirmLabel: "Join",
    onConfirm: () => void joinRoom(code),
  });
}

/** Starts the room side of the player: once, at app start. */
export function listenForRooms(): () => void {
  if (!hasBridge()) return () => undefined;
  const bridge = requireBridge();
  const stops = [
    watchPlayer(),
    watchDrift(),
    bridge.onRoomState(received),
    ...(bridge.onRoomEphemeral ? [bridge.onRoomEphemeral(receivedEphemeral)] : []),
    bridge.onRoomInvite(() => void takeInvite()),
  ];
  void bridge
    .roomCurrent()
    .then((view) => {
      useRoom.setState({ view });
      if (view.state) {
        useRoom.getState().noteTrackPlayed(view.state.track);
        apply(view);
      } else {
        return bringBack(); // a room Ritmo quit or crashed in, or one left while the page was gone
      }
    })
    .then(() => takeInvite())
    .catch(() => undefined);
  return () => {
    cancelStart();
    for (const stop of stops) stop();
  };
}
