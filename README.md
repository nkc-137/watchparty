<div align="center">

<img src="extension/icons/icon128.png" width="104" alt="Watch Party logo" />

# Watch Party

**Watch Netflix, Amazon Prime Video, YouTube, Tubi, Pluto TV & Einthusan in perfect sync with friends — with live chat, reactions, and a self-hosted server you fully control.**

<sub>Play · Pause · Seek stay synced for everyone · Live chat + emoji reactions · No video ever leaves your friends' own accounts</sub>

[![CI](https://github.com/nkc-137/watchparty/actions/workflows/ci.yml/badge.svg)](https://github.com/nkc-137/watchparty/actions/workflows/ci.yml)

</div>

---

## What is this?

Watch Party is a Teleparty-style tool for remote movie nights. Everyone streams
the same title from **their own** Netflix, Prime Video, YouTube, Tubi, Pluto TV, or Einthusan account, and a small
server keeps everyone's playback in step — when one person plays, pauses, or
seeks, everyone follows. A chat sidebar with emoji reactions sits over the video.

**No video is ever shared or re-streamed.** The server only relays *timing* and
*chat*, so quality stays perfect for each viewer, it dodges Widevine DRM
entirely, and each person watches on their own subscription.

It has two parts:

| Part | What it is |
| --- | --- |
| **`server/`** | A Node + TypeScript + Socket.IO sync server (rooms, event relay, chat). You run this. |
| **`extension/`** | A Manifest V3 Chrome extension (the player hook + chat overlay) your friends install. |

## Features

- 🎬 **Synced play / pause / seek** across everyone, with automatic drift correction
- 💬 **Live chat** with a member list and activity notices ("Alex paused", "Sam jumped to 25:00", joins & leaves)
- 😂 **Emoji reactions** that float over the video
- 📜 **Chat catch-up** — join at the 40-minute mark and the last 50 messages are waiting for you, with a marker showing where you came in
- ⏳ **Buffer gate** — nobody starts until everyone has buffered, and if one person stalls mid-film the room parks and resumes together
- 📺 **Ad gate (Prime)** — when one person gets an ad and the others don't, everyone else pauses until it's over ("Waiting for Kapil's ad to finish…"), so nobody watches ahead
- 🎯 **Wrong-title detection** — if someone opens a different episode, the room says so and ignores their play/pause/seek instead of dragging everyone to a meaningless timestamp
- 📶 **Latency badge** + one-click **⟳ resync** to snap back to the host
- 🗂️ **One party tab** — the party lives in the tab you joined from; watch something else in another tab and it stays out of the room (and the room stays out of it)
- 🔌 **Master on/off switch** — one toggle makes the extension fully dormant: no socket, no events, no overlay, with your room config kept for next time
- 🫥 **Collapsible, translucent overlay** — or hide it entirely and keep syncing
- 🔗 **One-click invites** — a token bundles the server URL, room, and secret
- 🔒 **Self-hosted & private** — no accounts, no tracking; rooms gated by a shared secret, with an origin allowlist, per-room size cap and flood limits on by default
- 🧩 **Netflix, Prime Video, YouTube, Tubi, Pluto TV & Einthusan**, with a pluggable adapter system for adding more sites

---

## Quick start (try it locally in 5 minutes)

You need [Node.js](https://nodejs.org) 18+ and Chrome.

### 1. Run the sync server

```bash
cd server
npm install
npm run build
JOIN_SECRET=movie-night PORT=4000 npm start
```

Sanity check (in another terminal, server running): `npm run test:client` → prints `PASS`.

### 2. Build & load the extension

```bash
cd extension
npm install
npm run build            # outputs extension/dist/
```

Then in Chrome: open `chrome://extensions` → turn on **Developer mode** →
**Load unpacked** → select the `extension/dist` folder. Pin the **W** icon.

### 3. Watch together

1. Open a title — a Netflix `netflix.com/watch/<id>` page, a Prime Video title that's playing, or a YouTube `youtube.com/watch` page.
2. Click the **W** icon and fill in:
   - **Server URL** — `http://localhost:4000` for a local test
   - **Room code** — any shared word, e.g. `movie-night`
   - **Name**, and the **Secret** (your `JOIN_SECRET`)
3. Click **Join** from the tab with the title open. The first person in a room is the **host**; their play/pause/seek drives everyone.

Only the tab you joined from is in the party. Other tabs, even ones on a
supported site, stay independent. To bring the party to another tab, open the
popup there and click **Join** again. Closing the party tab ends the party, and
so does closing the browser.

> ℹ️ Browsers require a secure origin (`https://`/`wss://`) in production.
> `http://localhost` is fine for testing; for real parties put the server behind
> a tunnel (next section).

---

## Going live: host it for real

For actual movie nights the server should run 24/7 on a spare machine and be
reachable over the internet. The recommended free setup:

- Run the server + tunnel as a **Docker stack** on a Linux PC (manage it in
  Portainer, monitor it in Uptime Kuma). A `systemd` path is also documented.
- Expose it with a free **Cloudflare Quick Tunnel** (no domain, no router setup).

👉 **Full step-by-step in [DEPLOY.md](DEPLOY.md)** — the Docker `docker-compose.yml`
stack, the tunnel, a `party-url` helper, and the systemd alternative.

The Quick Tunnel gives a public HTTPS URL like
`https://something-random.trycloudflare.com`. It's free but **changes on every
restart/reboot**, so grab the current one before each session:

```bash
party-url        # helper set up in DEPLOY.md
```

Want a URL that never changes? Add a domain to Cloudflare and use a **named
tunnel** (see DEPLOY.md). A private, no-domain option is **Tailscale**.

---

## Inviting friends

Each friend does a one-time install, then joins in seconds.

**You (the host):**
1. In the popup, set the **Server URL** (`party-url`), **Room code**, and **Secret**.
2. Click **Copy invite** — this bundles URL + room + secret into one token.
3. Send them the token, and tell them which **title** to open.

**Your friend:**
1. **Install the extension once** — from the Chrome Web Store link (see
   [publishing](#publishing-to-the-chrome-web-store)), or load the `dist` folder
   unpacked.
2. Open the **same title** on the same service.
3. In that tab, click the **W** icon → **Paste invite** → type a **Name** → **Join**.

> 🔁 Re-share a fresh invite whenever the tunnel URL changes (i.e. after a PC or
> tunnel restart).

---

## Publishing to the Chrome Web Store

So friends install with one click instead of loading an unpacked folder. The
repo is pre-packaged for this:

```bash
cd extension
npm run package          # builds + creates watchparty-extension.zip
```

Then follow **[extension/PUBLISHING.md](extension/PUBLISHING.md)** to submit it
(publish **Unlisted** for a friends-only link). A ready privacy policy is in
[extension/PRIVACY.md](extension/PRIVACY.md).

---

## Architecture

Every participant runs the extension in their own browser and streams from their
own account. The server is a lightweight relay — it never sees video, only
timing and chat.

```mermaid
flowchart LR
    subgraph H["🧑 Host — Chrome"]
        HN["Netflix / Prime tab<br/>(their own account)"]
        HX["Watch Party extension"]
    end
    subgraph F["🧑‍🤝‍🧑 Friends — Chrome"]
        FN["Netflix / Prime tab<br/>(their own account)"]
        FX["Watch Party extension"]
    end

    HX -- "WSS (play/pause/seek + chat)" --> CF
    FX -- "WSS" --> CF
    CF["☁️ Cloudflare Quick Tunnel<br/>public HTTPS"] --> S

    subgraph PC["🖥️ Old PC (systemd)"]
        S["Sync server<br/>Node + Socket.IO<br/>rooms · relay · chat"]
    end

    HN -. "streams video directly" .-> Netflix["🎬 Netflix / Prime CDN"]
    FN -. "streams video directly" .-> Netflix
```

**How one action propagates** (host pauses → everyone pauses):

```mermaid
sequenceDiagram
    participant HP as Host player
    participant HI as inject.ts<br/>(MAIN world)
    participant HC as content.ts<br/>(socket)
    participant S as Sync server
    participant FC as Friend content.ts
    participant FI as Friend inject.ts
    participant FP as Friend player

    HP->>HI: user hits pause
    HI->>HC: postMessage {pause, position}
    HC->>S: playbackEvent
    S-->>FC: relay playbackEvent
    S-->>S: broadcast "Host paused" to chat
    FC->>FI: postMessage {apply pause}
    FI->>FP: seek + pause (loop-guarded)
    Note over S: Host also broadcasts full<br/>state every 3s for drift correction
```

### Inside the extension

Chrome content scripts run in an **isolated world** and can't see a page's JS
globals (like Netflix's player API). So the extension is split across two worlds
that talk via `window.postMessage`:

```mermaid
flowchart TB
    subgraph page["Watch page"]
        direction TB
        subgraph main["MAIN world"]
            inject["inject.ts<br/>picks a site adapter,<br/>reads/controls the player"]
            adapters["players/*<br/>netflix · prime · youtube · tubi · pluto · einthusan"]
            inject --- adapters
        end
        subgraph iso["ISOLATED world"]
            content["content.ts<br/>owns the socket,<br/>renders overlay"]
            chat["chat.ts overlay"]
            content --- chat
        end
        inject <-->|postMessage bridge| content
    end
    popup["popup.ts<br/>join / invite / toggle"] -->|join / leave| bg["background.ts<br/>owns the party tab"]
    bg -->|"this tab's room<br/>(party tab only)"| content
    popup -->|prefs · chrome.storage| content
    content <-->|Socket.IO| server[("Sync server")]
```

- **`players/`** — one adapter per site behind a common interface
  (`players/types.ts`). Each adapter reports a `contentId()` and a `title()`
  (what is playing — informational only, never used to gate sync). An optional `isBuffering()`
  feeds the buffer gate; adapters that don't implement it simply never hold the
  room up. An optional `isInAd()` (Prime) holds the room through an ad break. `netflix.ts` uses Netflix's private player API,
  `prime.ts`, `tubi.ts`, `pluto.ts`, and `einthusan.ts` drive the standard HTML5 `<video>` (via a
  shared `htmlVideo.ts` helper), and `youtube.ts` uses YouTube's `#movie_player`
  API. Add a service by writing a new
  adapter and registering it in `players/index.ts` — nothing else changes.
- **Buffer gate:** the server owns it. A play while anyone is still buffering
  becomes a `hold` instead of a relayed play, and everyone resumes together on
  `holdRelease`. Holds always end — on a timeout if someone never recovers
  (`holdTimeoutMs`), on a pause (which cancels), or when a blocker leaves — so
  one bad connection can never freeze the party.
  An ad is a blocker too (`setReady(false, "ad")`), waited on for up to
  `adHoldTimeoutMs` (3 min) rather than the buffering timeout. While its own ad
  plays, a client neither reports nor obeys playback, and a host sends no
  heartbeats; the server also drops heartbeats for the length of any hold.
- **Robustness tuning:** Netflix's `seek()` buffers gracefully; Prime's raw
  HTML5 seek is fragile, so its adapter rate-limits/coalesces seeks and avoids
  re-seeking on a plain pause (`minSeekIntervalMs`, `playPauseDriftSec`). Netflix
  keeps its tight, always-seek behavior (the defaults are no-ops).

### Repository layout

```
watchparty/
├── server/                 # Node + Socket.IO sync server
│   ├── src/
│   │   ├── app.ts          # server factory (rooms, relay, activity notices)
│   │   ├── index.ts        # entry point (reads env, listens)
│   │   ├── rooms.ts        # room registry, host election, chat scrollback
│   │   ├── limits.ts       # origin allowlist, rate limits, secret compare
│   │   └── protocol.ts     # shared wire types
│   ├── test/               # automated integration suite (npm test)
│   └── scripts/            # smoke test + virtual-participant harness
├── extension/              # Manifest V3 Chrome extension
│   ├── src/
│   │   ├── inject.ts       # MAIN-world player bridge (generic)
│   │   ├── content.ts      # ISOLATED-world socket + reconcile logic
│   │   ├── background.ts   # service worker: owns which tab holds the party
│   │   ├── party.ts        # pure party-binding model (tab ↔ room)
│   │   ├── partyStore.ts   # background: persists + broadcasts the binding
│   │   ├── partyClient.ts  # content: follows this tab's binding
│   │   ├── messages.ts     # typed runtime messages between contexts
│   │   ├── chat.ts         # collapsible overlay / dashboard
│   │   ├── popup.ts        # config, invites, show/hide toggle
│   │   ├── sync.ts         # pure sync math + page/config predicates
│   │   └── players/        # per-site adapters
│   ├── test/               # unit tests for the pure logic (npm test)
│   ├── icons/              # generated app icons
│   └── PUBLISHING.md · PRIVACY.md
├── DEPLOY.md               # host it on the old PC
└── README.md
```

---

## Testing

### Automated integration tests

The server has an integration suite that boots the **real** server on an
ephemeral port and drives it with **real** Socket.IO clients — covering rooms,
host election/handoff, play/pause/seek relay, chat, reactions, activity notices,
the `JOIN_SECRET` gate, drift/`requestSync`, late-joiner state, and
wrong-title detection, the buffering holds, chat history, and the abuse controls:

```bash
cd server
npm install
npm test            # -> "42/42 passed" then "PASS"
```

No framework or extra services required — it's a self-contained runner
(`server/test/integration.test.ts`). Great for CI or a pre-deploy check.

There's also a quick two-client smoke script:

```bash
npm run test:client   # start the server first (npm start), then run this
```

### Extension unit tests

The decisions underneath the browser-side code — where the host really is,
whether to correct drift, what page we're on, which title is playing, which tab
holds the party — are pure functions in `src/sync.ts`, `src/party.ts` and
`src/players/`, so they run in plain Node with no
browser, framework or DOM shim (esbuild bundles them; see `test/run.mjs`):

```bash
cd extension
npm install
npm test            # -> "22/22 passed" then "PASS"
```

One of them imports **both** copies of `protocol.ts` and asserts they agree, so
the hand-duplicated wire protocol can't silently drift apart.

### Manual end-to-end checklist

The socket, overlay and player bridge still need a real browser:

- **Player control:** with the extension loaded on a title, the overlay reaches
  "connected"; pausing in one browser pauses another within ~1s.
- **Two-profile sync:** two Chrome profiles in the same room + same title stay in
  sync on play/pause/seek.
- **Remote:** from a device off your home network (phone on cellular) via the
  tunnel URL, a two-person party stays in sync end-to-end.

## Roadmap

- Deep-link invites (vs. paste tokens)
- Per-title auto room codes
- More streaming services (new adapters)

## License

Personal project — use it for your own movie nights. No warranty.
