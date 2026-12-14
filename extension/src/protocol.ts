/**
 * Client-side mirror of the server wire protocol
 * (server/src/protocol.ts). Keep the two in sync.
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

export interface PlaybackEvent {
  action: PlaybackAction;
  position: number;
  at: number;
  /** What the sender is watching. */
  content?: ContentInfo | null;
}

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

export interface JoinRoomResult {
  ok: boolean;
  error?: string;
  youAreHost: boolean;
  members: Member[];
  /** Recent chat so a late joiner doesn't land in an empty panel. */
  history?: ChatMessage[];
  state?: SyncState | null;
  /** The room's latest playback-event seq (see SyncState.seq). */
  seq?: number;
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

export interface ClientToServerEvents {
  joinRoom: (
    payload: { roomCode: string; name: string; secret?: string },
    ack: (result: JoinRoomResult) => void
  ) => void;
  leaveRoom: () => void;
  /** Acked with the seq the server gave the event. */
  playbackEvent: (event: PlaybackEvent, ack?: (seq: number) => void) => void;
  syncState: (state: SyncState) => void;
  chatMessage: (text: string) => void;
  reaction: (emoji: string) => void;
  ping: (ack: (serverTime: number) => void) => void;
  requestSync: () => void;
  /** Report what this member is watching; re-sent whenever it changes. */
  setContent: (info: ContentInfo) => void;
  /**
   * Report whether our player can keep playing, and if not, why. Edge-triggered:
   * only sent when either changes. A missing reason means "buffering".
   */
  setReady: (ready: boolean, reason?: WaitReason) => void;
}

export interface ServerToClientEvents {
  playbackEvent: (event: PlaybackEvent & { from: string; seq: number }) => void;
  syncState: (state: SyncState) => void;
  chatMessage: (msg: ChatMessage) => void;
  members: (members: Member[]) => void;
  hostChanged: (hostId: string) => void;
  reaction: (r: Reaction) => void;
  syncRequested: () => void;
  /** The room is holding at a position until everyone has buffered. */
  hold: (state: HoldState) => void;
  /** The hold is over — resume (or stay paused, per `play`). */
  holdRelease: (release: HoldRelease) => void;
}

/**
 * The popup's saved preferences (chrome.storage.local). The room fields are
 * the form's last values; joining snapshots them into the party binding (see
 * party.ts), which is what a tab actually connects with. Older installs may
 * still carry a `connected` flag here; it is ignored.
 */
export interface StoredConfig {
  serverUrl: string;
  roomCode: string;
  name: string;
  secret: string;
  /**
   * Master switch. When false the extension goes fully dormant: no socket, no
   * events in or out, no overlay. The room config is kept, so switching back on
   * rejoins where you left off. Defaults to on.
   */
  enabled?: boolean;
  /** Show the on-screen chat/dashboard overlay. Sync still runs when hidden. */
  showPanel?: boolean;
}
