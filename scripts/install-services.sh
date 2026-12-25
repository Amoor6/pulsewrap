#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SYSTEMD_USER_DIR="$HOME/.config/systemd/user"
NODE_BIN="$(command -v node)"
mkdir -p "$SYSTEMD_USER_DIR"

cat > "$SYSTEMD_USER_DIR/pulsewrap-server.service" <<EOF
[Unit]
Description=PulseWrap Self-Hosted Music Vault, Sync API & Wrapped Server
After=network.target

[Service]
Type=simple
WorkingDirectory=$PROJECT_DIR
ExecStart=$NODE_BIN --import tsx src/server/index.ts
Restart=on-failure
RestartSec=4
Environment=NODE_ENV=production

[Install]
WantedBy=default.target
EOF

cat > "$SYSTEMD_USER_DIR/pulsewrap-mpris.service" <<EOF
[Unit]
Description=PulseWrap Native Linux Music Player (MPRIS) Background Tracker
After=graphical-session.target pulsewrap-server.service

[Service]
Type=simple
WorkingDirectory=$PROJECT_DIR
ExecStart=$NODE_BIN --import tsx src/tracker/mpris-daemon.ts
Restart=on-failure
RestartSec=4

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now pulsewrap-server.service pulsewrap-mpris.service
echo "[PulseWrap] Installed & started background user services:"
echo "  - pulsewrap-server.service"
echo "  - pulsewrap-mpris.service"
