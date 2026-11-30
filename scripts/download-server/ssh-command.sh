#!/usr/bin/env bash
set -euo pipefail

if [[ "${SSH_ORIGINAL_COMMAND:-}" != "sync" ]]; then
  echo "Only the sync command is allowed." >&2
  exit 64
fi

exec /usr/bin/systemctl start percho-download-sync.service
