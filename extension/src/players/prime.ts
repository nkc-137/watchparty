/**
 * Amazon Prime Video adapter. Prime plays through a standard HTML5 <video>
 * element. Its raw seek is fragile (rapid/large seeks crash the DRM pipeline
 * with "Video Unavailable"), so we throttle seeks and don't seek on a plain
 * pause unless meaningfully out of position.
 *
 * Positions are reported and applied in *content* time, not the <video>'s
 * stream time. Prime splices ads into the stream, so `currentTime` is
 * ahead of the scene by the length of every ad break so far, and the amount
 * differs between viewers. See ./primeClock.
 *
 * Content time comes from Prime's own time display when it can be read. When
 * it can't, the adapter times the ad breaks it sees (Prime's ad countdown) and
 * leaves those out instead; see adLedger.
 *
 * While an ad plays the adapter reports isInAd(), and the room waits for it
 * (see content.ts): otherwise a viewer without the ad watches on alone.
 */
import { htmlVideoAdapter } from "./htmlVideo";
import { idFromUrl } from "./identity";
import { contentVideo } from "./media";
import {
  AdBreak,
  adLedger,
  elapsedFromPair,
  isBareTime,
  looksLikePrimeTime,
  parsePrimeElapsed,
  primeClock,
} from "./primeClock";
import { PlayerAdapter } from "./types";

/** ASIN/GTI from the detail URL. */
export const PRIME_ID_PATTERNS = [
  /[?&]gti=([A-Za-z0-9.]+)/,
  /\/detail\/([A-Za-z0-9]{8,})/,
  /\/gp\/video\/detail\/([A-Za-z0-9]{8,})/,
];

/** Prime's "elapsed / total" time display in the player chrome. */
const TIME_INDICATOR = ".atvwebplayersdk-timeindicator-text";

/**
 * Prime's ad chrome: the "Ad · 0:25" countdown shown over an ad break. Several
 * spellings, because Prime renames these between player versions; the
 * substring match catches the variants of the countdown we haven't seen.
 */
const AD_INDICATORS = [
  ".atvwebplayersdk-ad-timer-text",
  ".atvwebplayersdk-ad-timer-remaining-time",
  ".atvwebplayersdk-adtimeindicator-text",
  '[class*="atvwebplayersdk-ad-timer"]',
].join(",");

/** Whether Prime's ad countdown is on screen. Hidden leftovers don't count. */
function adUiShowing(): boolean {
  for (const el of Array.from(document.querySelectorAll(AD_INDICATORS))) {
    if (el.textContent?.trim() && el.getClientRects().length > 0) return true;
  }
  return false;
}

/** Elapsed content seconds from one candidate element, or null. */
function readIndicator(el: Element, v: HTMLVideoElement): number | null {
  const t = parsePrimeElapsed(el.textContent);
  // Content time can never exceed the stream it lives in.
  return t !== null && (!isFinite(v.duration) || t <= v.duration + 1) ? t : null;
}

/** Where Prime's player chrome lives; the whole page if none of these match. */
const PLAYER_ROOT = ".dv-player-fullscreen, #dv-web-player, .webPlayerSDKContainer, .webPlayerContainer";

/** The time display found by its text, kept while it stays on the page. */
let foundIndicator: Element | null = null;
/** Or, in Prime's newer player, its two halves: elapsed and remaining. */
let foundPair: [Element, Element] | null = null;

/** Elapsed seconds from a found pair, or null if it no longer reads right. */
function readPair(pair: [Element, Element], v: HTMLVideoElement): number | null {
  if (!pair[0].isConnected || !pair[1].isConnected) return null;
  return elapsedFromPair(pair[0].textContent, pair[1].textContent, v.duration);
}

/**
 * Find Prime's split time display: two elements holding nothing but a time,
 * elapsed first ("0:20:56", then "1:19:12" remaining). Its class names are
 * scrambled per build, so it is found by shape instead: a pair styled alike
 * (same class) is preferred, and any pair must add up for this stream (see
 * elapsedFromPair). Our own overlay is skipped.
 */
function scanForPair(v: HTMLVideoElement): [Element, Element] | null {
  for (const root of searchRoots()) {
    const times: Element[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement;
      if (!el || el.closest("#wp-root") || !isBareTime(el.textContent)) continue;
      if (times[times.length - 1] !== el) times.push(el);
    }
    const fits = (a: Element, b: Element) =>
      elapsedFromPair(a.textContent, b.textContent, v.duration) !== null;
    for (let i = 0; i + 1 < times.length; i++) {
      const [a, b] = [times[i], times[i + 1]];
      if (a.className && a.className === b.className && fits(a, b)) return [a, b];
    }
    for (let i = 0; i + 1 < times.length; i++) {
      if (fits(times[i], times[i + 1])) return [times[i], times[i + 1]];
    }
  }
  return null;
}
let lastScanAt = 0;
/** Don't walk the player's DOM more than this often while nothing is found. */
const SCAN_INTERVAL_MS = 2000;

