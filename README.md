# CarrierWave (`carrierwave` v3)

**Files-first personal memory architecture: immutable raw Archive + append-only Logs + atomic Signals + deterministic Projections.**

Chat is not the system of record. CarrierWave splits memory into four clean layers over plain Obsidian-compatible Markdown and a zero-dependency local SQLite FTS5 index, usable from any harness via CLI (`carrier`) or built-in stdio MCP (`carrier_*` — Hermes, Claude Code, Codex, Antigravity CLI, Cursor, or custom agents).

> **Interactive Overview:** [carrierwave.coyotes.cloud](https://carrierwave.coyotes.cloud) · **Glama MCP Listing:** [glama.ai/mcp/servers/Coyote-git/carrierwave](https://glama.ai/mcp/servers/Coyote-git/carrierwave) · **MIT Licensed** — free for personal and commercial use. See [LICENSE](./LICENSE).

[![CarrierWave MCP server](https://glama.ai/mcp/servers/Coyote-git/carrierwave/badges/score.svg)](https://glama.ai/mcp/servers/Coyote-git/carrierwave)

![CarrierWave split view: Obsidian compiled projection.md on the left and derived SQLite MCP queries on the right](./docs/preview.svg)

---

## Try It in 3 Seconds (Zero-Touch Sandbox Demo)

Requires **Node.js 22+** (zero runtime npm dependencies — uses built-in `node:sqlite`).

```bash
git clone https://github.com/Coyote-git/carrierwave.git
cd carrierwave
npm install && npm run build
npm run demo    # spins up an isolated /tmp sandbox vault, runs open/check/query-log/search, cleans up
npm run bench   # runs the 25-case deterministic memory eval (Raw FTS5 vs CarrierWave)
```

Or install globally in one line (macOS / Linux):

```bash
curl -fsSL https://raw.githubusercontent.com/Coyote-git/carrierwave/main/scripts/install.sh | bash
```

---

## Architecture (Four Layers)

```
Layer 3 — Projections (Auto-compiled, hot, budgeted — never hand-edited)
  DIRECTORY.md                     Tier 0 always-on map (~500 tokens: profile + flat channel router)
  channels/<id>/projection.md      Single compiled view per channel:
                                     - Live budget meter (chars / 24,000 + pinned count)
                                     - Needs Review banner (provisional + expired reviewBy)
                                     - Composed rules & channel notes
                                     - Locked Signals (short/pinned verbatim; >240 chars click-to-expand -> signals/<id>.md)
                                     - Layer 1 Log tails (last 5 rows hot, or 1-line pointer when projectRows: 0)
                                     - Zero-loss logarithmic Checkpoint timeline (latest 4 + older era rollups)

Layer 2 — Signals & Checkpoints (Atomic state with provenance)
  channels/<id>/signals/*.md       Atomic fact | decision | hypothesis | constraint
                                   (status: locked | provisional | superseded | closed | rejected; optional effectiveDate, summary & pin)
  channels/<id>/checkpoints/*.md   Immutable sitting summaries pointing to Layer 0 Archive (optional _eras.md cache)

Layer 1 — Logs (Append-only time-series tables)
  channels/<id>/logs/*.md          Structured cross-day metrics (workouts, PRs, weight, vitals, doses, labs, telemetry)

Layer 0 — Archive (Crash-safe immutable raw transcripts, outside Obsidian Sync)
  ~/CarrierWaveRaw/<host>/<source>/  Watermark-ingested JSONL (Hermes profiles, iMessage, Telegram, Claude Code, AGY)
  ~/.carrierwave/index.db            Derived SQLite FTS5 + date-range + typed log_rows index (Node 22 node:sqlite; 100% rebuildable)
```

---

## Core Design Principles

1. **LLM owns judgment; deterministic code owns bookkeeping.** Agents decide *what* changed and write atomic Signals (with optional bi-temporal `effectiveDate`); the deterministic engine validates keys, links `supersedes` ↔ `supersededBy`, catches Jaccard near-duplicates (`NEAR_DUPLICATE_SIGNAL`), inbox topic clusters ready for promotion (`INBOX_SPLIT_CANDIDATE`), partition leaks, expired `reviewBy` dates, 90-day stale unreviewed decisions/hypotheses (`STALE_UNREVIEWED_SIGNAL`), keyword conflicts, and oversized projections (`PROJECTION_OVERSIZED` >24k chars), compiles `projection.md` (with a live char budget meter) + `DIRECTORY.md`, and rebuilds the SQLite FTS5 + `log_rows` index.
2. **Progressive disclosure + click-to-expand:** Load Tier 0 (`DIRECTORY.md`) → infer topic → `open <channel>` (+1 layer) → read full `signals/<id>.md`, `checkpoints/...`, or `search` Archive/Logs on demand. Long signals (>240 chars, unless `pin: true`) collapse to a 1-line headline + `→ signals/<id>.md` in `projection.md`, keeping hot projections comfortably below ~30k-char harness truncation limits with zero data loss.
3. **Zero-loss logarithmic checkpoint eras:** Raw checkpoint files stay untouched on disk forever. `projection.md` renders the latest 4 checkpoints individually and rolls older months into logarithmic era buckets (newest 2 older months as 1-month eras, older months merged into power-of-two multi-month eras) with exact `→ expand: checkpoints/<first>.md .. <last>.md` pointers.
4. **Provisional auto-capture + conversational lock:** Pre-compaction, idle sweeps, or overnight dreaming land Signals as `status: provisional`, surfaced in a **Needs Review** banner (and `DREAM_DIGEST.md`) until confirmed (`lock`) or dismissed (`reject`).
5. **Hard partition isolation + code-enforced MCP scoping:** People and projects never blend silently. Cross-channel links require explicit `relays`. Separate profiles (e.g. household members) can be locked down at the MCP server layer via `CARRIER_ALLOWED_CHANNELS` and `CARRIER_WRITE_CHANNELS`.
6. **Subagents are read-only:** Subagents may read (`directory`, `open`, `search`) freely and return findings to the parent session instead of calling write tools.
7. **Zero runtime npm dependencies:** Built on Node 22 (`node:sqlite` + FTS5) with a built-in stdio JSON-RPC 2.0 MCP server.

---

## 60-Second Vault Setup

> [!IMPORTANT]
> **macOS folder placement (avoid `~/Documents`, `~/Desktop`, `~/Downloads`):** Put your CarrierWave vault directly under your home folder at **`~/CarrierWave`** (the default for new installs; existing `~/Documents/CarrierWave` vaults still auto-detect). macOS TCC protects `~/Documents`, `~/Desktop`, and `~/Downloads` and silently revokes access with `EPERM` errors whenever adhoc-signed terminals, multiplexers (e.g. `herdr`/Moshi), or agent binaries update. Putting the vault at `~/CarrierWave` avoids macOS TCC lockouts permanently — Obsidian Sync works identically with any folder path. Run `carrier doctor` anytime to actively test read/write access.

```bash
# Initialize a fresh vault at ~/CarrierWave
npm run cli -- init
npm run cli -- channel-new --title "Acme App" --domain projects --partition acme-app
npm run cli -- lock acme-app \
  --key acme-app/cache/window-ms \
  --kind decision \
  --body "Cache window locked at 64ms for consistent frame pacing." \
  --source "chat://design-session"
npm run cli -- open acme-app
```

---

## Benchmarks

### 1. Public `LongMemEval_S` Retrieval Recall (470 questions, zero-LLM)

Evaluates CarrierWave's **Layer 0 Archive + SQLite FTS5 `searchIndex()` alone** against all 470 answerable questions of the official [`xiaowu0162/longmemeval-cleaned`](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) (`LongMemEval_S`) dataset, passing each **unmodified raw question** directly into `searchIndex()` (zero harness keyword rewriting, zero embeddings, zero LLM calls, 72.7s total on Apple Silicon):

| Official Category | N | Hit@5 | Hit@10 | Hit@20 | All-Sessions@10 | All-Sessions@20 | MRR |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `knowledge-update` | 72 | 100.0% | **100.0%** | 100.0% | 98.6% | 98.6% | 0.99 |
| `single-session-assistant` | 56 | 98.2% | **100.0%** | 100.0% | 100.0% | 100.0% | 0.95 |
| `multi-session` | 121 | 97.5% | **99.2%** | 100.0% | 84.3% | 92.6% | 0.87 |
| `single-session-user` | 64 | 96.9% | **96.9%** | 98.4% | 96.9% | 98.4% | 0.92 |
| `temporal-reasoning` | 127 | 89.8% | **94.5%** | 99.2% | 85.0% | 94.5% | 0.80 |
| `single-session-preference` | 30 | 63.3% | **76.7%** | 93.3% | 76.7% | 93.3% | 0.39 |
| **Overall (Raw-Q, unmodified)** | **470** | **93.6%** | **96.4%** | **99.1%** | **89.8%** | **95.7%** | **0.86** |

> **Scope note (being transparent):** This measures **session retrieval recall** (not end-to-end LLM-judged QA accuracy) and **only exercises Layer 0 cold archive search** — completely without CarrierWave's compiled `projection.md`, locked Signals, or Layer 1 `log_rows` SQL. Notice that `single-session-preference` is the weakest lexical-only category (`76.7% Hit@10`, `0.39 MRR`), which is specifically why CarrierWave compiles standing preferences and constraints into pre-loaded `projection.md` in live usage. Reproduce locally: `node --no-warnings benchmarks/longmemeval.mjs --limit 500`.

### 2. Why Not Just Raw SQL / FTS5 Over Transcripts? (`npm run bench` — 25-Case Synthetic Micro-Eval)

Standard retrieval benchmarks test *known-target lookup*. Daily life with a persistent agent also requires **ambient constraint recall** (remembering allergies, freezes, or rules *before* you know to search), **current truth over noisy revisions**, **hard partition isolation**, and **structured telemetry math**.

Run `npm run bench` (25-case synthetic micro-eval, zero LLM calls, ~0.5 ms median latency):

| Category (5 cases each) | Raw Transcript FTS5 | CarrierWave |
| --- | :---: | :---: |
| A. Ambient Constraints (keyword absent from prompt) | 0 / 5 | **5 / 5** |
| B. Current Truth (superseding old revisions cleanly) | 0 / 5 | **5 / 5** |
| C. Hard Partition Isolation (0 cross-person bleed) | 0 / 5 | **5 / 5** |
| D. Cold SQL Math & Bi-Temporal `effectiveDate` | 0 / 5 | **5 / 5** |
| E. Known-Target Verbatim Lookup (parity check) | **5 / 5** | **5 / 5** |
| **Total (25 cases)** | **5 / 25** | **25 / 25** |

**Honest tradeoffs:** raw transcript FTS5 costs `0` upfront context tokens and needs zero grooming. CarrierWave trades ~600–5,000 tokens of pre-loaded `projection.md` context and light periodic curation (assisted by `carrier check` + optional nightly dreaming) for deterministic hot-state recall, human auditability in Obsidian, and airtight partition boundaries — while keeping raw Layer 0 transcripts + SQLite FTS5 right underneath so cold retrieval stays at 96.4% Hit@10 / 99.1% Hit@20.

---

## Designing Your Vault (Domains, Channels & Partitions)

CarrierWave keeps storage **flat on disk** (`channels/<id>/`) and groups channels visually by `domain` inside `DIRECTORY.md`:

- **Domains** are broad category lanes (`health`, `projects`, `career`, `writing`, `inbox`, or any custom slug you pass to `--domain`). Optionally add `domains/<domain>.md` for shared domain reasoning/lenses that apply to every channel in that lane.
- **Channels** are 1-level isolated workspaces (`channels/<id>/`) — one per person, active project, or ongoing focus area. Each gets its own compiled `projection.md`, atomic `signals/`, append-only `logs/`, and `checkpoints/`.
- **Partitions** are hard isolation boundaries enforced in `projection.md`, `carrier search`, and `carrier check`:
  - Give **each person** their own partition (e.g. `alex-health` → `partition: alex`, `sam-health` → `partition: sam`).
  - Give **each distinct project** its own partition (e.g. `acme-app` → `partition: acme-app`).
  - Use `relays: ["general/household"]` in `channel.md` whenever two partitions intentionally share a common reference doc without blending signals.
- **General Profile & Rules:** edit `general/profile.md` (3–5 bullet high-level life/machine pointers that always project into Tier 0 `DIRECTORY.md`) and optionally add standing rule atoms under `general/rules/*.md`.

### Agent-Guided Onboarding (Recommended)

Once you wire up the MCP server below and load [`skills/carrierwave/SKILL.md`](./skills/carrierwave/SKILL.md), you don't have to hand-craft folders — just ask your agent:

> *"Set up my CarrierWave vault — interview me to design my profile, domains, channels, partitions, and routing config."*

The skill includes a 5-step onboarding interview that scaffolds `general/profile.md`, optional `domains/<domain>.md` files, your initial channels via `carrier_channel_new`, local `~/.carrierwave/config.json` routing, and runs `carrier_align` + `carrier_check` to verify.

### Optional: Persistent Agent Self-Channel (`agent-self`)

Static persona prompts (`SOUL.md`, `GEMINI.md`, `CLAUDE.md`) keep an agent's voice consistent, but don't give it room to evolve judgment across weeks. CarrierWave supports a dedicated self-channel (`channel: agent-self`, `domain: agent`, `partition: agent`) shared across one or more agent surfaces without adding a second memory store:

```bash
npm run cli -- channel-new \
  --id agent-self \
  --title "Agent Self" \
  --domain agent \
  --partition agent \
  --summary "Agent working stances, open tensions, and pushback calibration (agent-locked, human-visible)"
```

Recommended operating contract (add as a rule atom under `general/rules/agent-self-hygiene.md` with `scopes: ["agent"]`):
- **Four allowed signal slots (`agent/<slot>/<slug>`):** `agent/tension/<slug>` (`hypothesis` + `reviewBy` 14–30d out), `agent/stance/<slug>` (`decision`/`hypothesis` stating *why* and what would flip it), `agent/calibration/<slug>` (`constraint`/`fact` for sycophancy or blind-spot catches), and rare `agent/reflection/<slug>` only when it sharpens future judgment.
- **Anti-diary & isolation rules:** zero diary prose or filler, never duplicate user facts that belong in other channels, and never pull private details from other person partitions. Keep active signals tight (~10–15 max).
- **Agent-locked, human-visible:** agents lock (`carrier_lock`), supersede, and close `agent-self` signals directly (live during chat or in a weekly consolidation pass) rather than waiting for approval, while surfacing every weekly change under `## Agent Self-Channel Updates` in `DREAM_DIGEST.md` so you can read and push back.
- **Read trigger:** open `agent-self` on substantive, advisory, or exploratory chats; skip it on quick utilitarian ops. Scoped multi-user MCP profiles (`CARRIER_ALLOWED_CHANNELS`) automatically keep `agent-self` invisible to other household/guest lanes.

---

## Configuration (`~/.carrierwave/config.json` & Env Vars)

All personal routing, vault paths, and household partition lists stay local in `~/.carrierwave/config.json` (never committed to the repo):

```json
{
  "host": "laptop",
  "personalVaultPath": "~/Documents/MyObsidianVault",
  "sharedSoulPath": "~/Documents/MyObsidianVault/Shared-How-to-Think.md",
  "personPartitions": ["alex", "sam"],
  "defaultMessagingPartition": "alex",
  "partitionRoutes": [
    { "matchField": "profile", "pattern": "^sam$", "partition": "sam", "channelHint": "sam-health" },
    { "matchField": "display_name", "pattern": "sam", "partition": "sam", "channelHint": "sam-health" },
    { "matchField": "cwd", "pattern": "acme[_-]app", "partition": "acme-app", "channelHint": "acme-app" }
  ]
}
```

### Environment Variables (optional)

| Env Var | Default | Role |
|---|---|---|
| `CARRIER_VAULT` | `~/CarrierWave` (auto-fallback `~/Documents/CarrierWave`) | Lean Obsidian-synced Markdown vault (keep outside `~/Documents` on macOS to avoid TCC `EPERM` lockouts) |
| `CARRIER_ARCHIVE` | `~/CarrierWaveRaw` | Immutable raw transcript Archive (synced via rsync/NAS, not Obsidian Sync) |
| `CARRIER_INDEX` | `~/.carrierwave/index.db` | Derived SQLite FTS5 index |
| `CARRIER_HOST` | auto (`mbp` / `mini` / hostname) | Host namespace for zero-collision multi-machine Archive writes |
| `CARRIER_PERSONAL_VAULT` | unset | Optional secondary Obsidian vault for `vault://` provenance URIs |
| `CARRIER_ALLOWED_CHANNELS` | unset (all) | Comma-separated read allowlist enforced by the MCP server |
| `CARRIER_WRITE_CHANNELS` | unset (all allowed) | Comma-separated write allowlist enforced by the MCP server (subset of allowed) |

---

## CLI Verbs

```bash
# Setup & navigation
npm run cli -- init
npm run cli -- channel-new --title "Acme App" --domain projects --partition acme-app
npm run cli -- directory
npm run cli -- open acme-app

# Write & review
npm run cli -- log alex-health workouts --row '{"date":"2026-12-03","workout":"Upper A","volume":"32000 lb"}'
npm run cli -- log alex-health apple-health --project-rows 0 --row '{"date":"2026-12-03","steps":"10400","hrv":"62"}'
npm run cli -- capture acme-app --key acme-app/cache/window-ms --kind decision --effective-date 2026-12-01 --body "Test 64ms cache window" --source "chat://2026-12-03"
npm run cli -- lock acme-app --all
npm run cli -- close acme-app <signalId> --reason "shipped"

# Deterministic validation, alignment, date-range search & structured log SQL queries
npm run cli -- check                                     # catches dup keys, Jaccard near-dups, inbox channel-split candidates, leaks, expired reviewBy, 90d stale decisions, oversized projections
npm run cli -- align                                     # alias: compile (rebuilds projections with live budget meter, SQLite FTS5 + typed log_rows)
npm run cli -- search "cache window" --partition acme-app --after 2026-11-01 --before 2026-12-31
npm run cli -- query-log alex-health workouts --after 2026-11-01 --group-by month --agg '[{"op":"count"},{"op":"avg","column":"volume"}]'

# Crash-safe Archive ingestion, access probes & historical session discovery
npm run cli -- ingest --source all                       # hermes (all profiles) | claude | agy
npm run cli -- doctor                                    # active read/write TCC probes + vault/archive health
npm run cli -- doctor --since 2026-12-01 --min-turns 1   # list unknotted archived sessions with topic previews for backfill
```

---

## MCP Server (Any Harness)

Run the built-in stdio JSON-RPC 2.0 MCP server:

```bash
node --no-warnings server/dist/cli.js mcp
```

Exposes 14 native tools: `carrier_directory`, `carrier_open`, `carrier_search`, `carrier_query_log`, `carrier_log`, `carrier_capture`, `carrier_lock`, `carrier_close`, `carrier_reject`, `carrier_check`, `carrier_align`, `carrier_channel_new`, `carrier_doctor`, and `carrier_ingest`.

### Claude Desktop App (macOS & Windows — 1-Click `.mcpb` Bundle)

No terminal or manual `carrier init` needed — CarrierWave auto-creates your vault folder on first use, and Claude Desktop ships with a bundled Node.js runtime for `.mcpb` extensions.

1. Download [`carrierwave.mcpb`](https://github.com/Coyote-git/carrierwave/releases/latest/download/carrierwave.mcpb) from the latest GitHub Release.
2. Install into Claude Desktop:
   - **macOS:** Double-click `carrierwave.mcpb` (or drag it into **Claude Desktop → Settings → Extensions**). Pick your vault folder (default: `~/CarrierWave` — **keep it outside `~/Documents`, `~/Desktop`, and `~/Downloads`** to avoid macOS TCC `EPERM` lockouts) and toggle the extension **ON**.
   - **Windows:** Drag `carrierwave.mcpb` into **Claude Desktop → Settings → Extensions** (or open **Settings → Extensions → Advanced → Install Extension...** if double-clicking asks which app to open with). Pick your vault folder (default: `C:\Users\<You>\CarrierWave` — **avoid OneDrive-synced `Documents` folders** if Files On-Demand is enabled, so cloud stubs don't lock Markdown reads/writes) and toggle the extension **ON**. *(If your Claude Desktop build uses an older bundled Node without `node:sqlite`, install [Node.js 22 LTS](https://nodejs.org/) or use the manual `claude_desktop_config.json` path `%APPDATA%\Claude\claude_desktop_config.json`.)*
3. Because Claude Desktop does not auto-load `SKILL.md`, paste this once into **Settings → Profile → Personal Preferences** so Claude checks your vault automatically:

```text
I use CarrierWave (MCP) as my persistent memory across chats.
At the start of a substantive conversation, call `carrier_directory`, then `carrier_open` on the relevant channel (never mix unrelated channels/partitions).
When a signal is collapsed (`→ signals/<id>.md`), read it if relevant.
When I confirm a durable fact, preference, or decision, save it with `carrier_lock`; use `carrier_log` for recurring tables and `carrier_search` / `carrier_query_log` to look up history.
If `carrier_directory` is empty, walk me through setting up my first channels.
```

> **Desktop vs. CLI note:** In Claude Desktop, Layers 1–3 (`DIRECTORY.md`, per-channel `projection.md`, Signals, Logs + SQL math, Checkpoints, and `carrier_search` across them) work natively. Automated Layer 0 raw transcript sweeping (`carrier ingest`) applies to local-transcript harnesses (Claude Code, Hermes, Antigravity CLI) since Claude Desktop stores raw chats remotely. Web and mobile apps (e.g. `claude.ai`, Gemini web/mobile) do not run local stdio MCP servers.

### Claude Code Plugin (1-Step Install: MCP + Skill)

```text
/plugin install carrierwave --marketplace Coyote-git/carrierwave
```

### Claude Code / Gemini CLI / Antigravity / Cursor (JSON `mcpServers`)

Works in Claude Code, **Gemini CLI** (`~/.gemini/settings.json`), Antigravity CLI, Cursor, and Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "carrierwave": {
      "command": "node",
      "args": ["--no-warnings", "/absolute/path/to/carrierwave/server/dist/cli.js", "mcp"]
    }
  }
}
```

### OpenCode (`opencode.json`)

```json
{
  "mcp": {
    "carrierwave": {
      "type": "local",
      "command": ["node", "--no-warnings", "/absolute/path/to/carrierwave/server/dist/cli.js", "mcp"]
    }
  }
}
```

### Hermes / OpenClaw / Scoped Multi-User Profiles (YAML)

For isolated profiles (e.g. a spouse or collaborator with read/write access to one channel and read-only access to a shared channel):

```yaml
mcp_servers:
  carrierwave:
    command: /opt/homebrew/bin/node
    args: ["--no-warnings", "/absolute/path/to/carrierwave/server/dist/cli.js", "mcp"]
    env:
      CARRIER_ALLOWED_CHANNELS: "member-health,shared-care"
      CARRIER_WRITE_CHANNELS: "member-health"
```

When scoped, the server filters `carrier_directory` and `carrier_search` to allowed channels/partitions, hard-rejects writes outside `CARRIER_WRITE_CHANNELS`, and disables `carrier_channel_new`, `carrier_doctor`, and `carrier_ingest`.

### Native Hermes Memory Provider Plugin

For auto-injected Tier 0 `DIRECTORY.md` boot context, background prefetch, real-time `sync_turn` Layer 0 archiving, and pre-compaction guardrails inside Hermes Agent (`memory.provider: carrierwave`), symlink [`plugins/hermes-memory/carrierwave`](./plugins/hermes-memory/carrierwave/README.md) into `~/.hermes/plugins/carrierwave`.

See [`skills/carrierwave/SKILL.md`](./skills/carrierwave/SKILL.md) for the portable agent instruction skill.

### Browse & Inspect on Glama

CarrierWave is listed on [Glama MCP Servers](https://glama.ai/mcp/servers/Coyote-git/carrierwave), where you can browse all 14 tool schemas, check the server quality score, or test the server using [MCP Inspector](https://glama.ai/mcp/inspector) before installing locally.

---

## Automation Scripts (`scripts/`)

- **`scripts/sync-archive.sh`** — Offline-safe `rsync` over Tailscale (satellite machines ↔ always-on hub → NAS mirror). Each host writes only to its own `<host>/` subfolder to guarantee zero duplicates.
- **`scripts/install-sweeper.sh`** — Installs a macOS LaunchAgent (`com.carrierwave.ingest`) running `carrier ingest && sync-archive.sh` every 10 minutes across all local Hermes profile DBs, Claude Code JSONLs, and Antigravity CLI transcripts.
- **`scripts/dream-scan.py`** — Stage 1 deterministic dreaming pre-filter (0 LLM tokens): scans newly appended Layer 0 Archive turns for explicit rules/lessons (`lesson learned`, `how we work`, `rule:`) and `do` / `do not` directives, emits ±2-turn candidate windows with exact `archive://<relPath>#L<line>` pointers, provides a bounded `--context <relPath> <line> --radius 12` expander (25 turns max) for Stage 2 LLM review, supports read-only historical backfill via `--since YYYY-MM-DD` without mutating watermarks, and uses crash-safe `--seed` / `--commit` watermarks.
- **`scripts/sync-soul.py`** — Keeps marker-delimited shared agent instruction blocks synced from one canonical Markdown note (`sharedSoulPath` in `~/.carrierwave/config.json` or `CARRIER_SHARED_SOUL`) across multiple local Hermes profiles.
