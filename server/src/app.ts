import http from "http";
import { AddressInfo } from "net";
import { randomUUID } from "crypto";
import express from "express";
import { Server } from "socket.io";
import { Room, RoomMember, RoomRegistry } from "./rooms";
import {
  RateLimit,
  RateLimiter,
  originAllowed,
  secretMatches,
} from "./limits";
import {
  ClientToServerEvents,
  ServerToClientEvents,
  ChatMessage,
  ContentInfo,
  HoldState,
} from "./protocol";

export interface AppOptions {
  /** Shared secret gate. Empty/undefined means no gate. */
  joinSecret?: string;
  /** Suppress per-connection console logging (used in tests). */
  quiet?: boolean;
  /**
   * How long the room will wait for a buffering member before giving up and
   * playing without them. Configurable so tests don't have to sleep.
   */
  holdTimeoutMs?: number;
  /**
   * The same, while someone is watching an ad. Ad breaks run for minutes where
   * buffering takes seconds, so this is far longer; it still exists so a
   * member stuck "in an ad" (say, a misread player) can't freeze the room.
   */
  adHoldTimeoutMs?: number;
  /**
   * Browser origins allowed to open a socket. Unset means the streaming sites
   * the extension runs on; "*" accepts anything (the pre-hardening behavior).
   */
  allowedOrigins?: string[] | "*";
  /** Refuse joins past this many members in one room. */
  maxRoomSize?: number;
  /** Per-socket flood limits. Overridable so tests don't have to send 100 messages. */
  rateLimits?: Partial<Record<"chat" | "reaction" | "playback", RateLimit>>;
}

export interface RunningApp {
  httpServer: http.Server;
  io: Server<ClientToServerEvents, ServerToClientEvents>;
  /** Start listening. Resolves with the bound port (0 picks a free port). */
  listen(port: number): Promise<number>;
  /** Stop the server and drop all sockets. */
  close(): Promise<void>;
}

/** Format a position in seconds as M:SS or H:MM:SS. */
export function fmtTime(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return (h ? `${h}:` : "") + `${mm}:${String(sec).padStart(2, "0")}`;
}

/** "Sam", "Sam and Alex", "Sam, Alex and Jo". */
export function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The chat line for a hold: "Sam to buffer", "Kapil's ad to finish", or both.
 * `ads` is the subset of `waiting` that is watching an ad.
 */
export function describeWait(waiting: string[], ads: string[] = []): string {
  const adSet = new Set(ads);
  const buffering = waiting.filter((n) => !adSet.has(n));
  const inAd = waiting.filter((n) => adSet.has(n));
  const parts: string[] = [];
  if (buffering.length) parts.push(`${listNames(buffering)} to buffer`);
  if (inAd.length) {
    parts.push(inAd.length === 1 ? `${inAd[0]}'s ad to finish` : `${listNames(inAd)}'s ads to finish`);
  }
  return parts.join(" and ");
}

/** Clamp a client-supplied ContentInfo to safe, bounded strings. */
export function sanitizeContent(info: unknown): ContentInfo {
  const raw = (info ?? {}) as Partial<Record<keyof ContentInfo, unknown>>;
  const str = (v: unknown, max: number) =>
    v == null || v === "" ? null : String(v).slice(0, max);
  return {
    site: str(raw.site, 32) ?? "",
    id: str(raw.id, 128),
    title: str(raw.title, 200),
  };
}

/**
 * Build the Watch Party sync server. Pure factory — does not listen until you
 * call `.listen()`, which keeps it testable on an ephemeral port.
 */
