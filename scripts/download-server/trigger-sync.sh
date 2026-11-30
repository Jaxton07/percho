#!/usr/bin/env bash
set -euo pipefail
script_dir=$(cd -- "$(dirname -- "$0")" && pwd)
key_file=$1

ssh -F /dev/null -T \
  -i "$key_file" \
  -o IdentityAgent=none \
  -o IdentitiesOnly=yes \
  -o BatchMode=yes \
  -o StrictHostKeyChecking=yes \
  -o "UserKnownHostsFile=$script_dir/known_hosts" \
  -o ConnectTimeout=15 \
  -o ServerAliveInterval=15 \
  -o ServerAliveCountMax=3 \
  root@117.55.238.117 sync

echo "Percho download mirror sync completed."
