#!/usr/bin/env bash
set -euo pipefail

# Manual deploy script for PulseWrap on malidan (zero audio uploads; preserves DB, covers & settings.json).
# Usage:
#   bash scripts/deploy-malidan.sh
#   bash scripts/deploy-malidan.sh --skip-build

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

SSH_TARGET="${SSH_TARGET:-Amoor@94.184.41.191}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/pulsewrap_malidan}"
REMOTE_DIR="${REMOTE_DIR:-/home/Amoor/pulsewrap}"
SITE_URL="${SITE_URL:-https://music.strawdev.xyz}"
SKIP_BUILD=0

for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=1 ;;
    -h|--help)
      echo "Usage: bash scripts/deploy-malidan.sh [--skip-build]"
      echo "Env overrides: SSH_TARGET, SSH_KEY, REMOTE_DIR, SITE_URL"
      exit 0
      ;;
  esac
done

SSH_OPTS=(-o ConnectTimeout=25 -o ServerAliveInterval=10)
if [[ -f "$SSH_KEY" ]]; then
  SSH_OPTS+=(-i "$SSH_KEY" -o IdentitiesOnly=yes)
fi

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  echo "==> Typechecking & building frontend..."
  npx tsc --noEmit
  npm run build
fi

if [[ ! -d "$ROOT_DIR/dist/client" ]]; then
  echo "ERROR: dist/client not found. Run without --skip-build first." >&2
  exit 1
fi

echo "==> Uploading dist/client (~450 KB) and deploying on $SSH_TARGET..."
tar -czf - -C "$ROOT_DIR/dist" client | ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "
set -euo pipefail
rm -rf /tmp/pw-client && mkdir -p /tmp/pw-client
tar -xzf - -C /tmp/pw-client
rm -rf '$REMOTE_DIR/dist/client'
mv /tmp/pw-client/client '$REMOTE_DIR/dist/client'
rm -rf /tmp/pw-client

cd '$REMOTE_DIR'
git pull --ff-only
docker build -f Dockerfile.vps -t pulsewrap:latest .
docker rm -f pulsewrap 2>/dev/null || true
docker run -d --name pulsewrap \
  --restart unless-stopped \
  --memory=192m --cpus=0.5 \
  -p 127.0.0.1:4580:4580 \
  -e NODE_ENV=production \
  -e HTTP_PORT=4580 \
  -e PULSEWRAP_DISABLE_WATCHER=1 \
  -v '$REMOTE_DIR/data:/app/data' \
  pulsewrap:latest

sleep 3
echo '=== CONTAINER LOGS ==='
docker logs --tail 20 pulsewrap
echo '=== DB SUMMARY ==='
docker exec pulsewrap node -e \"
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/app/data/pulsewrap.db');
const t = db.prepare(\\\"SELECT COUNT(*) AS total, SUM(CASE WHEN storage_provider='s3' AND storage_key IS NOT NULL THEN 1 ELSE 0 END) AS s3, SUM(CASE WHEN file_path IS NOT NULL THEN 1 ELSE 0 END) AS local FROM tracks\\\").get();
const d = db.prepare('SELECT id, nickname, platform FROM devices ORDER BY last_synced_at DESC').all();
console.log('Tracks:', t);
console.log('Devices (' + d.length + '):', d.map(x => x.nickname + ' [' + x.platform + ']'));
\"
echo '=== STATS & DISK ==='
docker stats --no-stream pulsewrap
df -h /
"

echo "==> Checking live HTTPS health at $SITE_URL/api/health..."
curl -sS -w "\nHTTP %{http_code}\n" --max-time 10 "$SITE_URL/api/health"
echo "==> Done! Remember to push any local commits first so 'git pull' on malidan gets server changes."
