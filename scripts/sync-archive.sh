#!/usr/bin/env bash
# Offline-safe multi-machine Layer 0 Archive sync for CarrierWave.
#
# Topology (zero duplication because each host writes only to its own subfolder):
#   - MacBook (host=mbp):  pushes mbp/ -> Mini, pulls mini/ <- Mini (over Tailscale)
#   - Mac Mini (host=mini): always-on hub; mirrors full archive -> Unraid NAS when mounted
#   - If Mini or NAS is offline, logs a note and exits 0 (catches up on next run).
set -euo pipefail

ARCHIVE_DIR="${CARRIER_ARCHIVE:-${TAPESTRY_ARCHIVE:-$HOME/CarrierWaveRaw}}"
HOST_ID="${CARRIER_HOST:-${TAPESTRY_HOST:-}}"
if [[ -z "$HOST_ID" ]]; then
  H="$(hostname | tr '[:upper:]' '[:lower:]')"
  if [[ "$H" == *mini* ]]; then
    HOST_ID="mini"
  elif [[ "$H" == *macbook* ]]; then
    HOST_ID="mbp"
  else
    HOST_ID="${H%%.*}"
  fi
fi

MINI_TARGET="${CARRIER_MINI_SYNC:-${TAPESTRY_MINI_SYNC:-mini:~/CarrierWaveRaw}}"
NAS_DIR="${CARRIER_NAS_ARCHIVE:-${TAPESTRY_NAS_ARCHIVE:-/Volumes/FAST/CarrierWaveRaw}}"

mkdir -p "$ARCHIVE_DIR/$HOST_ID"

echo "[carrier-sync] host=$HOST_ID archive=$ARCHIVE_DIR"

# 1. If running on a satellite machine (e.g. MacBook), sync with Mini hub over Tailscale
if [[ "$HOST_ID" != "mini" ]]; then
  if ssh -o BatchMode=yes -o ConnectTimeout=4 "${MINI_TARGET%%:*}" "mkdir -p ~/CarrierWaveRaw/$HOST_ID ~/CarrierWaveRaw/mini" 2>/dev/null; then
    echo "[carrier-sync] pushing $HOST_ID/ -> Mini..."
    rsync -az "$ARCHIVE_DIR/$HOST_ID/" "${MINI_TARGET}/$HOST_ID/"
    echo "[carrier-sync] pulling mini/ <- Mini..."
    mkdir -p "$ARCHIVE_DIR/mini"
    rsync -az "${MINI_TARGET}/mini/" "$ARCHIVE_DIR/mini/"
  else
    echo "[carrier-sync] Mini unreachable right now — skipping hub sync (will catch up later)."
  fi
fi

# 2. Mirror full archive -> NAS (runs on Mini hub, or on any host when CARRIER_FORCE_NAS=1)
NAS_PARENT="$(dirname "$NAS_DIR")"
if [[ "$HOST_ID" == "mini" || "${CARRIER_FORCE_NAS:-${TAPESTRY_FORCE_NAS:-0}}" == "1" ]]; then
  if [[ -d "$NAS_PARENT" && -w "$NAS_PARENT" ]]; then
    mkdir -p "$NAS_DIR"
    echo "[carrier-sync] mirroring archive -> NAS ($NAS_DIR)..."
    rsync -az "$ARCHIVE_DIR/" "$NAS_DIR/"
  else
    echo "[carrier-sync] NAS not mounted/writable at $NAS_PARENT — skipping NAS mirror (offline-safe)."
  fi
fi

# 3. Keep local Hermes profile SOULs synced with canonical Shared — How to Think.md (best-effort)
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [[ -x "$SCRIPT_DIR/sync-soul.py" ]]; then
  python3 "$SCRIPT_DIR/sync-soul.py" --quiet || true
fi

echo "[carrier-sync] done."
