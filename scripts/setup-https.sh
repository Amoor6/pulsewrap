#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CERTS_DIR="$PROJECT_DIR/data/certs"
mkdir -p "$CERTS_DIR"

# Ensure mkcert rootCA exists
CAROOT="$(mkcert -CAROOT)"
if [[ ! -f "$CAROOT/rootCA.pem" ]]; then
  mkcert -cert-file "$CERTS_DIR/tmp.pem" -key-file "$CERTS_DIR/tmp-key.pem" localhost
  rm -f "$CERTS_DIR/tmp.pem" "$CERTS_DIR/tmp-key.pem"
fi

cp "$CAROOT/rootCA.pem" "$CERTS_DIR/rootCA.pem"

HOST_NAME="$(hostname)"
LAN_IPS=$(ip -4 addr show | grep -oP '(?<=inet\s)\d+(\.\d+){3}' | grep -vE '^(127\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|198\.18\.)' || true)

SAN_LIST="DNS:localhost,DNS:${HOST_NAME},DNS:${HOST_NAME}.local,IP:127.0.0.1"
for ip in $LAN_IPS; do
  SAN_LIST="${SAN_LIST},IP:${ip}"
done

EXT_FILE="$(mktemp)"
cat > "$EXT_FILE" <<EOF
authorityKeyIdentifier=keyid,issuer
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=${SAN_LIST}
EOF

# Generate 365-day leaf cert (complies with Apple iOS <=398-day TLS requirement)
openssl genrsa -out "$CERTS_DIR/server-key.pem" 2048 2>/dev/null
openssl req -new -key "$CERTS_DIR/server-key.pem" \
  -subj "/CN=${HOST_NAME}.local/O=PulseWrap Local Wi-Fi" \
  -out "$CERTS_DIR/server.csr"

openssl x509 -req -in "$CERTS_DIR/server.csr" \
  -CA "$CAROOT/rootCA.pem" -CAkey "$CAROOT/rootCA-key.pem" -CAcreateserial \
  -out "$CERTS_DIR/server.pem" -days 365 -sha256 -extfile "$EXT_FILE" 2>/dev/null

rm -f "$CERTS_DIR/server.csr" "$EXT_FILE"
echo "[PulseWrap] Generated iOS-compliant 365-day HTTPS certificate for: ${SAN_LIST}"
