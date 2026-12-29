# Localhost Ad-Free Karaoke

A dual-window, ad-free localhost karaoke deck built with **Node.js + TypeScript + Express + Socket.io** and **Vite + React + Tailwind CSS + shadcn/ui**.

Designed for a single laptop connected to a TV via HDMI (Extended Display):
- **Control Panel (`/`)** on the laptop screen — search songs, browse recommendations & offline cached library, manage the queue, and control playback.
- **TV Player (`/tv`)** on the TV screen — fullscreen video playback with a non-intrusive top-right "Up Next" HUD (never covers bottom karaoke lyrics).

## Key Features

- **Ad-Free Tier-1 Playback:** Pre-fetches the current song + next 2 queued tracks to local `.mp4` via `yt-dlp` + `ffmpeg` (concurrency = 2, byte-range seeking supported).
- **Multi-Tier Failover:**
  - **Search:** Direct YouTube URL → `youtubei.js` → `yt-search` → `yt-dlp` → Offline Cache (+ 30-min LRU cache & autocomplete).
  - **Playback:** Local MP4 → optional `--cookies-from-browser` retry on bot/403 → YouTube IFrame fallback (`YT.Player`) → 3-second auto-skip on playback error.
  - **Circuit Breaker:** Automatically switches to IFrame fallback for 5 minutes after 3 consecutive `yt-dlp` failures (with manual Reset Circuit control).
- **Strict Dual-Engine Isolation:** `<video>` and `YT.Player` never play simultaneously.
- **Offline Library:** Replay previously cached songs in 1 click even without internet.
- **Local-First Security:** Binds strictly to `127.0.0.1`, DNS rebinding & cross-origin guards, strict 11-char `videoId` validation, `spawn(..., { shell: false })` only, symlink rejection, and LRU cache disk-budget eviction.

## Prerequisites

- **Node.js** v22+ — https://nodejs.org/
- **`yt-dlp`** & **`ffmpeg`** *(for ad-free local MP4 caching)*:
  - **macOS (Homebrew):**
    ```bash
    brew install yt-dlp ffmpeg
    ```
  - **Windows (Winget):**
    ```powershell
    winget install yt-dlp.yt-dlp Gyan.FFmpeg
    ```
  - **Linux (Debian/Ubuntu):**
    ```bash
    sudo apt update && sudo apt install -y ffmpeg && pipx install yt-dlp
    ```

> **Note:** Even without `yt-dlp` or `ffmpeg` installed, the app still runs, searches songs, and automatically falls back to YouTube IFrame playback. No `.env` setup is required to get started.

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. (Optional) Copy environment template
cp .env.example .env

# 3. Build frontend & start server
npm run build && npm start
```

Open:
- **Control Panel (Laptop):** `http://127.0.0.1:3000/`
- **TV Player (TV Screen):** `http://127.0.0.1:3000/tv`

### Development Mode (Hot Reload)

```bash
npm run dev
```

Vite dev server runs at `http://127.0.0.1:5173/` and proxies `/api`, `/media`, and `/socket.io` to `http://127.0.0.1:3000`.

## Configuration (`.env`)

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Localhost HTTP/Socket.io port (`127.0.0.1` only) |
| `COOKIES_BROWSER` | *(empty)* | Optional browser (`chrome`, `brave`, `firefox`, `safari`, `edge`) for `yt-dlp` bot-check retry |
| `CACHE_MAX_MB` | `1000` | Auto-eviction (LRU) disk budget for `cache/` during a session (MB) |
| `CLEAR_CACHE_ON_EXIT` | `true` | Automatically clears all cached `.mp4` files on server shutdown/startup so cache never piles up (`false` to keep offline cache across restarts) |

## Keyboard Shortcuts

- **Control Panel (`/`):** `/` Focus search · `Space` Play/Pause · `Shift+N` Skip · `↑` / `↓` Volume ±5%
- **TV Player (`/tv`):** `F` Toggle Fullscreen

## Scripts

```bash
npm run typecheck   # TypeScript check (server + client)
npm run test        # Run Vitest unit & security tests
npm run build       # Build client into client/dist
npm start           # Run production server on 127.0.0.1:3000
npm run dev         # Run server + Vite concurrently
```

## Credits

Created by **[Chanakanit](https://chanakanit.vercel.app/)**

## License

[MIT](./LICENSE) © 2026 [Chanakanit](https://chanakanit.vercel.app/)