/**
 * Find the time display by what it says rather than its class, for when
 * Prime renames it. The text may be one node ("12:34 / 1:45:23") or split
 * across spans ("12:34", "/", "1:45:23"), so a bare time's parent and
 * grandparent are checked too.
 */
function scanForIndicator(): Element | null {
  for (const root of searchRoots()) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!/\d:\d\d/.test(n.textContent ?? "")) continue;
      for (let el = n.parentElement, up = 0; el && up < 3; el = el.parentElement, up++) {
        if (looksLikePrimeTime(el.textContent)) return el;
      }
    }
  }
  return null;
}

/**
 * Where to look for the time display: the player first, then the whole page,
 * then inside any open shadow roots (which a plain search can't see into).
 */
function searchRoots(): Node[] {
  const roots: Node[] = [];
  const player = document.querySelector(PLAYER_ROOT);
  if (player) roots.push(player);
  if (document.body) roots.push(document.body);
  for (const el of Array.from(document.querySelectorAll("*"))) {
    if (el.shadowRoot) roots.push(el.shadowRoot);
  }
  return roots;
}

/** Prime's seek bar may say the time only to screen readers: "12:34 of 1:45:23". */
function sliderTime(v: HTMLVideoElement): number | null {
  for (const el of Array.from(document.querySelectorAll('[role="slider"][aria-valuetext]'))) {
    const text = (el.getAttribute("aria-valuetext") ?? "").replace(/\s+of\s+/i, " / ");
    if (!looksLikePrimeTime(text)) continue;
    const t = parsePrimeElapsed(text);
    if (t !== null && (!isFinite(v.duration) || t <= v.duration + 1)) return t;
  }
  return null;
}

/** Content seconds shown in Prime's own player UI, or null if not readable. */
function displayedTime(v: HTMLVideoElement): number | null {
  for (const el of Array.from(document.querySelectorAll(TIME_INDICATOR))) {
    const t = readIndicator(el, v);
    if (t !== null) return t;
  }
  if (foundIndicator?.isConnected) {
    const t = readIndicator(foundIndicator, v);
    if (t !== null) return t;
  }
  if (foundPair) {
    const t = readPair(foundPair, v);
    if (t !== null) return t;
    foundPair = null;
  }
  const slid = sliderTime(v);
  if (slid !== null) return slid;
  foundIndicator = null;
  if (Date.now() - lastScanAt < SCAN_INTERVAL_MS) return null;
  lastScanAt = Date.now();
  foundIndicator = scanForIndicator();
  if (foundIndicator) {
    console.info(`${LOG} found Prime's time display by its text: ${describe(foundIndicator)}`);
    return readIndicator(foundIndicator, v);
  }
  foundPair = scanForPair(v);
  if (foundPair) {
    console.info(
      `${LOG} found Prime's time display as elapsed/remaining: ` +
        `${describe(foundPair[0])} + ${describe(foundPair[1])}`
    );
    return readPair(foundPair, v);
  }
  return null;
}

/** `div.class-a.class-b "12:34 / 1:45:23"`, for the console. */
function describe(el: Element): string {
  const cls = typeof el.className === "string" && el.className.trim()
    ? "." + el.className.trim().split(/\s+/).join(".")
    : "";
  return `${el.tagName.toLowerCase()}${cls} "${(el.textContent ?? "").trim().slice(0, 40)}"`;
}

/**
 * Every element in the player showing something time-like, for the console
 * when no time display could be found: it shows what Prime changed.
 */
function timeLikeElements(): string[] {
  const out: string[] = [];
  for (const root of searchRoots()) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n && out.length < 10; n = walker.nextNode()) {
      if (/\d:\d\d/.test(n.textContent ?? "") && n.parentElement) out.push(describe(n.parentElement));
    }
  }
  return out;
}

const base = htmlVideoAdapter({
  name: "prime",
  minSeekIntervalMs: 1500,
  playPauseDriftSec: 2.5,
  // Prime identifies a title by an ASIN/GTI in the detail URL. Note this is
  // series-level for episodic content, so it catches "wrong show" but not
  // always "wrong episode".
  contentId: () => idFromUrl(PRIME_ID_PATTERNS),
});

const clock = primeClock();
let clockVideo: HTMLVideoElement | null = null;
let ledger = adLedger();
let ledgerKey = "";
let savedTotal = 0;

/**
 * Per-title storage key for the ledger, so reloading the tab mid-film doesn't
 * forget the ads already sat through. Session storage: it lasts as long as
 * the tab, which is as long as those ads are in this stream.
 */
function ledgerKeyFor(v: HTMLVideoElement): string {
  return `wp-prime-ads:${idFromUrl(PRIME_ID_PATTERNS) ?? location.pathname}:${Math.round(v.duration)}`;
}

function loadLedger(key: string): AdBreak[] {
  try {
    const raw = JSON.parse(sessionStorage.getItem(key) ?? "[]");
    return Array.isArray(raw)
      ? raw.filter((b) => isFinite(b?.start) && isFinite(b?.length))
      : [];
  } catch {
    return [];
  }
}

