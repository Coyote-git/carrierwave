#!/usr/bin/env bash
# Install a macOS LaunchAgent that runs crash-safe `carrier ingest` + `sync-archive.sh`
# every 10 minutes so fast shutdowns, window closes, or connection drops never lose raw logs.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node)}"
PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST_PATH="$PLIST_DIR/com.carrierwave.ingest.plist"
LOG_DIR="$HOME/.carrierwave/logs"
NAS_ENV=""
if [[ -n "${CARRIER_NAS_ARCHIVE:-}" ]]; then
  NAS_ENV="export CARRIER_NAS_ARCHIVE=\"$CARRIER_NAS_ARCHIVE\"; "
fi

mkdir -p "$PLIST_DIR" "$LOG_DIR"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.carrierwave.ingest</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>-lc</string>
    <string>export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:\$PATH"; ${NAS_ENV}cd "$REPO_ROOT" &amp;&amp; "$NODE_BIN" --no-warnings server/dist/cli.js ingest &amp;&amp; "$REPO_ROOT/scripts/sync-archive.sh"</string>
  </array>
  <key>StartInterval</key>
  <integer>600</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/ingest.out.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/ingest.err.log</string>
</dict>
</plist>
EOF

echo "Wrote $PLIST_PATH"
echo "To activate: launchctl unload \"$PLIST_PATH\" 2>/dev/null || true; launchctl load -w \"$PLIST_PATH\""
