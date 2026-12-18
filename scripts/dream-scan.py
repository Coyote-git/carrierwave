#!/usr/bin/env python3
"""CarrierWave Stage 1 Dreaming Pre-Filter (deterministic, 0 LLM tokens).

Scans newly appended Layer 0 Archive JSONL turns across ~/CarrierWaveRaw/{mini,mbp}/,
filters out boilerplate/code noise and routine daily food/water check-ins, and emits
high-signal candidate windows (default +-2 turns around trigger/directive hits) with
exact `archive://<relPath>#L<line>` provenance pointers for Stage 2 LLM review.

Also provides a bounded context expander so the Stage 2 reviewer can inspect beyond
+-2 turns (hard-capped at +-12 turns = 25 turns max) when a snippet needs more context:

  dream-scan.py                    # Scan new turns since watermark (prints NO_CANDIDATES if none)
  dream-scan.py --since 2026-12-06 # Read-only historical scan since YYYY-MM-DD (no watermark mutation)
  dream-scan.py --since-hours 48   # Dry-run scan over last 48h without mutating watermarks
  dream-scan.py --commit           # Advance watermarks to the last staged scan snapshot
  dream-scan.py --context <relPath> <line> [--radius 12]
                                 # Expand surrounding turns around an archive line (max radius 12)
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import sys
from pathlib import Path


def _prefer(primary: Path, legacy: Path) -> Path:
    return primary if primary.exists() or not legacy.exists() else legacy


ARCHIVE_ROOT = Path(
    os.environ.get("CARRIER_ARCHIVE")
    or os.environ.get("TAPESTRY_ARCHIVE")
    or str(_prefer(Path.home() / "CarrierWaveRaw", Path.home() / "TapestryRaw"))
)
_CFG_DIR = _prefer(Path.home() / ".carrierwave", Path.home() / ".tapestry")
STATE_PATH = Path(
    os.environ.get("CARRIER_DREAM_STATE")
    or os.environ.get("TAPESTRY_DREAM_STATE")
    or str(_CFG_DIR / "dream-state.json")
)
STAGED_PATH = Path(
    os.environ.get("CARRIER_DREAM_STAGED")
    or os.environ.get("TAPESTRY_DREAM_STAGED")
    or str(_CFG_DIR / "dream-staged.json")
)

MAX_RADIUS = 12  # hard cap: +-12 turns (25 turns max) per context expansion
DEFAULT_RADIUS = 2
MAX_TURN_CHARS = 700

# Explicit high-precision triggers (always high priority)
EXPLICIT_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("lesson-learned", re.compile(r"\blessons?\s+learned\b", re.I)),
    ("how-we-work", re.compile(r"\bhow\s+we\s+work\b", re.I)),
    ("standing-rule", re.compile(r"\b(?:new\s+rule|the\s+rule\s+is|rule:|from\s+now\s+on|going\s+forward|from\s+here\s+on|non-?negotiable|hard\s+constraint)\b", re.I)),
    ("update-instructions", re.compile(r"\bupdate\s+(?:our\s+|your\s+|the\s+)?(?:rules?|soul|instructions?|prompts?|how\s+we\s+work|carrierwave|carrier|tapestry)\b", re.I)),
    ("explicit-remember", re.compile(r"\b(?:remember\s+(?:that|to)|note\s+to\s+self|never\s+again)\b", re.I)),
]

# Directive 'do not' and 'do' permutations + decisions/pivots
DIRECTIVE_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    (
        "do-not-directive",
        re.compile(
            r"\b(?:do\s+not|don['’]t|dont|never|stop|avoid|quit|no\s+longer)\s+"
            r"(?:ever\s+|just\s+|automatically\s+|silently\s+)?"
            r"(?:use|do|put|write|log|run|send|add|keep|store|save|touch|mix|assume|"
            r"suggest|recommend|warn|mention|push|auto|try|make|treat|let|allow|pollute|duplicate|overwrite|invent|skip|guess)\b",
            re.I,
        ),
    ),
    (
        "do-directive",
        re.compile(
            r"\b(?:always|make\s+sure|be\s+sure|please\s+always|"
            r"do\s+(?:use|put|write|log|keep|store|save|check|verify|include|prefer|default|route|split|track|tag|pin|ask|confirm))\b",
            re.I,
        ),
    ),
    (
        "decision-pivot",
        re.compile(
            r"\b(?:decided\s+to|we['’]re\s+switching|we\s+are\s+switching|switching\s+to|"
            r"moved\s+to|moving\s+to|settled\s+on|standardize\s+on|new\s+default|"
            r"let['’]s\s+(?:lock|switch|standardize|keep|route|store|use))\b",
            re.I,
        ),
    ),
]

# Routine daily food/water/check-in noise to ignore unless an explicit trigger fires
ROUTINE_NOISE_RE = re.compile(
    r"^(?:food\s+log:|logged|got\s+it|thanks|thank\s+you|ok(?:ay)?\.?$|yes\.?$|no\.?$|sounds\s+good|great\s+thank)",
    re.I,
)
# Skip meta-turns about the dreaming scanner itself, cron reminders, or injected skill preambles
SELF_NOISE_RE = re.compile(
    r"(?:CONTEXT\s+COMPACTION|carrier-dream-scan|tapestry-dream-scan|DREAM_DIGEST\.md|NO_CANDIDATES|"
    r"\[IMPORTANT:\s+The\s+user\s+has\s+invoked\s+the\s+\")",
    re.I,
)

# Strip Hermes gateway/clock wrapper boilerplate before scanning for directives
GATEWAY_WRAPPER_RE = re.compile(
    r"Gateway\s+message\s+origin\s*\(JSON\s+data[^)]*\):\s*\{[^}]*\}\s*(?:Do\s+not\s+guess\s+a\s+reply\s+destination[^.\n]*\.?)?",
    re.I,
)
CLOCK_WRAPPER_RE = re.compile(r"\[CLOCK[^\]]*\]\s*", re.I)


def strip_wrappers(text: str) -> str:
    t = GATEWAY_WRAPPER_RE.sub("", text or "")
    t = CLOCK_WRAPPER_RE.sub("", t)
    return t.strip()


def load_state() -> dict:
    if STATE_PATH.exists():
        try:
            return json.loads(STATE_PATH.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"version": 1, "updatedAt": None, "fileLineWatermarks": {}}


def save_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def clean_snippet(text: str, limit: int = MAX_TURN_CHARS) -> str:
    # Strip gateway/clock wrappers and collapse fenced code blocks
    cleaned = strip_wrappers(text or "")
    cleaned = re.sub(r"```[\s\S]*?```", "[code block omitted]", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) > limit:
        return cleaned[:limit].rstrip() + "…"
    return cleaned


def match_triggers(turn: dict) -> list[str]:
    role = (turn.get("role") or "").lower()
    if role != "user":
        return []
    raw_text = (turn.get("text") or "").strip()
    if not raw_text or SELF_NOISE_RE.search(raw_text):
        return []
    text = strip_wrappers(raw_text)
    if len(text) < 20:
        return []

    # Strip code blocks before matching so code comments/prompts don't false-trigger
    prose = re.sub(r"```[\s\S]*?```", " ", text)
    hits: list[str] = []
    for name, pat in EXPLICIT_PATTERNS:
        if pat.search(prose):
            hits.append(name)

    if not hits and ROUTINE_NOISE_RE.search(prose):
        return []

    for name, pat in DIRECTIVE_PATTERNS:
        if pat.search(prose):
            hits.append(name)

    return hits


def read_jsonl(path: Path) -> list[dict]:
    out: list[dict] = []
    for raw in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        if not raw.strip():
            continue
        try:
            out.append(json.loads(raw))
        except Exception:
            out.append({"role": "unknown", "text": "", "ts": ""})
    return out


def cmd_context(rel_path: str, line_no: int, radius: int) -> int:
    radius = max(1, min(radius, MAX_RADIUS))
    target = (ARCHIVE_ROOT / rel_path).resolve()
    try:
        target.relative_to(ARCHIVE_ROOT.resolve())
    except ValueError:
        print(f"ERROR: path outside archive root: {rel_path}", file=sys.stderr)
        return 2
    if not target.exists():
        print(f"ERROR: archive file not found: {rel_path}", file=sys.stderr)
        return 2

    turns = read_jsonl(target)
    total = len(turns)
    idx = max(0, min(line_no - 1, total - 1))
    start = max(0, idx - radius)
    end = min(total, idx + radius + 1)

    print(f"ARCHIVE CONTEXT: archive://{rel_path}#L{start + 1}-L{end} (center L{line_no} / {total} total lines, radius={radius})")
    for i in range(start, end):
        t = turns[i]
        marker = ">>>" if i == idx else "   "
        ts = (t.get("ts") or "")[:19]
        role = t.get("role") or "?"
        part = t.get("partition") or "general"
        txt = clean_snippet(t.get("text") or "", limit=1000)
        print(f"{marker} L{i + 1} [{ts}] ({role} | {part}): {txt}")
    return 0


def cmd_commit() -> int:
    if not STAGED_PATH.exists():
        print("dream-scan: nothing staged to commit")
        return 0
    staged = json.loads(STAGED_PATH.read_text(encoding="utf-8"))
    state = load_state()
    wm = state.setdefault("fileLineWatermarks", {})
    for rel, line_count in staged.get("watermarks", {}).items():
        if line_count > wm.get(rel, 0):
            wm[rel] = line_count
    state["updatedAt"] = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    save_json(STATE_PATH, state)
    STAGED_PATH.unlink(missing_ok=True)
    print(f"dream-scan: committed {len(staged.get('watermarks', {}))} file watermarks")
    return 0


def cmd_scan(
    since_hours: float | None,
    since_date: str | None,
    radius: int,
    seed_only: bool,
) -> int:
    radius = max(1, min(radius, MAX_RADIUS))
    state = load_state()
    wm = state.get("fileLineWatermarks", {})
    dry_run = since_hours is not None or since_date is not None
    cutoff_iso = None
    if since_date is not None:
        cutoff_iso = since_date.strip()
    elif since_hours is not None:
        cutoff_iso = (
            datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=since_hours)
        ).strftime("%Y-%m-%dT%H:%M:%SZ")

    staged_watermarks: dict[str, int] = {}
    candidates: list[dict] = []

    if not ARCHIVE_ROOT.exists():
        print("NO_CANDIDATES")
        return 0

    for p in sorted(ARCHIVE_ROOT.rglob("*.jsonl")):
        rel = p.relative_to(ARCHIVE_ROOT).as_posix()
        turns = read_jsonl(p)
        total = len(turns)
        if total == 0:
            continue
        staged_watermarks[rel] = total

        if seed_only:
            continue

        start_idx = 0 if dry_run else wm.get(rel, 0)
        if start_idx >= total:
            continue

        # Find matching user turns in the new slice
        hit_indices: list[tuple[int, list[str]]] = []
        for i in range(start_idx, total):
            t = turns[i]
            if cutoff_iso and (t.get("ts") or "") < cutoff_iso:
                continue
            tags = match_triggers(t)
            if tags:
                hit_indices.append((i, tags))

        if not hit_indices:
            continue

        # Merge overlapping windows within the same file
        windows: list[dict] = []
        for idx, tags in hit_indices:
            w_start = max(0, idx - radius)
            w_end = min(total, idx + radius + 1)
            if windows and w_start <= windows[-1]["end"]:
                windows[-1]["end"] = max(windows[-1]["end"], w_end)
                windows[-1]["hits"].append((idx + 1, tags))
            else:
                windows.append({"start": w_start, "end": w_end, "hits": [(idx + 1, tags)]})

        for w in windows:
            first_hit_line = w["hits"][0][0]
            all_tags = sorted({tag for _, tlist in w["hits"] for tag in tlist})
            hit_turn = turns[first_hit_line - 1]
            # Priority score: explicit triggers rank above generic directives
            explicit_names = {n for n, _ in EXPLICIT_PATTERNS}
            score = sum(3 if t in explicit_names else 1 for t in all_tags)
            candidates.append({
                "score": score,
                "ts": hit_turn.get("ts") or "",
                "relPath": rel,
                "totalLines": total,
                "partition": hit_turn.get("partition") or "general",
                "channelHint": hit_turn.get("channelHint"),
                "source": hit_turn.get("source") or "?",
                "host": hit_turn.get("host") or "?",
                "hitLines": [ln for ln, _ in w["hits"]],
                "tags": all_tags,
                "startLine": w["start"] + 1,
                "endLine": w["end"],
                "turns": [
                    {
                        "line": i + 1,
                        "ts": (turns[i].get("ts") or "")[:19],
                        "role": turns[i].get("role") or "?",
                        "text": clean_snippet(turns[i].get("text") or ""),
                    }
                    for i in range(w["start"], w["end"])
                ],
            })

    if seed_only:
        state["fileLineWatermarks"] = staged_watermarks
        state["updatedAt"] = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        save_json(STATE_PATH, state)
        print(f"dream-scan: seeded watermarks for {len(staged_watermarks)} archive files")
        return 0

    if not dry_run:
        save_json(STAGED_PATH, {"watermarks": staged_watermarks})

    if not candidates:
        print("NO_CANDIDATES")
        return 0

    # Sort highest-signal first, then chronological (no per-night cap)
    candidates.sort(key=lambda c: (-c["score"], c["ts"]))
    selected = candidates

    # Output stable deterministic text (no current-time header so --monitor-script hashes cleanly!)
    print(f"CARRIERWAVE DREAM CANDIDATES: {len(selected)} windows")
    print("Expand any window up to +-12 turns via: python3 ~/.hermes/scripts/carrier-dream-scan.py --context <relPath> <line> --radius 12")
    print()
    for n, c in enumerate(selected, 1):
        primary_line = c["hitLines"][0]
        ref = f"archive://{c['relPath']}#L{primary_line}"
        hint = f" hint={c['channelHint']}" if c["channelHint"] else ""
        print(
            f"--- CANDIDATE {n} | {ref} | {c['host']}/{c['source']} | partition={c['partition']}{hint} "
            f"| tags={','.join(c['tags'])} | window=L{c['startLine']}-L{c['endLine']}/{c['totalLines']} ---"
        )
        hit_set = set(c["hitLines"])
        for t in c["turns"]:
            mark = ">>>" if t["line"] in hit_set else "   "
            print(f"{mark} L{t['line']} [{t['ts']}] ({t['role']}): {t['text']}")
        print()
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="CarrierWave Stage 1 Dreaming Pre-Filter")
    ap.add_argument("--since", type=str, default=None, help="Read-only historical scan since YYYY-MM-DD (does not mutate watermarks)")
    ap.add_argument("--since-hours", type=float, default=None, help="Dry-run scan over last N hours (ignores watermarks)")
    ap.add_argument("--radius", type=int, default=DEFAULT_RADIUS, help=f"Context turns before/after (default {DEFAULT_RADIUS}, max {MAX_RADIUS})")
    ap.add_argument("--seed", action="store_true", help="Seed watermarks to current archive EOF without emitting candidates")
    ap.add_argument("--commit", action="store_true", help="Commit staged watermarks from last scan")
    ap.add_argument("--context", nargs=2, metavar=("REL_PATH", "LINE"), help="Expand context around an archive file line")
    args = ap.parse_args()

    if args.context:
        return cmd_context(args.context[0], int(args.context[1]), args.radius)
    if args.commit:
        return cmd_commit()
    return cmd_scan(args.since_hours, args.since, args.radius, args.seed)


if __name__ == "__main__":
    raise SystemExit(main())
