/**
 * A PlayerAdapter abstracts one streaming site's video player behind a common,
 * seconds-based interface. Adapters run in the page's MAIN world (so Netflix's
 * `netflix.*` globals are reachable and the DOM `<video>` is accessible).
 *
 * To add a new site: implement this interface and register it in ./index.ts.
 */
export interface PlayerAdapter {
  /** Human name, used for logging/status. */
  readonly name: string;

  /** True when a controllable content player is currently available. */
  available(): boolean;

  /** Current playback position in seconds. */
  getTime(): number;

  /** Whether playback is currently paused. */
  isPaused(): boolean;

  /** Seek to an absolute position in seconds. */
  seek(seconds: number): void;

  play(): void;
  pause(): void;

  /**
   * Stable id for the title currently playing, unique within this site
   * (episode-level where the site allows it). Informational only — it is
   * reported to the room but never used to gate sync. Null when unknown.
   */
  contentId(): string | null;

  /** Human-readable title for the overlay. Display only; null if unknown. */
  title(): string | null;

  /**
   * True while the player cannot keep playing (buffering, or re-filling after a
   * seek). Optional: an adapter that can't tell is treated as always ready, so
   * a new site degrades to the old behavior rather than stalling the room.
   */
  isBuffering?(): boolean;

  /**
   * Set playback speed, used to close small drifts without a seek. Optional:
   * without it a follower falls back to seek-only correction.
   */
  setRate?(rate: number): void;

  /**
   * True once after getTime() jumped for a reason that isn't playback, so the
   * jump is not reported as the viewer seeking. Prime uses it when it
   * re-bases after an ad break. Optional; without it every jump is a seek.
   */
  consumeTimelineJump?(): boolean;

  /**
   * True while the player is showing an ad instead of the title. The room is
   * held until it ends, and nothing this player does meanwhile is reported or
   * corrected. Optional: sites without inserted ads never report one.
   */
  isInAd?(): boolean;

  // --- Optional robustness tuning (defaults keep Netflix's original behavior) ---

  /**
   * Minimum gap between applied seeks, in ms. Rapid/large seeks destabilize
   * fragile HTML5 players (Prime throws "Video Unavailable"). Seeks that arrive
   * inside the window are coalesced and applied once at the end. Default 0.
   */
  readonly minSeekIntervalMs?: number;

  /**
   * On a remote play/pause, only re-seek to align position if we're off by more
   * than this many seconds. Avoids a buffer-inducing seek on every pause for
   * fragile players. Default 0 = always seek (Netflix's robust behavior).
   */
  readonly playPauseDriftSec?: number;
}
