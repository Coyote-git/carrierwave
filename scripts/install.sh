#!/usr/bin/env bash
# CarrierWave 1-line installer (macOS / Linux)
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/Coyote-git/carrierwave/main/scripts/install.sh | bash
set -euo pipefail

REPO_URL="${CARRIER_REPO_URL:-https://github.com/Coyote-git/carrierwave.git}"
INSTALL_DIR="${CARRIER_INSTALL_DIR:-$HOME/.local/share/carrierwave}"
BIN_DIR="${CARRIER_BIN_DIR:-$HOME/.local/bin}"

echo "==> Checking Node.js version (requires >= 22)..."
if ! command -v node >/dev/null 2>&1; then
  echo "Error: node not found. Install Node.js 22+ first (e.g. 'brew install node' or nvm)." >&2
  exit 1
fi
NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Error: Node.js 22+ required (found $(node -v)) for built-in node:sqlite." >&2
  exit 1
fi

echo "==> Installing CarrierWave into $INSTALL_DIR..."
mkdir -p "$(dirname "$INSTALL_DIR")" "$BIN_DIR"
if [ -d "$INSTALL_DIR/.git" ]; then
  git -C "$INSTALL_DIR" pull --ff-only origin main
else
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

echo "==> Building CarrierWave..."
(cd "$INSTALL_DIR" && npm install --no-fund --no-audit && npm run build)
chmod +x "$INSTALL_DIR/server/dist/cli.js"
ln -sf "$INSTALL_DIR/server/dist/cli.js" "$BIN_DIR/carrier"
ln -sf "$INSTALL_DIR/server/dist/cli.js" "$BIN_DIR/carrierwave"

VAULT_DIR="${CARRIER_VAULT:-$HOME/Documents/CarrierWave}"
if [ ! -f "$VAULT_DIR/DIRECTORY.md" ]; then
  echo "==> Initializing CarrierWave vault at $VAULT_DIR..."
  node --no-warnings "$INSTALL_DIR/server/dist/cli.js" init >/dev/null
fi

cat <<EOF

CarrierWave installed cleanly!
  CLI binary: $BIN_DIR/carrier
  Vault path: $VAULT_DIR
  Skill doc:  $INSTALL_DIR/skills/carrierwave/SKILL.md

Try the 3-second sandbox demo (does not touch your vault):
  cd "$INSTALL_DIR" && npm run demo

MCP config snippet (Claude Code / Antigravity / Cursor):
{
  "mcpServers": {
    "carrierwave": {
      "command": "node",
      "args": ["--no-warnings", "$INSTALL_DIR/server/dist/cli.js", "mcp"]
    }
  }
}

Hermes MCP config snippet (~/.hermes/config.yaml):
mcp_servers:
  carrierwave:
    command: $(command -v node)
    args: ["--no-warnings", "$INSTALL_DIR/server/dist/cli.js", "mcp"]
EOF

case ":${PATH}:" in
  *":$BIN_DIR:"*) ;;
  *) echo ""; echo "Note: add $BIN_DIR to your PATH (e.g. export PATH=\"\$HOME/.local/bin:\$PATH\")." ;;
esac
