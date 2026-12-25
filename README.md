# PulseWrap — Personal Offline & Online Music Vault + Wrapped

A 100% private, filter-proof music player, background Linux native-player tracker (`MPRIS`), Telegram song uploader bridge, and Spotify-style **Wrapped** generator for **Linux + iPhone + unlimited extra devices**.

## Quick Start

```bash
# 1. Generate filter-proof Local Wi-Fi HTTPS certs (for iPhone offline PWA)
npm run setup:https

# 2. Build the offline-capable PWA frontend
npm run build

# 3. Start the server (serves HTTP :4580 + Local HTTPS :4583)
npm start

# 4. In another terminal (or via systemd), start the native Linux music player tracker
npm run tracker
```

### Auto-Start Always in Background on Linux (`systemd --user`)

```bash
bash scripts/install-services.sh
```

This enables `pulsewrap-server.service` and `pulsewrap-mpris.service` automatically whenever you log in, tracking any native Linux music player (**Amberol, Gapless, Lollypop, Strawberry, Elisa, Rhythmbox, MPV, Telegram Desktop**) automatically.

## Connecting Your iPhone (Zero Internet / Filter-Proof Local Wi-Fi)

1. Connect your iPhone to the same home Wi-Fi as your Linux laptop.
2. Open `http://<YOUR-LAPTOP-LAN-IP>:4580/certs/rootCA.pem` in Safari on iPhone to install the local Wi-Fi trust profile:
   * **Settings → Profile Downloaded → Install**
   * **Settings → General → About → Certificate Trust Settings → Toggle ON**
3. Open `https://<YOUR-LAPTOP-LAN-IP>:4583` in Safari → tap **Share → Add to Home Screen**.
4. Tap **Save All Offline** (or download individual songs) over local Wi-Fi (**0 MB internet data used**). Listen anywhere offline; play counts sync back in tiny ~50-byte JSON receipts whenever you're back on Wi-Fi (or optional Tailscale).

## Tracking a Second Linux PC (Modular)

Copy `src/tracker/mpris-daemon.ts` (or clone this folder) onto any additional Linux machine and run:

```bash
PULSEWRAP_SERVER_URL="http://<MAIN-LAPTOP-IP>:4580" \
PULSEWRAP_DEVICE_NAME="Work Linux PC" \
npm run tracker
```
