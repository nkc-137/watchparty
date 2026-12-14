/**
 * Shared wire protocol between the extension client and the sync server.
 * Keep this file dependency-free so it can be copied/imported by the extension too.
 */

export type PlaybackAction = "play" | "pause" | "seek";

/**
 * Why a member can't keep playing. "ad" is Prime's server-side ads: the
 * member's player is busy with an ad break, so the room waits for it to end
 * rather than carrying on with the title for everyone else.
 */
export type WaitReason = "buffering" | "ad";

/** What a member is currently watching. Informational only. */
export interface ContentInfo {
  /** Adapter/site name, e.g. "netflix", "prime". */
  site: string;
  /** Stable per-title id within that site. null when the site can't be read. */
  id: string | null;
  /** Human-readable title. */
  title: string | null;
}

/** A single playback control event originating from a member's player. */
export interface PlaybackEvent {
  action: PlaybackAction;
  /** Playback position in seconds at the moment the event was produced. */
  position: number;
  /** Sender clock time (Date.now()) — used for latency/drift compensation. */
  at: number;
  /** What the sender is watching. */
  content?: ContentInfo | null;
}

/** Periodic authoritative state broadcast by the host for drift correction. */
export interface SyncState {
  position: number;
  playing: boolean;
  at: number;
  content?: ContentInfo | null;
  /**
   * The last playback event (by server-assigned seq) the host's player had
   * caught up with when this was sampled. The server drops states older than
   * the room's latest event: a heartbeat sampled before the host's player
   * finished applying someone's seek would otherwise yank everyone back.
   * Absent from older clients, which are trusted as before.
   */
  seq?: number;
}

/**
 * A room-wide pause while someone catches up on buffering. The server owns
 * this: holds begin when a play is requested (or playback stalls) and at least
 * one member is not ready, and end when everyone is ready again.
 */
export interface HoldState {
  /** Display names of the members being waited on. */
  waiting: string[];
  /** Which of `waiting` are sitting through an ad (the rest are buffering). */
  ads?: string[];
  /** Position everyone should hold at, in seconds. */
  position: number;
}

/** Sent when a hold ends. */
export interface HoldRelease {
  /** Position to resume from, in seconds. */
  position: number;
  /** Whether the room was trying to play (vs. was paused anyway). */
  play: boolean;
  /**
   * True when the hold was abandoned on a timeout rather than everyone
   * becoming ready — a member whose client stalled or died must not be able to
   * freeze the party indefinitely.
   */
  timedOut: boolean;
}

export interface ChatMessage {
  /** Server-assigned. */
  id: string;
  name: string;
  text: string;
  at: number;
  /** True for server-generated activity notices (joins, pauses, seeks…). */
  system?: boolean;
}

export interface Member {
  id: string;
  name: string;
  isHost: boolean;
  /** Last reported content. */
  content?: ContentInfo | null;
  /** False while this member's player is buffering. Unknown counts as ready. */
  ready?: boolean;
  /** Why the member isn't ready; absent while ready. */
  waitingFor?: WaitReason;
}

export interface JoinRoomPayload {
  roomCode: string;
  name: string;
  /** Shared secret gate so randoms can't join. */
  secret?: string;
}

export interface JoinRoomResult {
  ok: boolean;
  error?: string;
  youAreHost: boolean;
  members: Member[];
  /** Recent chat so a late joiner doesn't land in an empty panel. */
  history?: ChatMessage[];
  /** Last known state so a late joiner can catch up immediately. */
  state?: SyncState | null;
  /** The room's latest playback-event seq (see SyncState.seq). */
  seq?: number;
}

/** Client -> Server events. */
export interface ClientToServerEvents {
  joinRoom: (
    payload: JoinRoomPayload,
    ack: (result: JoinRoomResult) => void
  ) => void;
  leaveRoom: () => void;
  /** Acked with the seq the server gave the event. */
  playbackEvent: (event: PlaybackEvent, ack?: (seq: number) => void) => void;
  syncState: (state: SyncState) => void;
  chatMessage: (text: string) => void;
  reaction: (emoji: string) => void;
  /** Round-trip latency probe; server acks immediately. */
  ping: (ack: (serverTime: number) => void) => void;
  /** Ask the host to re-broadcast its authoritative state right now. */
  requestSync: () => void;
  /** Report what this member is watching; re-sent whenever it changes. */
  setContent: (info: ContentInfo) => void;
  /**
   * Report whether our player can keep playing, and if not, why. Edge-triggered:
   * only sent when either changes. A missing reason means "buffering".
   */
  setReady: (ready: boolean, reason?: WaitReason) => void;
}

export interface Reaction {
  name: string;
  emoji: string;
  at: number;
  /**
   * Sender's socket id. The sender renders its own reaction optimistically and
   * needs to drop the echo — names can't do that, since two friends called
   * "Sam" would silently swallow each other's reactions.
   */
  from: string;
}

/** Server -> Client events. */
export interface ServerToClientEvents {
  playbackEvent: (event: PlaybackEvent & { from: string; seq: number }) => void;
  syncState: (state: SyncState) => void;
  chatMessage: (msg: ChatMessage) => void;
  members: (members: Member[]) => void;
  hostChanged: (hostId: string) => void;
  reaction: (r: Reaction) => void;
  /** Sent only to the current host, asking it to emit a fresh syncState. */
  syncRequested: () => void;
  /** The room is holding at a position until everyone has buffered. */
  hold: (state: HoldState) => void;
  /** The hold is over — resume (or stay paused, per `play`). */
  holdRelease: (release: HoldRelease) => void;
}
