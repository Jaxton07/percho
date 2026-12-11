#!/bin/sh
# Disposable container only; mounts contain an archive and verification scripts, never the checkout.
set -eu
artifact_arch="$(node -p process.arch)"
tar -xzf "/artifacts/percho-runtime-linux-${artifact_arch}.tar.gz" -C /runtime
mkdir -p /state/tmp /state/home
export HOME=/state/home
export TMPDIR=/state/tmp
export PI_CODING_AGENT_DIR=/state/sdk-smoke-agent
export PI_PACKAGE_DIR=/runtime/node_modules/@earendil-works/pi-coding-agent
export PI_OFFLINE=1
export PERCHO_RUNTIME_TEST_ENTRY=/runtime/entry.mjs
exec node /verify/verify-remote-runtime-artifact.mjs
