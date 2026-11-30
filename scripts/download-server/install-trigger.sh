#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
public_key_file=$1
ssh-keygen -lf "$public_key_file" >/dev/null
IFS= read -r public_key < "$public_key_file"

install -d -m 755 /usr/local/lib/percho-download
install -m 755 ssh-command.sh /usr/local/lib/percho-download/ssh-command.sh
install -d -m 700 /root/.ssh
touch /root/.ssh/authorized_keys
entry="restrict,command=\"/usr/local/lib/percho-download/ssh-command.sh\" $public_key"
if ! grep -Fxq -- "$entry" /root/.ssh/authorized_keys; then
  printf '\n%s\n' "$entry" >> /root/.ssh/authorized_keys
fi
chmod 600 /root/.ssh/authorized_keys

install -m 644 percho-download-sync.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable percho-download-sync.timer
systemctl restart percho-download-sync.timer
