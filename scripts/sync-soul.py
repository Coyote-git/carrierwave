#!/usr/bin/env python3
"""Sync canonical shared SOUL blocks from Obsidian into local Hermes profiles.

Reads marker-delimited blocks (`<!-- BLOCK:<NAME>:START -->` ... `<!-- BLOCK:<NAME>:END -->`)
from the canonical Obsidian note and updates matching `<!-- SYNC:<NAME>:START -->` ...
`<!-- SYNC:<NAME>:END -->` regions in every local `~/.hermes/profiles/*/SOUL.md`
(and `~/.hermes/SOUL.md` if it opts in with markers).

Zero external dependencies. Idempotent: only rewrites files whose content changed.
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path


def resolve_source_path() -> Path:
    env_src = os.environ.get("CARRIER_SHARED_SOUL") or os.environ.get("TAPESTRY_SHARED_SOUL")
    if env_src:
        return Path(env_src).expanduser()
    for cfg_name in (".carrierwave", ".tapestry"):
        cfg_file = Path.home() / cfg_name / "config.json"
        if cfg_file.exists():
            try:
                cfg = json.loads(cfg_file.read_text(encoding="utf-8"))
                if cfg.get("sharedSoulPath"):
                    return Path(cfg["sharedSoulPath"]).expanduser()
            except Exception:
                pass
    return Path.home() / "Documents/CarrierWave/general/shared-soul.md"


HERMES_HOME = Path(os.environ.get("HERMES_HOME", str(Path.home() / ".hermes")))
SOURCE_PATH = resolve_source_path()

BLOCK_RE = re.compile(
    r"<!--\s*BLOCK:([A-Z0-9_]+):START\s*-->\n(.*?)\n<!--\s*BLOCK:\1:END\s*-->",
    re.S,
)


def load_blocks(source: Path) -> dict[str, str]:
    text = source.read_text(encoding="utf-8")
    blocks: dict[str, str] = {}
    for match in BLOCK_RE.finditer(text):
        blocks[match.group(1)] = match.group(2).strip()
    return blocks


def sync_file(target: Path, blocks: dict[str, str], dry_run: bool = False) -> tuple[bool, list[str]]:
    original = target.read_text(encoding="utf-8")
    updated = original
    synced_names: list[str] = []

    for name, body in blocks.items():
        pattern = re.compile(
            rf"(<!--\s*SYNC:{re.escape(name)}:START\s*-->)\n?.*?\n?(<!--\s*SYNC:{re.escape(name)}:END\s*-->)",
            re.S,
        )
        if pattern.search(updated):
            updated = pattern.sub(lambda m: f"{m.group(1)}\n{body}\n{m.group(2)}", updated)
            synced_names.append(name)

    changed = updated != original
    if changed and not dry_run:
        target.write_text(updated, encoding="utf-8")
    return changed, synced_names


def main() -> int:
    dry_run = "--dry-run" in sys.argv
    quiet = "--quiet" in sys.argv

    if not SOURCE_PATH.exists():
        if not quiet:
            print(f"sync-soul: source not found: {SOURCE_PATH}", file=sys.stderr)
        return 0 if quiet else 1

    blocks = load_blocks(SOURCE_PATH)
    if not blocks:
        if not quiet:
            print(f"sync-soul: no BLOCK markers found in {SOURCE_PATH}", file=sys.stderr)
        return 0 if quiet else 1

    targets: list[Path] = []
    root_soul = HERMES_HOME / "SOUL.md"
    if root_soul.exists():
        targets.append(root_soul)
    profiles_dir = HERMES_HOME / "profiles"
    if profiles_dir.is_dir():
        for p in sorted(profiles_dir.iterdir()):
            soul = p / "SOUL.md"
            if p.is_dir() and soul.exists():
                targets.append(soul)

    updated_count = 0
    for target in targets:
        changed, synced = sync_file(target, blocks, dry_run=dry_run)
        if synced and (changed or not quiet):
            label = "root" if target == root_soul else target.parent.name
            status = "would-update" if (changed and dry_run) else ("updated" if changed else "ok")
            print(f"sync-soul: {label:12s} {status:12s} blocks={','.join(synced)}")
        if changed:
            updated_count += 1

    if not quiet:
        print(f"sync-soul: done ({updated_count} updated from {SOURCE_PATH.name})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
