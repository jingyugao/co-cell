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
