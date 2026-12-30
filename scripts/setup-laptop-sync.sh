#!/usr/bin/env bash
set -euo pipefail

# Wires up Linux laptop auto-sync + MPRIS tracker to https://music.strawdev.xyz
# Reads authApiToken directly from malidan's settings.json over SSH (never prints the token!).

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SSH_TARGET="${SSH_TARGET:-Amoor@94.184.41.191}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/pulsewrap_malidan}"
REMOTE_SETTINGS="${REMOTE_SETTINGS:-/home/Amoor/pulsewrap/data/settings.json}"
SITE_URL="${SITE_URL:-https://music.strawdev.xyz}"

SSH_OPTS=(-o ConnectTimeout=25 -o ServerAliveInterval=10)
if [[ -f "$SSH_KEY" ]]; then
  SSH_OPTS+=(-i "$SSH_KEY" -o IdentitiesOnly=yes)
fi

CONF_DIR="$HOME/.config/pulsewrap"
ENV_FILE="$CONF_DIR/remote.env"
UNIT_DIR="$HOME/.config/systemd/user"
mkdir -p "$CONF_DIR" "$UNIT_DIR"

echo "==> Fetching API token from $SSH_TARGET (without printing it)..."
API_TOKEN="$(ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "python3 -c \"import json; print(json.load(open('$REMOTE_SETTINGS')).get('authApiToken',''))\"")"

if [[ -z "$API_TOKEN" ]]; then
  echo "ERROR: authApiToken is empty on malidan." >&2
  echo "Open $SITE_URL -> Settings -> Security -> enable Passcode Lock (or click Regenerate) first." >&2
  exit 1
fi

umask 077
cat > "$ENV_FILE" <<EOF
PULSEWRAP_SERVER_URL=$SITE_URL
PULSEWRAP_API_TOKEN=$API_TOKEN
PULSEWRAP_LAPTOP_PULL_DIR=$HOME/Music/PulseWrap
EOF
chmod 600 "$ENV_FILE"
echo "==> Wrote $ENV_FILE (chmod 600)"

NODE_BIN="$(command -v node)"

cat > "$UNIT_DIR/pulsewrap-laptop-sync.service" <<EOF
[Unit]
Description=PulseWrap Laptop Companion Sync (~/Music <-> ArvanCloud S3)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$ROOT_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN --import tsx src/tracker/laptop-sync.ts
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
EOF

cat > "$UNIT_DIR/pulsewrap-mpris.service" <<EOF
[Unit]
Description=PulseWrap Linux MPRIS Native Music Tracker
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$ROOT_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN --import tsx src/tracker/mpris-daemon.ts
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
echo "==> Installed pulsewrap-laptop-sync.service and updated pulsewrap-mpris.service"

# Warn before starting auto-upload if a VPN tunnel interface is active
VPN_IF="$(ip -o link show 2>/dev/null | awk -F': ' '{print $2}' | grep -E '^(tun|wg|utun|ppp|nordlynx|mullvad)' | head -n 1 || true)"
if [[ -n "$VPN_IF" ]]; then
  echo ""
  echo "WARNING: Active VPN interface detected ($VPN_IF)."
  echo "Starting pulsewrap-laptop-sync.service will upload any un-synced songs (~27 MB left)"
  echo "and future songs from ~/Music to $SITE_URL / ArvanCloud S3."
  read -r -p "Start services now? [y/N] " REPLY
  if [[ ! "$REPLY" =~ ^[Yy]$ ]]; then
    echo "Skipped starting services. Run this once your VPN is OFF:"
    echo "  systemctl --user enable --now pulsewrap-laptop-sync.service && systemctl --user restart pulsewrap-mpris.service"
    exit 0
  fi
fi

systemctl --user enable --now pulsewrap-laptop-sync.service
systemctl --user restart pulsewrap-mpris.service
systemctl --user status --no-pager pulsewrap-laptop-sync.service pulsewrap-mpris.service | head -n 30
