#!/bin/bash
# Liga o Cloudflare WARP em modo proxy (só o Chrome da rádio passa por ele)
set -e
export DEBIAN_FRONTEND=noninteractive
if ! command -v warp-cli >/dev/null; then
  curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg | gpg --batch --yes --dearmor -o /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg
  echo "deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ noble main" > /etc/apt/sources.list.d/cloudflare-client.list
  apt-get update -y && apt-get install -y cloudflare-warp
fi
systemctl enable --now warp-svc >/dev/null 2>&1 || true
sleep 3
warp-cli --accept-tos registration show >/dev/null 2>&1 || warp-cli --accept-tos registration new
warp-cli --accept-tos mode proxy
warp-cli --accept-tos connect
sleep 5
echo "IP direto: $(curl -s -m10 https://api.ipify.org)"
echo "IP pelo WARP: $(curl -s -m10 -x socks5h://127.0.0.1:40000 https://api.ipify.org)"
F=/home/radio/servidor/.env
grep -q '^PROXY=' $F || echo 'PROXY=socks5://127.0.0.1:40000' >> $F
echo WARP_OK
