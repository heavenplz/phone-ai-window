#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEMPLATE="$PROJECT_DIR/launchd/com.codex.feishu-bridge.plist"
PLIST="$HOME/Library/LaunchAgents/com.codex.feishu-bridge.plist"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"

if [[ -z "$NODE_BIN" ]]; then
  echo "node not found. Install Node.js 18+ first." >&2
  exit 1
fi

xml_escape() {
  printf '%s' "$1" | sed \
    -e 's/&/\&amp;/g' \
    -e 's/</\&lt;/g' \
    -e 's/>/\&gt;/g' \
    -e 's/"/\&quot;/g' \
    -e "s/'/\&apos;/g"
}

sed_escape_replacement() {
  printf '%s' "$1" | sed -e 's/[&|]/\\&/g'
}

PROJECT_DIR_XML="$(sed_escape_replacement "$(xml_escape "$PROJECT_DIR")")"
NODE_BIN_XML="$(sed_escape_replacement "$(xml_escape "$NODE_BIN")")"

mkdir -p "$PROJECT_DIR/data" "$HOME/Library/LaunchAgents"

sed \
  -e "s|__PROJECT_DIR__|$PROJECT_DIR_XML|g" \
  -e "s|__NODE_BIN__|$NODE_BIN_XML|g" \
  "$TEMPLATE" > "$PLIST"

launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl enable "gui/$(id -u)/com.codex.feishu-bridge"
launchctl kickstart -k "gui/$(id -u)/com.codex.feishu-bridge"

echo "Installed and started: $PLIST"
echo "Check with: curl http://localhost:${PORT:-4370}/health"