export function createApp(opts: AppOptions = {}): RunningApp {
  const JOIN_SECRET = opts.joinSecret || "";
  const HOLD_TIMEOUT_MS = opts.holdTimeoutMs ?? 20_000;
  const AD_HOLD_TIMEOUT_MS = opts.adHoldTimeoutMs ?? 180_000;
  const MAX_ROOM_SIZE = opts.maxRoomSize ?? 20;
  // Generous enough that no real movie night notices, tight enough that a
  // script can't drown the room.
  const LIMITS: Record<"chat" | "reaction" | "playback", RateLimit> = {
    chat: { limit: 10, windowMs: 10_000 },
    reaction: { limit: 20, windowMs: 10_000 },
    playback: { limit: 30, windowMs: 10_000 },
    ...opts.rateLimits,
  };
  const log = opts.quiet ? () => {} : (...a: unknown[]) => console.log(...a);

  const app = express();
  app.get("/health", (_req, res) => res.json({ ok: true, uptime: process.uptime() }));
  app.get("/", (_req, res) => res.type("text").send("watchparty sync server"));

  const httpServer = http.createServer(app);
  const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
    cors: {
      origin: (origin, cb) => cb(null, originAllowed(origin, opts.allowedOrigins)),
    },
  });

  const registry = new RoomRegistry();

  const systemMessage = (text: string): ChatMessage => ({
    id: randomUUID(),
    name: "",
    text,
    at: Date.now(),
    system: true,
  });

  /**
   * Send a chat line to the room and put it in the scrollback.
   *
   * Every chatMessage emission goes through here — the registry decides what
   * is worth keeping (see RoomRegistry.record), so a new kind of notice can't
   * accidentally bypass the rule or silently fill the buffer.
   */
  const emitChat = (roomCode: string, msg: ChatMessage) => {
    const room = registry.get(roomCode);
    if (room) registry.record(room, msg);
    io.to(roomCode).emit("chatMessage", msg);
  };

  // --- Buffering holds -------------------------------------------------------

  /** Members the room is waiting on. */
  const blockers = (room: Room): RoomMember[] =>
    [...room.members.values()].filter((m) => m.ready === false);

  /** Where the room is right now, projecting from the last known state. */
  const currentPosition = (room: Room): number => {
    const st = room.lastState;
    if (!st) return 0;
    return st.playing ? st.position + (Date.now() - st.at) / 1000 : st.position;
  };

  const clearHoldTimer = (room: Room) => {
    if (room.hold?.timer) clearTimeout(room.hold.timer);
    if (room.hold) room.hold.timer = null;
  };

  /** The hold banner as clients see it. */
  const holdState = (room: Room, position: number): HoldState => {
    const waiting = blockers(room);
    return {
      waiting: waiting.map((m) => m.name),
      ads: waiting.filter((m) => m.waitingFor === "ad").map((m) => m.name),
      position,
    };
  };

  /** Give-up timer for the current blockers: long if anyone is in an ad. */
  const armHoldTimer = (room: Room) => {
    if (!room.hold) return;
    clearHoldTimer(room);
    const ad = blockers(room).some((m) => m.waitingFor === "ad");
    room.hold.ad = ad;
    room.hold.timer = setTimeout(
      () => releaseHold(room, true),
      ad ? AD_HOLD_TIMEOUT_MS : HOLD_TIMEOUT_MS
    );
  };

  /**
   * Park the room at `position` until everyone has buffered. Returns true if a
   * hold is in effect, which callers use to decide whether to relay a play.
   */
  const beginHold = (room: Room, position: number): boolean => {
    const waiting = blockers(room);
    if (!waiting.length) return false;

    const isNew = !room.hold;
    clearHoldTimer(room);
    room.hold = { position, play: true, timer: null, ad: false };
    armHoldTimer(room);
    // The room is parked, so nothing is playing — a late joiner arriving now
    // should land paused at this position rather than chasing a moving target.
    if (room.lastState) {
      room.lastState = { ...room.lastState, position, playing: false, at: Date.now() };
    }

    const st = holdState(room, position);
    io.to(room.code).emit("hold", st);
    if (isNew) {
      emitChat(room.code, systemMessage(`⏳ Waiting for ${describeWait(st.waiting, st.ads)}…`));
    }
    return true;
  };

  /**
   * End a hold. `timedOut` means we gave up rather than everyone being ready;
   * `play` false means the hold was cancelled (someone hit pause), so the room
   * should stay where it is instead of resuming.
   */
  function releaseHold(room: Room, timedOut: boolean, play = true) {
    if (!room.hold) return;
    clearHoldTimer(room);
    const { position, ad } = room.hold;
    room.hold = null;

    io.to(room.code).emit("holdRelease", { position, play, timedOut });
    if (room.lastState) {
      room.lastState = { ...room.lastState, position, playing: play, at: Date.now() };
    }
    if (!play) return; // a plain pause already speaks for itself in the chat
    emitChat(
      room.code,
      systemMessage(
        timedOut
          ? "Gave up waiting — resuming without everyone."
          : ad
          ? "Ad's over — resuming."
          : "Everyone's buffered — resuming."
      )
    );
  }

  /** Re-evaluate a live hold after the set of blockers may have changed. */
  const refreshHold = (room: Room) => {
    if (!room.hold) return;
    const waiting = blockers(room);
    if (!waiting.length) {
      releaseHold(room, false);
      return;
    }
    // Someone started an ad mid-hold: they need far longer than buffering.
    // (Only ever lengthened, so a flapping member can't keep resetting it.)
    if (!room.hold.ad && waiting.some((m) => m.waitingFor === "ad")) armHoldTimer(room);
    // Still waiting, but on a different set of people — refresh the banner.
    io.to(room.code).emit("hold", holdState(room, room.hold.position));
  };

  interface SocketData {
    roomCode?: string;
    name?: string;
  }

  io.on("connection", (socket) => {
    const data: SocketData = {};
    // Limiters live with the socket, so they vanish when it disconnects.
    const limiter = {
      chat: new RateLimiter(LIMITS.chat),
      reaction: new RateLimiter(LIMITS.reaction),
      playback: new RateLimiter(LIMITS.playback),
    };

    /**
     * Charge an action against its limit. On the first rejection in a window
     * the sender is told privately — silence would just look like a bug, and
     * telling them every time would be its own flood.
     */
    const withinLimit = (kind: keyof typeof limiter): boolean => {
      const rl = limiter[kind];
      if (rl.allow()) return true;
      if (rl.justExceeded()) {
        socket.emit("chatMessage", systemMessage("You're doing that too fast — slow down a moment."));
      }
      return false;
    };

    const emitSystem = (roomCode: string, text: string) => {
      emitChat(roomCode, systemMessage(text));
    };

    socket.on("joinRoom", (payload, ack) => {
      if (JOIN_SECRET && !secretMatches(JOIN_SECRET, payload.secret)) {
        ack({ ok: false, error: "bad secret", youAreHost: false, members: [] });
        return;
      }
      const roomCode = String(payload.roomCode || "").trim().toLowerCase();
      const name = String(payload.name || "guest").slice(0, 40);
      if (!roomCode) {
        ack({ ok: false, error: "missing room code", youAreHost: false, members: [] });
        return;
      }

      const existing = registry.get(roomCode);
      if (existing && existing.members.size >= MAX_ROOM_SIZE) {
        ack({ ok: false, error: "room is full", youAreHost: false, members: [] });
        return;
      }

      const { room, isHost } = registry.join(roomCode, socket.id, name);
      data.roomCode = roomCode;
      data.name = name;
      socket.join(roomCode);

      const members = registry.memberList(room);
      ack({
        ok: true,
        youAreHost: isHost,
        members,
        state: room.lastState,
        seq: room.seq,
        history: [...room.messages],
      });
      io.to(roomCode).emit("members", members);
      // A joiner arriving mid-hold needs the banner too.
      if (room.hold) {
        socket.emit("hold", holdState(room, room.hold.position));
      }
      emitSystem(roomCode, `${name} joined`);
      log(`[join] ${name} (${socket.id}) -> ${roomCode} host=${isHost}`);
    });

    socket.on("setContent", (info) => {
      if (!data.roomCode) return;
      const room = registry.get(data.roomCode);
      const me = room?.members.get(socket.id);
      if (!room || !me) return;
      const next = sanitizeContent(info);
      const prev = me.content;
      if (prev && prev.site === next.site && prev.id === next.id && prev.title === next.title) {
        return; // unchanged — the client re-sends on every sample
      }
      me.content = next;
      io.to(room.code).emit("members", registry.memberList(room));
    });

    socket.on("setReady", (ready, reason) => {
      if (!data.roomCode) return;
      const room = registry.get(data.roomCode);
      const me = room?.members.get(socket.id);
      if (!room || !me) return;
      const next = ready !== false;
      const why = next ? undefined : reason === "ad" ? "ad" : "buffering";
      if (me.ready === next && me.waitingFor === why) return; // edge-triggered; ignore repeats
      me.ready = next;
      if (why) me.waitingFor = why;
      else delete me.waitingFor;
      io.to(room.code).emit("members", registry.memberList(room));

      // Already parked: just update who we're waiting on (and how long for).
      if (room.hold) {
        refreshHold(room);
        return;
      }
      // Stalled, or an ad started, mid-playback: park the room so nobody runs ahead.
      if (!next && room.lastState?.playing) beginHold(room, currentPosition(room));
    });

    socket.on("playbackEvent", (event, ack) => {
      if (!data.roomCode) return;
      // A seek storm is the most disruptive thing a member can do, so it is
      // limited alongside chat rather than trusted.
      const room = registry.get(data.roomCode);
      // Refused events still ack (with the unchanged seq) so the sender stops
      // waiting; the room never moved, so the host's next beat rightly wins.
      if (!withinLimit("playback")) {
        if (typeof ack === "function") ack(room?.seq ?? 0);
        return;
      }
      const seq = room ? ++room.seq : 0;
      if (typeof ack === "function") ack(seq);
      if (room) {
        // A play can't go out while anyone is still buffering — that is the
        // whole point of the gate. Hold instead, and play on release.
        if (event.action === "play" && beginHold(room, event.position)) return;
        // Pausing cancels a pending hold: the room no longer wants to play, so
        // there is nothing left to wait for.
        if (event.action === "pause" && room.hold) releaseHold(room, false, false);
        // A seek during a hold moves the parking spot; the seek still relays so
        // everyone scrubs together while they wait.
        if (event.action === "seek" && room.hold) room.hold.position = event.position;

        room.lastState = {
          position: event.position,
          playing: event.action !== "pause" && !room.hold,
          at: event.at,
          content: event.content ?? null,
        };
      }
      socket.to(data.roomCode).emit("playbackEvent", { ...event, from: socket.id, seq });

      const who = data.name || "someone";
      const verb =
        event.action === "pause"
          ? "paused"
          : event.action === "play"
          ? `resumed at ${fmtTime(event.position)}`
          : `jumped to ${fmtTime(event.position)}`;
      emitSystem(data.roomCode, `${who} ${verb}`);
    });

    socket.on("syncState", (state) => {
      if (!data.roomCode) return;
      const room = registry.get(data.roomCode);
      if (room) {
        // Only the host is trusted as the drift authority.
        if (room.hostId !== socket.id) return;
        // Sampled before the host's player caught up with the latest seek /
        // play / pause: relaying it would drag everyone back to where the room
        // just left. Dropping it costs nothing — the next beat is a second away.
        if (typeof state.seq === "number" && state.seq < room.seq) return;
        // The room is parked; the hold, not the host's player, says where it
        // is. A host watching an ad still reports "playing", and relaying that
        // would start everyone else's title under the ad.
        if (room.hold) return;
        room.lastState = state;
      }
      socket.to(data.roomCode).emit("syncState", state);
    });

    socket.on("chatMessage", (text) => {
      if (!data.roomCode) return;
      if (!withinLimit("chat")) return;
      const msg: ChatMessage = {
        id: randomUUID(),
        name: data.name || "guest",
        text: String(text).slice(0, 500),
        at: Date.now(),
      };
      emitChat(data.roomCode, msg);
    });

    socket.on("reaction", (emoji) => {
      if (!data.roomCode) return;
      if (!withinLimit("reaction")) return;
      const clean = String(emoji).slice(0, 8);
      io.to(data.roomCode).emit("reaction", {
        name: data.name || "guest",
        emoji: clean,
        at: Date.now(),
        from: socket.id,
      });
    });

    socket.on("ping", (ack) => ack(Date.now()));

    socket.on("requestSync", () => {
      if (!data.roomCode) return;
      const room = registry.get(data.roomCode);
      if (!room || !room.hostId) return;
      io.to(room.hostId).emit("syncRequested");
      if (room.lastState) socket.emit("syncState", room.lastState);
    });

    const cleanup = () => {
      if (!data.roomCode) return;
      const roomCode = data.roomCode;
      const who = data.name || "someone";
      const { room, hostChanged } = registry.leave(roomCode, socket.id);
      if (room) {
        io.to(room.code).emit("members", registry.memberList(room));
        emitSystem(room.code, `${who} left`);
        if (hostChanged && room.hostId) {
          io.to(room.code).emit("hostChanged", room.hostId);
        }
        // The person we were waiting for may have just walked out.
        refreshHold(room);
      }
      log(`[leave] ${data.name} (${socket.id}) <- ${roomCode}`);
      data.roomCode = undefined;
    };

    socket.on("leaveRoom", () => {
      socket.leave(data.roomCode || "");
      cleanup();
    });
    socket.on("disconnect", cleanup);
  });

  return {
    httpServer,
    io,
    listen(port: number) {
      return new Promise<number>((resolve) => {
        httpServer.listen(port, () => {
          resolve((httpServer.address() as AddressInfo).port);
        });
      });
    },
    close() {
      return new Promise<void>((resolve) => {
        io.close(() => resolve());
      });
    },
  };
}
