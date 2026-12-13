#!/bin/sh
set -eu

if [ "$#" -gt 1 ] || { [ "$#" -eq 1 ] && [ "$1" != --cli-only ]; }; then
  echo "Usage: sh skill/install.sh [--cli-only]" >&2
  exit 2
fi

root=$(CDPATH='' cd "$(dirname "$0")/.." && pwd)
skill="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/co-cell"
bin="$HOME/.local/bin"

node "$root/dist/cocell.mjs" --help >/dev/null
mkdir -p "$bin"
install -m 755 "$root/dist/cocell.mjs" "$bin/cocell"
if [ "${1:-}" = --cli-only ]; then
  printf 'Installed %s\n' "$bin/cocell"
else
  mkdir -p "$skill"
  install -m 644 "$root/skill/SKILL.md" "$skill/SKILL.md"
  printf 'Installed %s and %s\n' "$skill/SKILL.md" "$bin/cocell"
fi
case ":$PATH:" in
  *":$bin:"*) ;;
  *) echo 'Add the CLI to your shell with: export PATH="$HOME/.local/bin:$PATH"' ;;
esac
