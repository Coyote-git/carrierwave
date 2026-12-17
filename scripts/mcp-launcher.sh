#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DIST_CLI="$REPO_ROOT/server/dist/cli.js"

# Auto-build once on first launch when installed directly from git (e.g. Claude Code plugin).
# Redirect all build output to stderr so stdout stays clean for stdio JSON-RPC MCP traffic.
if [ ! -f "$DIST_CLI" ]; then
  (
    cd "$REPO_ROOT"
    if [ ! -d "$REPO_ROOT/node_modules" ]; then
      npm install --no-audit --no-fund --silent >&2
    fi
    npm run build --silent >&2
  )
fi

exec node --no-warnings "$DIST_CLI" mcp "$@"
