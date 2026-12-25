---
description: Complete architecture, runtime, mobile iOS PWA constraints, and GitHub auto-release conventions for PulseWrap.
---

# PulseWrap — Project Context & Engineering Rules

PulseWrap is a self-hosted, filter-proof, offline & online music player, background Linux native-player tracker (`MPRIS`), and Spotify-style **Wrapped** platform built for **Linux + iPhone (iOS Home Screen PWA) + modular extra devices**.

Founding design & build conversation: `250404e6-2a81-496c-8c31-1dd9f58796fe`.

## 1. Architecture & Key Paths

* **Backend (`src/server/`)**: Node.js (v26+ native `node:sqlite` in `db.ts`, no `node-gyp` native addons) + Hono (`index.ts`).
  * `config.ts`: Loads/saves runtime config in `data/settings.json`.
  * `scanner.ts`: Watches `~/Music` and `~/Downloads/Telegram Desktop` via `chokidar`. Auto-prunes deleted/moved files (`pruneMissingFiles()`): deletes unplayed ghost tracks and detaches `file_path = NULL` on tracks with historical plays so stats stay intact while hiding deleted files from the playable library.
  * `metadata.ts`: Strips `@Channel` / `(Official Audio)` junk, deduplicates identical files via SHA-256 `file_hash`, extracts embedded cover art to `data/covers/`, and opportunistically enriches missing cover art & genres via iTunes Search API (3.5s non-blocking timeout).
  * `stats.ts`: Computes Live Monitoring Dashboard metrics (`30s+` active playback = `+1 Play`, loops count as fresh plays, every unpaused active second adds to daily/total duration) and Monthly/Annual/All-Time **Wrapped** story reports.
  * `telegram.ts`: Optional proxy-aware (`SOCKS5`/`HTTP`) Telegram uploader bot.
* **Linux Native Player Tracker (`src/tracker/mpris-daemon.ts`)**: Polls `playerctl` every 2s to track native Linux players (Amberol, Gapless, Lollypop, Strawberry, MPV, VLC, Telegram Desktop) while ignoring browser tabs playing PulseWrap (`• PulseWrap` album/title marker) to prevent double-counting.
* **Frontend PWA (`src/client/`)**: React 19 + TypeScript + Tailwind CSS v4 + Vite (`vite-plugin-pwa`) + `idb` (`offlineDb.ts`).
  * Stores downloaded offline audio `Blob`s, catalog snapshot, and ~50-byte queued offline play receipts in IndexedDB.
  * Includes floating glass mini-player, expandable full-screen Now Playing sheet, Live Monitor dashboard (`DashboardView.tsx`), 7-slide animated Wrapped stories with background song clips & client-side `1080x1920` Canvas PNG card exporter (`WrappedModal.tsx`), tag editor (`TagEditorModal.tsx`), and device/folder settings (`SettingsView.tsx`).

## 2. Live Local Runtime & Deployment Commands

PulseWrap runs continuously on this Linux machine via two `systemd --user` services (`~/.config/systemd/user/`):
* `pulsewrap-server.service` — HTTP on `:4580` (`http://127.0.0.1:4580`), Local Wi-Fi HTTPS on `:4583` (`https://192.168.0.144:4583`, `ufw` open to `192.168.0.0/24`).
* `pulsewrap-mpris.service` — Linux `MPRIS` native music player watcher.

**Whenever you modify server, tracker, or frontend code, rebuild and restart the live services:**
```bash
npx tsc --noEmit && npm run build && systemctl --user restart pulsewrap-server.service pulsewrap-mpris.service
```

## 3. Critical iOS Safari & Mobile UX Guardrails

1. **TLS & Certificates (`scripts/setup-https.sh`)**: iOS requires leaf TLS certificates `<= 398 days` (`-days 365` signed by `mkcert` `rootCA.pem`) and standard `ecdhCurve: 'X25519:P-256'` (avoid OpenSSL post-quantum jumbo handshakes). Certificate downloads on iOS must be served over HTTP `:4580` (`/certs/rootCA.cer`) because iOS `profiled` rejects profile downloads over untrusted HTTPS.
2. **Audio Streaming**: `GET /api/stream/:id` MUST preserve RFC 7233 `206 Partial Content` + `Accept-Ranges: bytes` support; iOS Safari `<audio>` refuses to play or scrub without byte-range responses.
3. **Mobile Layout & Inputs**: Keep `text-[16px] sm:text-sm` on all `<input>` and `<select>` fields so iOS Safari never auto-zooms the viewport on focus. Keep `min-w-0` on flex children and `overflow-x: hidden` on root containers.
4. **Service Worker & Icons**: Keep `skipWaiting: true` and `clientsClaim: true` in `vite.config.ts` Workbox settings. iOS ignores `.svg` for Home Screen icons — always serve `180x180` PNGs (`public/apple-touch-icon-v2.png`) and bump the `?v=` query parameter if the icon artwork ever changes.

## 4. Git & Automatic GitHub Releases (`Amoor6/pulsewrap`)

* Public repository: `https://github.com/Amoor6/pulsewrap`
* **Security**: Never commit `data/` (contains personal `pulsewrap.db`, `settings.json`, and private `certs/server-key.pem`) or `.env`.
* **Auto-Release on Every Commit (`.github/workflows/release.yml`)**: Every push to `main` automatically runs typecheck + build and publishes a new tagged GitHub Release:
  * `fix: ...` / `chore: ...` / `docs: ...` / `ui: ...` → bumps **Patch** (`v1.0.x`)
  * `feat: ...` → bumps **Minor** (`v1.x.0`)
  * `feat!: ...` or `BREAKING CHANGE` → bumps **Major** (`vX.0.0`)
