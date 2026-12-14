/**
 * Prime Video's content clock, as opposed to its stream clock.
 *
 * Prime inserts ads server-side: ad breaks are spliced into the same media
 * stream as the title, so `<video>.currentTime` counts every ad break the
 * stream contains up to that point. Two viewers at the same scene therefore
 * report different positions: one with ads is ahead by the ads' total length,
 * one on the ad-free tier is not. Syncing on the raw `currentTime` keeps that
 * gap forever, and a seek just moves both viewers with the gap still there.
 *
 * Prime's own time display ("12:34 / 1:45:23") shows content time, with ads
 * left out. So the "stream minus content" offset is the ad time spliced in
 * before the current point. This file tracks that offset and converts between
 * the two clocks. The display only ticks once a second, so the offset is
 * refined as it ticks instead of being read off a single sample.
 *
 * This module is pure (no DOM) so it can be unit-tested; prime.ts feeds it.
 */

/**
 * Parse the elapsed half of Prime's time indicator, e.g. "1:02:03 / 1:45:00".
 * Returns seconds, or null when the text is missing or isn't an elapsed time
 * (a remaining-time display such as "-1:32:49" can't be used).
 */
export function parsePrimeElapsed(text: string | null | undefined): number | null {
  if (!text) return null;
  const [first, second] = text.split("/").map((p) => p.trim());
  const elapsed = parseClock(first);
  if (elapsed !== null) return elapsed;
  // Prime can be toggled to show time remaining: "-1:32:49 / 1:45:00". With
  // the total alongside, that still gives the elapsed time.
  if (first?.startsWith("-") && second) {
    const left = parseClock(first.slice(1));
    const total = parseClock(second);
    if (left !== null && total !== null && left <= total) return total - left;
  }
  return null;
}

/** "1:02:03" or "2:03" as seconds, or null. */
export function parseClock(text: string | undefined): number | null {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(text ?? "");
  if (!m) return null;
  return (Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3]);
}

/** Whether some text is nothing but a time, like "0:20:56" or "-1:19:12". */
export function isBareTime(text: string | null | undefined): boolean {
  const t = (text ?? "").trim();
  return parseClock(t.replace(/^-/, "")) !== null;
}

/**
 * Elapsed content seconds from Prime's split time display: two separate
 * elements, elapsed then remaining ("0:20:56", "1:19:12"), or elapsed then
 * total. Null unless the pair is consistent with a stream of
 * `streamDuration` seconds: content (elapsed + remaining, or the total) can't
 * be longer than the stream that holds it plus its ads. That check is what
 * keeps two unrelated times on the page from being taken for the display.
 */
export function elapsedFromPair(
  first: string | null | undefined,
  second: string | null | undefined,
  streamDuration: number
): number | null {
  const a = (first ?? "").trim();
  const b = (second ?? "").trim();
  if (a.startsWith("-")) {
    // Remaining first, then total.
    const left = parseClock(a.slice(1));
    const total = parseClock(b.replace(/^-/, ""));
    if (left === null || total === null || left > total) return null;
    if (isFinite(streamDuration) && total > streamDuration + 1) return null;
    return total - left;
  }
  const elapsed = parseClock(a);
  const other = parseClock(b.replace(/^-/, ""));
  if (elapsed === null || other === null) return null;
  if (!isFinite(streamDuration)) return elapsed;
  const limit = streamDuration + 1;
  if (elapsed > limit) return null;
  const asRemaining = elapsed + other <= limit;
  const asTotal = other >= elapsed && other <= limit;
  return asRemaining || asTotal ? elapsed : null;
}

/**
 * Whether some text looks like Prime's whole time display, "12:34 / 1:45:23"
 * (or "-1:32:49 / 1:45:23"). Used to find the display when Prime renames its
 * class. The total is required: a bare time could be anything on the page,
 * such as an episode's running time.
 */
export function looksLikePrimeTime(text: string | null | undefined): boolean {
  const t = (text ?? "").trim();
  return t.length < 40 && /^-?[\d:]+\s*\/\s*[\d:]+$/.test(t) && parsePrimeElapsed(t) !== null;
}

/**
 * How long a new offset must hold before we trust it (after a seek or ad break).
 * Mid-ad the offset grows 1s per second, so it leaves its one-second band
 * after about 1s. This must be comfortably longer than that.
 */
export const OFFSET_SETTLE_MS = 2000;

/**
 * How many times the offset must have moved while unsettled to count as an ad
 * break. During an ad the stream clock runs while the display is frozen, so the
 * offset grows steadily and the candidate is replaced about once a second. A
 * seek moves it once (twice if the display lags the jump).
 */
const AD_MIN_MOVES = 3;

/**
 * Tracks the stream-minus-content offset.
 *
 * The display shows floor(content time), so each sample's
 * `stream - displayed` is the true offset plus up to one second. The smallest
 * value seen is the best estimate. A value outside that one-second window means
 * the offset itself changed: a seek moved us past a different number of ad
 * breaks, or an ad is playing. That only becomes the new estimate once it has
 * held for OFFSET_SETTLE_MS. Until then the old estimate stays in use, so
 * through an ad the reported position keeps advancing as if the title were
 * playing. It doesn't freeze, which would make a host's followers seek back
 * every few seconds.
 */