function saveLedger() {
  const total = ledger.total();
  if (Math.abs(total - savedTotal) < 0.5) return;
  savedTotal = total;
  try {
    sessionStorage.setItem(ledgerKey, JSON.stringify(ledger.breaks()));
  } catch {
    // Storage blocked: we just forget the ads on a reload.
  }
}

/**
 * Whether to trust the time display's offset over the ledger: it has been
 * read for this video, so it accounts for every ad break, even ones this
 * viewer never saw.
 */
const displayKnown = () => clock.offset() !== null;

/** Content position for a stream position, by the best source we have. */
function toContent(stream: number): number {
  return displayKnown() ? clock.content(stream) : ledger.content(stream);
}

/** Stream position for a content position, by the best source we have. */
function toStream(content: number): number {
  return displayKnown() ? clock.stream(content) : ledger.stream(content);
}

/** The content video, with the ad-offset clock fed from its latest sample. */
function track(): HTMLVideoElement | null {
  const v = contentVideo();
  if (!v) return null;
  if (v !== clockVideo) {
    // A new element (next episode, player rebuilt) has its own timeline.
    clock.reset();
    clockVideo = v;
    ledgerKey = isFinite(v.duration) ? ledgerKeyFor(v) : "";
    ledger = adLedger(ledgerKey ? loadLedger(ledgerKey) : []);
    savedTotal = ledger.total();
  }
  if (!ledgerKey && isFinite(v.duration)) {
    // Duration wasn't known yet when the element appeared.
    ledgerKey = ledgerKeyFor(v);
    ledger = adLedger(loadLedger(ledgerKey));
    savedTotal = ledger.total();
  }
  const shown = displayedTime(v);
  adUi = adUiShowing();
  clock.observe(v.currentTime, shown, Date.now(), adUi);
  ledger.observe(v.currentTime, adUi);
  if (!adUi && ledgerKey) saveLedger();
  diagnose(v, shown);
  return v;
}

/** Whether Prime's ad UI was showing at the last sample. */
let adUi = false;

/**
 * An ad break is playing, or just ended and the clock hasn't re-based yet.
 * Either Prime says so on screen, or the clock saw the stream run under a
 * frozen time display (the fallback if Prime renames its ad chrome).
 */
function inAd(): boolean {
  if (!track()) return false;
  return adUi || clock.adActive();
}

// --- Diagnostics ---------------------------------------------------------------
// Console lines (prefixed "[watchparty]") so the ad-offset handling can be
// checked on a live page: open DevTools on the Prime tab and filter for it.
const LOG = "[watchparty]";
let loggedOffset: number | null = null;
let loggedAd = false;
let loggedLedger = 0;
let missingSince: number | null = null;
let warnedMissing = false;
if (typeof document !== "undefined") {
  console.info(`${LOG} Prime adapter loaded: syncing on content time (ads excluded)`);
}

function diagnose(v: HTMLVideoElement, shown: number | null) {
  const ad = adUi || clock.adActive();
  if (ad !== loggedAd) {
    loggedAd = ad;
    console.info(
      ad
        ? `${LOG} ad break (${adUi ? "Prime's ad UI" : "frozen time display"}): holding the room`
        : `${LOG} ad break over: releasing the room`
    );
  }
  if (!displayKnown()) {
    const total = ledger.total();
    if (!adUi && Math.abs(total - loggedLedger) > 0.5) {
      loggedLedger = total;
      console.info(
        `${LOG} ads timed on this tab: ${total.toFixed(1)}s ` +
          `(stream ${v.currentTime.toFixed(1)}s = content ${ledger.content(v.currentTime).toFixed(1)}s)`
      );
    }
  }
  if (shown === null) {
    missingSince ??= Date.now();
    // Prime may drop its controls (and the time with them) while they're
    // hidden; the offset measured while they showed still holds, so that's
    // only worth a warning if the display has never been read at all.
    if (!warnedMissing && !displayKnown() && Date.now() - missingSince > 10_000 && !v.paused) {
      warnedMissing = true;
      console.warn(
        `${LOG} can't read Prime's time display (${TIME_INDICATOR}, nor by its text); ` +
          `leaving out the ads timed on this tab instead ` +
          `(${ledger.total().toFixed(0)}s so far). Time-like text in the player:`,
        timeLikeElements()
      );
    }
    return;
  }
  missingSince = null;
  const off = clock.offset();
  if (off !== null && (loggedOffset === null || Math.abs(off - loggedOffset) > 0.5)) {
    loggedOffset = off;
    console.info(
      `${LOG} ad offset ${off.toFixed(1)}s ` +
        `(stream ${v.currentTime.toFixed(1)}s, display ${shown}s)`
    );
  }
}

export const primeAdapter: PlayerAdapter = {
  ...base,
  getTime: () => {
    const v = track();
    return v ? toContent(v.currentTime) : 0;
  },
  seek: (s) => {
    const v = track();
    if (v) v.currentTime = toStream(s);
  },
  consumeTimelineJump: () => clock.takeAdJump(),
  isInAd: inAd,
};
