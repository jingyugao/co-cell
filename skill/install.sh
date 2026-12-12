#!/bin/sh
set -eu

root=$(CDPATH='' cd "$(dirname "$0")/.." && pwd)
skill="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/co-cell"
bin="$HOME/.local/bin"

node "$root/dist/cocell.mjs" --help >/dev/null
mkdir -p "$skill" "$bin"
install -m 755 "$root/dist/cocell.mjs" "$bin/cocell"
install -m 644 "$root/skill/SKILL.md" "$skill/SKILL.md"
printf 'Installed %s and %s\n' "$skill/SKILL.md" "$bin/cocell"
case ":$PATH:" in
  *":$bin:"*) ;;
  *) echo 'Add the CLI to your shell with: export PATH="$HOME/.local/bin:$PATH"' ;;
esac
