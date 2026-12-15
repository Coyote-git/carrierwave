---
name: carrierwave
description: >
  CarrierWave (v3) personal memory architecture (Directory -> open <channel> -> search Archive/Logs/Signals ->
  capture provisional / lock verified -> align). Use when managing durable personal state, projects,
  health, career, or life channels via CarrierWave MCP tools (`carrier_*`) or CLI (`carrier`).
version: 3.1.0
---

# CarrierWave (Signals & Projections Memory Skill)

Vault markdown (`~/Documents/CarrierWave`) is the human-readable state; Layer 0 Archive (`~/CarrierWaveRaw`) holds immutable raw transcripts. Use the `carrier_*` MCP tools (or CLI `node --no-warnings /path/to/carrierwave/server/dist/cli.js <cmd>`).

## Vocabulary

| Term | Role | Location |
|---|---|---|
| **Directory** | Tier 0 always-on map (general profile + active channel list) | `DIRECTORY.md` |
| **Channel** | Flat 1-level isolated topic workspace | `channels/<id>/` |
| **Partition** | Hard isolation boundary (e.g. `alex`, `sam`, `project-a`) | Frontmatter on channel & signals |
| **Projection** | Single auto-compiled hot view (rules, Needs Review, locked signals, log tails, checkpoints) | `channels/<id>/projection.md` |
| **Signal** | Atomic `fact | decision | hypothesis | constraint` with `sourceRef` | `channels/<id>/signals/*.md` |
| **Log** | Append-only time-series table (workouts, weight, vitals, doses, events) | `channels/<id>/logs/*.md` |
| **Lock / Capture** | `lock` = verified (`status: locked`); `capture` = auto-landed (`status: provisional`) | CLI / MCP verbs |
| **Relay** | Explicit cross-channel reference (never silent cross-partition bleed) | `relays:` in `channel.md` |
| **Archive** | Crash-safe immutable raw transcripts (outside Obsidian Sync) | `~/CarrierWaveRaw/<host>/...` |

## Progressive Disclosure Loop

1. **Orient (Tier 0):** Call `carrier_directory` first to inspect `DIRECTORY.md` (general profile + active channels grouped by category).
2. **Open (+1 layer) & expand on demand:** Infer the relevant channel and call `carrier_open` with `channel: "<slug>"`. Never cross partitions (`person-a` != `person-b` != projects). Long signals (>240 chars, unless `pin: true`) render as headline + `→ signals/<id>.md` and older checkpoints roll into logarithmic eras (`→ expand: checkpoints/...`); read those full files under the vault's `channels/<slug>/` whenever relevant to the active question rather than guessing from the headline alone.
3. **In-chat review:** If `projection.md` has a **Needs Review** block (`provisional` signals or expired `reviewBy`), ask the user in 1–2 lines to confirm (`carrier_lock`) or tweak.
4. **Search on demand:** Call `carrier_search` scoped to `partition` across Signals, Logs, Checkpoints, and Layer 0 Archive.
5. **Write cleanly (storage boundary):**
   - **High-frequency intraday scratch logs** (individual meals, daily habit checkmarks) → daily notes (do not spam CarrierWave logs with intraday rows).
   - **Cross-day numeric/event trends** (`weight`, `vitals`, `workouts`, `prs`, `doses`, `events`) → `carrier_log` (last 5 rows auto-project into `projection.md` as the live "most current" view — never create daily Signals for these).
   - **Standing baselines, stacks, targets, protocols, & durable decisions** → `carrier_lock` (explicit confirmation) or `carrier_capture` (`status: provisional` before compaction / idle). When the user explicitly calls out `Lesson learned:`, `How we work:`, `Rule:`, or a standing `do` / `do not` preference, capture it live with `sourceRef` (use `archive://<relPath>#L<line>` when extracting from raw archive).
   - **Dream Digest review:** Overnight dreaming writes pending provisional candidates to `DREAM_DIGEST.md`; when the user asks to review dream items, open `DREAM_DIGEST.md` and confirm (`carrier_lock`) or discard (`carrier_reject`) each one.
   - Completed chapters / expired plans → `carrier_close`.
6. **Never hand-edit `DIRECTORY.md` or `projection.md`** — every write verb runs `carrier_align` automatically.
7. **Subagents are read-only on CarrierWave:** subagents may read (`carrier_directory`, `carrier_open`, `carrier_search`) freely, but must never call `carrier_log`/`capture`/`lock`/`close`/`reject` — return findings to the parent session.