export function primeClock(settleMs = OFFSET_SETTLE_MS) {
  let offset: number | null = null;
  let candidate: number | null = null;
  let candidateSince = 0;
  let moves = 0; // how often the candidate moved since we became unsettled
  let adJump = false;
  // Prime's own ad UI was on screen since the offset last settled. Lets an ad
  // be recognised even when the display doesn't freeze during it (e.g. it is
  // hidden instead, so we get no samples until the ad is over).
  let adSeen = false;

  const fits = (raw: number, base: number) => raw > base - 1 && raw < base + 1.05;

  return {
    /**
     * Feed one sample. `displayed` is null when Prime's time display can't be
     * read. `ad` is true while Prime's ad UI is showing.
     */
    observe(stream: number, displayed: number | null, now = Date.now(), ad = false) {
      if (ad) adSeen = true;
      if (displayed === null || !isFinite(stream)) return;
      const raw = stream - displayed;
      if (offset === null) {
        offset = raw;
        return;
      }
      if (fits(raw, offset)) {
        offset = Math.min(offset, raw);
        candidate = null;
        moves = 0;
        // Back on the old timeline with no ad on screen: whatever ad UI we saw
        // didn't move the stream, so it can't explain a later jump.
        if (!ad) adSeen = false;
        return;
      }
      if (candidate === null || !fits(raw, candidate)) {
        candidate = raw;
        candidateSince = now;
        moves++;
      } else {
        candidate = Math.min(candidate, raw);
      }
      if (now - candidateSince >= settleMs) {
        // A change that has held long enough: adopt it. If it built up while
        // the display stood still, that was an ad, not the viewer seeking.
        if (moves >= AD_MIN_MOVES || adSeen) adJump = true;
        offset = candidate;
        candidate = null;
        moves = 0;
        adSeen = ad;
      }
    },

    /** Content position for a stream position (the stream clock until the display is read). */
    content(stream: number): number {
      return offset === null ? stream : Math.max(0, stream - offset);
    },

    /** Stream position to seek to for a content position. */
    stream(content: number): number {
      return content + (offset ?? 0);
    },

    /**
     * True while an ad break is in progress by the clock's reckoning: the
     * stream has been running under a frozen display, or the ad UI was seen,
     * and the offset hasn't re-based yet. It stays true for the short settle
     * after the ad, because until the re-base content() is still ahead by the
     * ad's length, and a position read then would be wrong.
     */
    adActive(): boolean {
      return candidate !== null && (moves >= AD_MIN_MOVES || adSeen);
    },

    /** Current offset estimate in seconds (null until the display has been read). */
    offset: () => offset,

    /**
     * True once after the offset was re-based at the end of an ad break. The
     * content position then jumps back by the ad's length, and that jump is
     * not something the viewer did.
     */
    takeAdJump(): boolean {
      const j = adJump;
      adJump = false;
      return j;
    },

    reset() {
      offset = candidate = null;
      candidateSince = 0;
      moves = 0;
      adJump = false;
      adSeen = false;
    },
  };
}

/** One ad break, on the stream clock. */
export interface AdBreak {
  start: number;
  length: number;
}

/** Shortest stretch of ad UI counted as a break (filters a flash of chrome). */
const MIN_BREAK_SEC = 1;
/** A larger jump of the stream inside an ad is a seek, not ad playback. */
const MAX_AD_STEP_SEC = 5;

/**
 * Content time without Prime's time display: time the ad breaks this viewer
 * sits through, and leave them out.
 *
 * The fallback for when the display can't be read (Prime renamed it, or only
 * renders it while the controls are showing). Prime's ad countdown is still
 * readable, so each break's start and length on the stream clock are known,
 * and content time is the stream time minus every break before it. It can only
 * know the breaks it saw: a stream resumed half-way through holds earlier
 * breaks nobody here watched. The display, when readable, knows those too and
 * wins (see prime.ts).
 *
 * Pure, like primeClock; prime.ts feeds it and keeps it across reloads.
 */
export function adLedger(initial: AdBreak[] = []) {
  let breaks: AdBreak[] = [...initial].sort((a, b) => a.start - b.start);
  let open: { start: number; last: number } | null = null;

  /** Record the open break, merging it with one already known (a re-watch). */
  const close = () => {
    if (!open) return;
    const b = { start: open.start, length: open.last - open.start };
    open = null;
    if (b.length < MIN_BREAK_SEC) return;
    const same = breaks.find((x) => Math.abs(x.start - b.start) < 2);
    if (same) same.length = Math.max(same.length, b.length);
    else breaks = [...breaks, b].sort((x, y) => x.start - y.start);
  };

  /** Breaks including the one in progress. */
  const all = (): AdBreak[] =>
    open ? [...breaks, { start: open.start, length: open.last - open.start }] : breaks;

  return {
    /** Feed one sample: the stream position, and whether Prime's ad UI is up. */
    observe(stream: number, inAd: boolean) {
      if (!isFinite(stream)) return;
      if (!inAd) {
        close();
        return;
      }
      if (!open) {
        open = { start: stream, last: stream };
      } else if (stream >= open.last && stream - open.last < MAX_AD_STEP_SEC) {
        open.last = stream;
      } else {
        // Jumped while the ad UI stayed up: a different break now.
        close();
        open = { start: stream, last: stream };
      }
    },

    /** Content position for a stream position. Frozen while inside a break. */
    content(stream: number): number {
      let c = stream;
      for (const b of all()) {
        if (stream >= b.start + b.length) c -= b.length;
        else if (stream > b.start) c -= stream - b.start;
      }
      return Math.max(0, c);
    },

    /** Stream position for a content position: past every break before it. */
    stream(content: number): number {
      let s = content;
      for (const b of [...all()].sort((x, y) => x.start - y.start)) {
        if (b.start <= s) s += b.length;
      }
      return s;
    },

    /** Seconds of ads counted so far. */
    total: () => all().reduce((n, b) => n + b.length, 0),

    /** The finished breaks, to keep across a reload. */
    breaks: (): AdBreak[] => breaks.map((b) => ({ ...b })),

    reset() {
      breaks = [];
      open = null;
    },
  };
}
