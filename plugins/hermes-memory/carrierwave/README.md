# CarrierWave Native Memory Provider for Hermes Agent

Drops CarrierWave directly into Hermes's `MemoryProvider` lifecycle instead of relying solely on prompt instructions:

- **Auto-injected Tier 0 Directory (`system_prompt_block`)** — loads `DIRECTORY.md` (~500 tokens) into the static prompt at session start.
- **Native tool registration (`get_tool_schemas` / `handle_tool_call`)** — exposes all 14 `carrier_*` tools over a persistent Node 22 stdio JSON-RPC pipe, automatically locking subagents to read-only.
- **Background recall (`queue_prefetch` / `prefetch`)** — skips trivial replies (`"ok"`, `"thanks"`) and prefetches relevant matches asynchronously.
- **Real-time Layer 0 Archive (`sync_turn`)** — appends completed turns to `~/CarrierWaveRaw/<host>/hermes-plugin/` in a background thread.
- **Pre-compaction guardrail (`on_pre_compress`)** — flags explicit directives/decisions before Hermes compacts long threads.
- **Multiplex-safe profile isolation** — every Hermes profile binds its own vault paths and `CARRIER_ALLOWED_CHANNELS` / `CARRIER_WRITE_CHANNELS`.

## Install

Requires CarrierWave built locally (`npm run build`) and Node.js 22+.

```bash
mkdir -p ~/.hermes/plugins
ln -s /absolute/path/to/carrierwave/plugins/hermes-memory/carrierwave ~/.hermes/plugins/carrierwave
```

Enable in `~/.hermes/config.yaml`:

```yaml
memory:
  provider: carrierwave
```

Optional per-profile config (`~/.hermes/carrierwave.json`, or run `hermes memory setup`):

```json
{
  "vault_path": "~/Documents/CarrierWave",
  "archive_path": "~/CarrierWaveRaw",
  "cli_path": "/absolute/path/to/carrierwave/server/dist/cli.js",
  "allowed_channels": "member-health,shared-care",
  "write_channels": "member-health",
  "sync_turns": true
}
```
