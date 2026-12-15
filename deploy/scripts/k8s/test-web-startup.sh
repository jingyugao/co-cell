#!/usr/bin/env bash
set -euo pipefail

# Exercise the chart's runtime identity and both entry points without credentials.
# Reaching configuration validation proves that tsx and static imports loaded.
docker run --rm --network none --user 1000:1000 --entrypoint /usr/local/bin/node \
  "${1:?expected web image}" --import tsx --input-type=module -e '
    import { rejects } from "node:assert/strict";
    delete process.env.COCELL_ACCESS_TOKEN;
    process.env.SANDBOX_PROVIDER = "cellbox";
    await rejects(import("./backend/index.ts"), /^Error: COCELL_ACCESS_TOKEN must contain at least 32 bytes$/);
    await rejects(import("./backend/host-runtimes/gateway-main.ts"), /^Error: Host Gateway environment is incomplete$/);
  '

# Check the native executables as the relay UID with no shared HOME or network.
docker run --rm --network none --read-only --cap-drop ALL --user 1000:1000 \
  --tmpfs /tmp:mode=1777 --env HOME=/tmp --entrypoint /bin/sh "$1" -ec '
    /usr/local/lib/node_modules/@larksuite/cli/bin/lark-cli --version >/dev/null
    "/usr/local/lib/node_modules/@lark-project/meegle/bin/meegle-linux-$(node -p process.arch)" --version >/dev/null
    node --input-type=module -e "import \"./deploy/box-wrap/oauth-relay.mjs\""
  '
