#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
install -d -m 755 /usr/local/lib/percho-download
install -m 644 sync_releases.py /usr/local/lib/percho-download/sync_releases.py
install -m 644 percho-download-sync.service percho-download-sync.timer /etc/systemd/system/
install -d -o caddy -g caddy -m 755 /srv/percho-downloads
chown caddy:caddy /srv/percho-downloads
caddy validate --config Caddyfile --adapter caddyfile
cp -a /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.before-mirror-$(date +%Y%m%d%H%M%S)"
install -m 644 Caddyfile /etc/caddy/Caddyfile
systemctl reload caddy
systemctl daemon-reload
systemctl start --no-block percho-download-sync.service
