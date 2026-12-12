#!/usr/bin/env bash
# /usr/local/bin/nimbus-vault-update
# Installs or updates Nimbus Vault on this VM. Uses the VM's managed identity
# (Instance Metadata Service) - there are no keys or passwords on the VM.
#   1. download deploy/nimbus-vault.tgz from the storage account
#   2. if it changed: unpack into a new release folder, npm ci, switch, restart
#   3. fetch the TLS certificate "nv-tls" from Key Vault (self-signed fallback)
# Exit codes: 0 ok/no change, 75 package not uploaded yet (retry later), 1 error.
set -euo pipefail
source /etc/nimbus-vault/deploy.env   # STORAGE_ACCOUNT, KEY_VAULT_NAME, AZURE_CLIENT_ID, PUBLIC_HOST

log() { echo "[nimbus-update] $*"; logger -t nimbus-update "$*" || true; }

token() { # $1 = resource
  curl -sf -H "Metadata: true" \
    "http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=$1&client_id=${AZURE_CLIENT_ID}" \
    | python3 -c 'import sys,json; print(json.load(sys.stdin)["access_token"])'
}

install_tls() {
  local dir=/etc/nimbus-vault/tls tmp
  mkdir -p "$dir"; chmod 750 "$dir"
  tmp=$(mktemp)
  local kv_token
  kv_token=$(token "https://vault.azure.net") || kv_token=""
  if [ -n "$kv_token" ] && curl -sf -H "Authorization: Bearer ${kv_token}" \
      "https://${KEY_VAULT_NAME}.vault.azure.net/secrets/nv-tls?api-version=7.4" -o "$tmp"; then
    python3 - "$tmp" "$dir" <<'PY'
import json, re, sys
pem = json.load(open(sys.argv[1]))["value"]
key = re.search(r"-----BEGIN (?:RSA )?PRIVATE KEY-----.*?-----END (?:RSA )?PRIVATE KEY-----", pem, re.S).group(0)
certs = re.findall(r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", pem, re.S)
open(sys.argv[2] + "/tls.key", "w").write(key + "\n")
open(sys.argv[2] + "/tls.crt", "w").write("\n".join(certs) + "\n")
PY
    log "TLS certificate loaded from Key Vault"
  elif [ ! -s "$dir/tls.crt" ]; then
    openssl req -x509 -nodes -newkey rsa:2048 -days 30 -subj "/CN=${PUBLIC_HOST}" \
      -keyout "$dir/tls.key" -out "$dir/tls.crt" 2>/dev/null
    log "Key Vault certificate nv-tls not found - using a temporary self-signed certificate"
  fi
  rm -f "$tmp"
  chmod 640 "$dir/tls.key"; chown root:www-data "$dir/tls.key"
}

install_tls
# Boot: nimbus-tls.service runs "--tls-only" BEFORE nginx starts, so both VMs
# always serve the same Key Vault certificate (also after a stop/start).
if [ "${1:-}" = "--tls-only" ]; then exit 0; fi
nginx -t -q && systemctl reload nginx || true

st_token=$(token "https://storage.azure.com/")
pkg=$(mktemp --suffix .tgz)
code=$(curl -s -o "$pkg" -w '%{http_code}' -H "Authorization: Bearer ${st_token}" -H "x-ms-version: 2021-12-02" \
  "https://${STORAGE_ACCOUNT}.blob.core.windows.net/deploy/nimbus-vault.tgz")
if [ "$code" = "404" ]; then log "package not uploaded yet"; rm -f "$pkg"; exit 75; fi
if [ "$code" != "200" ]; then log "package download failed: HTTP $code"; rm -f "$pkg"; exit 1; fi

sha=$(sha256sum "$pkg" | cut -d' ' -f1)
if [ -f /opt/nimbus-vault/current/.package-sha256 ] && [ "$(cat /opt/nimbus-vault/current/.package-sha256)" = "$sha" ]; then
  log "already running package ${sha:0:12}"; rm -f "$pkg"; exit 0
fi

rel=/opt/nimbus-vault/releases/$(date -u +%Y%m%d%H%M%S)
mkdir -p "$rel"
tar -xzf "$pkg" -C "$rel"
rm -f "$pkg"
echo "$sha" > "$rel/.package-sha256"
(cd "$rel" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
chown -R root:nimbus "$rel"; chmod -R g+rX,o-rwx "$rel"

ln -sfn "$rel" /opt/nimbus-vault/current.new && mv -Tf /opt/nimbus-vault/current.new /opt/nimbus-vault/current
systemctl restart nimbus-vault   # SIGTERM -> readiness 503 -> drain -> exit -> start

for i in $(seq 1 45); do
  if curl -sf http://127.0.0.1:3000/health/ready >/dev/null; then log "release ${sha:0:12} ready"; break; fi
  sleep 2
done
# keep the 3 newest releases
ls -1dt /opt/nimbus-vault/releases/* | tail -n +4 | xargs -r rm -rf
curl -sf http://127.0.0.1:3000/health/ready >/dev/null || { log "release ${sha:0:12} NOT ready"; exit 1; }
