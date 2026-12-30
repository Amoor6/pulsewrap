# PulseWrap Low-Resource VPS + ArvanCloud S3 Setup Guide

Run PulseWrap on an existing small VPS (~**45 MB RAM**, ~0.2% CPU, **< 100 MB disk**) while storing 100% of your audio files in cheap S3-compatible object storage (**ArvanCloud**, **Parspack HDD**, or **Cloudflare R2**).

---

## 1. Create Your ArvanCloud Object Storage Bucket

1. Open [ArvanCloud Object Storage](https://panel.arvancloud.ir/storage/buckets) → **`+ صندوقچه`**.
2. Choose:
   * **منطقه (Region):** `ایران مرکز` (`ir-central1`, Simin `ir-central1-b` or Bamdad `ir-central1-a`)
   * **نوع فضای ذخیره‌سازی (Storage Class):** **`استاندارد`** *(first 5 GB storage & 20 GB/mo traffic are free)*
   * **مالتی‌زون (Multi-Zone):** **OFF** *(saves 2× cost)*
   * **سطح دسترسی (Access):** **`خصوصی` (Private)**
3. Go to **`مدیریت دسترسی`** → create an **Access Key** + **Secret Key** with Read/Write/Delete access to that bucket.

> **S3 Endpoint Reference**
> * ArvanCloud (`ir-central1` Standard): `https://s3.ir-central1.arvanstorage.ir` (region: `ir-central1`)
> * ArvanCloud (Legacy `ir-thr-at1`): `https://s3.ir-thr-at1.arvanstorage.ir` (region: `ir-thr-at1`)
> * Parspack S3 (switch later if library exceeds ~60–100 GB): set `Force Path-Style: ON` and swap keys in **Settings → Cloud Object Storage**.

---

## 2. Run PulseWrap on Your VPS (Ultra-Low Resource)

```bash
git clone https://github.com/Amoor6/pulsewrap.git /opt/pulsewrap
cd /opt/pulsewrap
npm ci
npm run build
```

Create `/etc/systemd/system/pulsewrap.service`:

```ini
[Unit]
Description=PulseWrap Music Server (Low-Resource S3 Mode)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/pulsewrap
Environment=NODE_ENV=production
Environment=HTTP_PORT=4580
Environment=PULSEWRAP_DISABLE_WATCHER=1
ExecStart=/usr/bin/node --max-old-space-size=128 --import tsx src/server/index.ts
Restart=always
RestartSec=5
MemoryMax=192M

[Install]
WantedBy=multi-user.target
```

Enable and start it:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now pulsewrap.service
```

> `PULSEWRAP_DISABLE_WATCHER=1` turns off local folder watching (`chokidar`) so your VPS doesn't waste RAM or inotify handles on an empty `~/Music` folder.

---

## 3. Connect Your Domain with HTTPS (Caddy — Replaces `mkcert`)

Install Caddy and put this in `/etc/caddy/Caddyfile`:

```caddy
music.yourdomain.com {
    reverse_proxy 127.0.0.1:4580
}
```

Reload Caddy:

```bash
sudo systemctl reload caddy
```

Open `https://music.yourdomain.com` on your iPhone Safari → **Share → Add to Home Screen**. No `mkcert` root CA profile needed!

---

## 4. Enable Passcode Lock & Connect ArvanCloud S3

Open `https://music.yourdomain.com` → **Settings**:

1. **VPS Security & Passcode Lock**:
   * Set a strong password and click **Enable Passcode Lock**.
   * PulseWrap uses an `HttpOnly; Secure; SameSite=Lax` cookie, so iOS Safari `<audio>` streaming and offline downloads work seamlessly while keeping everyone else out.
2. **Cloud Object Storage (ArvanCloud / S3)**:
   * Click the **`ArvanCloud (ir-central1)`** preset.
   * Enter your **Bucket Name**, **Access Key ID**, and **Secret Access Key**.
   * Check **Enabled**, **Force Path-Style**, **Delete local copy after S3 offload**, **Auto daily backup**, and **Disable local folder watcher**.
   * Keep Streaming Mode on **Direct Redirect** (0 VPS bandwidth) — or switch to **Proxy via VPS + LRU Cache** if you ever need to stream through a network that blocks S3 directly.
   * Click **Save S3 Settings** → **Test Connection** → **Auto-Configure CORS**.
3. **Optional — Migrate existing local tracks**:
   * If you copied `data/pulsewrap.db`, `data/covers/`, and local audio files from your laptop, click **Migrate Now** in Settings to upload every track to S3 while preserving all listening stats, playlists, likes, and lyrics.

---

## 5. Point Your Linux Desktop MPRIS Tracker to Your VPS

On your Linux desktop, copy the command from **Settings → Linux MPRIS Remote Token**, or add these environment variables to `~/.config/systemd/user/pulsewrap-mpris.service`:

```ini
Environment=PULSEWRAP_SERVER_URL=https://music.yourdomain.com
Environment=PULSEWRAP_API_TOKEN=<your-generated-token>
```

Then restart the tracker:

```bash
systemctl --user daemon-reload && systemctl --user restart pulsewrap-mpris.service
```

### Optional: Linux Laptop Auto-Sync Companion (`~/Music` ↔ ArvanCloud)

Create `~/.config/systemd/user/pulsewrap-laptop-sync.service`:

```ini
[Unit]
Description=PulseWrap Laptop Companion Sync (auto-upload + cloud pull queue)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/home/amoor/Projects/pulsewrap
Environment=PULSEWRAP_SERVER_URL=https://music.yourdomain.com
Environment=PULSEWRAP_API_TOKEN=<your-generated-token>
Environment=PULSEWRAP_LAPTOP_PULL_DIR=%h/Music/PulseWrap
ExecStart=/usr/bin/node --import tsx src/tracker/laptop-sync.ts
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
```

Enable it:

```bash
systemctl --user daemon-reload && systemctl --user enable --now pulsewrap-laptop-sync.service
```

What this daemon does automatically:
* Watches `~/Music` (and `~/Downloads/Telegram Desktop` if present), computes cached SHA-256 hashes, and **auto-uploads only new tracks** to your VPS → ArvanCloud S3.
* Reports your laptop's local track inventory so every device shows **`PC`** (On Laptop) vs **Cloud-Only** badges.
* Polls for **"Save to Laptop"** requests triggered from your phone and downloads them **straight from ArvanCloud S3** (0 VPS bandwidth) into `~/Music/PulseWrap/`.

---

## 6. Disaster Recovery

PulseWrap automatically uploads `backups/pulsewrap-latest.db`, the last 7 daily SQLite snapshots, and missing cover art into your S3 bucket (`backups/`). To restore on a fresh VPS, simply download `backups/pulsewrap-latest.db` → `data/pulsewrap.db`, restore `backups/covers/` → `data/covers/`, enter your S3 credentials, and restart.
