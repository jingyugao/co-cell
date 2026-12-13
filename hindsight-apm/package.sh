#!/usr/bin/env bash
# Run from repository root. An optional local tarball is verified exactly like the download.
set -euo pipefail
stage=$(mktemp -d)
trap 'rm -r "$stage"' EXIT
lock='require("./deploy/box-wrap/runtime-packages.json").hindsightHooks'
archive=${1:-"$stage/hindsight.tgz"}
if [ "$#" = 0 ]; then
  curl -fsSL --max-time 120 --retry 2 "$(node -p "$lock.url")" -o "$archive"
fi
if [ "sha512-$(openssl dgst -sha512 -binary "$archive" | openssl base64 -A)" != "$(node -p "$lock.integrity")" ]; then
  echo 'Hindsight package integrity check failed' >&2
  exit 1
fi

pkg="$stage/co-cell-hindsight"
mkdir -p "$pkg/.apm/hooks" "$pkg/scripts"
tar -xzf "$archive" -C "$pkg/scripts" --strip-components=2 \
  package/dist/claude-stop-hook.js package/dist/codex-stop-hook.js
cp hindsight-apm/stop.mjs "$pkg/scripts/"
echo '{"type":"module"}' > "$pkg/scripts/package.json"
echo '{}' > "$pkg/scripts/empty.json"
cat > "$pkg/apm.yml" <<'YAML'
name: co-cell-hindsight
description: Optional project-scoped Hindsight Stop hooks
version: 0.1.0
targets: [claude, codex]
dependencies: {}
YAML
cat > "$pkg/.apm/hooks/hindsight.json" <<'JSON'
{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"node ./scripts/stop.mjs","timeout":60}]}]}}
JSON
tar -czf co-cell-hindsight-apm.tar.gz -C "$stage" co-cell-hindsight
