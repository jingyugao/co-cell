#!/bin/sh
set -eu

mode=${1:-}
if [ "$#" -gt 1 ] || { [ "$#" -eq 1 ] && [ "$mode" != --cli-only ] && [ "$mode" != --apm ]; }; then
  echo 'Usage: sh skill/install.sh [--cli-only | --apm]' >&2
  exit 2
fi

root=$(CDPATH='' cd "$(dirname "$0")/.." && pwd)
bin="$HOME/.local/bin"
source_skill="$root/skill/SKILL.md"
skill="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/co-cell"
state="$HOME/.local/share/cocell"
package="$state/apm/co-cell"

# APM can adopt even identical files and remove them on uninstall.
check_skill() {
  if [ -e "$1" ] || [ -L "$1" ]; then
    if [ ! -L "$1" ] && [ ! -L "$1/SKILL.md" ] && [ -f "$1/SKILL.md" ] &&
      [ -f "$previous" ] && [ "$(ls -A "$1")" = SKILL.md ] &&
      { cmp -s "$1/SKILL.md" "$previous" || cmp -s "$1/SKILL.md" "$source_skill"; }; then
      return
    fi
    echo "Existing Skill at $1. Move it aside or uninstall its previous APM package first." >&2
    exit 1
  fi
}

# Rename within the destination directory so an interrupted copy leaves the old executable intact.
install_file() {
  [ ! -d "$2" ] || { echo "Expected a file at $2" >&2; exit 1; }
  temp=$(mktemp "$2.tmp.XXXXXX")
  install -m "$3" "$1" "$temp"
  mv -f "$temp" "$2"
}

node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || major === 22 && minor >= 18 ? 0 : 1)' ||
  { echo 'CoCell requires Node.js 22.18+.' >&2; exit 1; }
version=$(node "$root/dist/cocell.mjs" --version)
if [ "$mode" = --apm ]; then
  command -v apm >/dev/null || { echo 'Install APM first or use --cli-only.' >&2; exit 1; }
  grep -Fxq "version: ${version#cocell }" "$root/skill/apm.yml" || { echo 'APM and CLI versions must match.' >&2; exit 1; }
  previous="$state/apm/installed.md"
  check_skill "$HOME/.claude/skills/co-cell"
  check_skill "$HOME/.agents/skills/co-cell"
  if [ -e "$package" ] && [ ! -f "$previous" ]; then
    echo "Unmanaged package at $package. Move it aside first." >&2
    exit 1
  fi
elif [ -z "$mode" ]; then
  previous="$state/claude-installed.md"
  check_skill "$skill"
fi

# Record the first accepted source before deployment so partial installs can be retried.
if [ "$mode" != --cli-only ] && [ ! -f "$previous" ]; then
  mkdir -p "$(dirname "$previous")"
  install_file "$source_skill" "$previous" 644
fi
if [ "$mode" = --apm ]; then
  mkdir -p "$package/skills/co-cell"
  install_file "$source_skill" "$package/skills/co-cell/SKILL.md" 644
  install_file "$root/skill/apm.yml" "$package/apm.yml" 644
  apm install -g --target claude,codex "$package"
elif [ -z "$mode" ]; then
  mkdir -p "$skill"
  install_file "$source_skill" "$skill/SKILL.md" 644
fi
if [ "$mode" != --cli-only ] && ! cmp -s "$source_skill" "$previous"; then
  install_file "$source_skill" "$previous" 644
fi

mkdir -p "$bin"
install_file "$root/dist/cocell.mjs" "$bin/cocell" 755
printf 'Installed %s at %s\n' "$version" "$bin/cocell"
case ":$PATH:" in
  *":$bin:"*) ;;
  *) echo 'Add the CLI to your shell with: export PATH="$HOME/.local/bin:$PATH"' ;;
esac
