/**
 * Zero-dependency MCP (Model Context Protocol) stdio JSON-RPC 2.0 server.
 *
 * Exposes the exact same deterministic CarrierWave operations as native tools for
 * Hermes, Claude Code, Codex, Cursor, Antigravity, or any MCP-compatible harness.
 */
import fs from "node:fs/promises";
import fsSync from "node:fs";
import readline from "node:readline";
import { channelFile, channelsRoot, directoryFile, formatAccessError } from "./paths.js";
import { createChannel, initVaultScaffold, loadChannel } from "./vault.js";
import {
  closeSignal,
  commitSitting,
  confirmProvisional,
  rejectSignal,
} from "./signals.js";
import { appendLogRow } from "./logs.js";
import { checkVault } from "./check.js";
import { alignAll, compileChannelProjection, compileDirectory } from "./align.js";
import { queryLogIndex, searchIndex } from "./index.js";
import { runDoctor, runIngest } from "./ingest.js";
import type { LogAggSpec, LogWhereClause, SignalKind } from "./types.js";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "carrier_directory",
    description:
      "Read Tier 0 always-on DIRECTORY.md (general life facts + flat list of all active CarrierWave channels with domains, partitions, and review counts). Call this first in a blank session to steer into the right channel.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "carrier_open",
    description:
      "Open a single CarrierWave channel (+1 layer) and return its compiled projection.md (active rules, goals, Needs Review provisional signals, locked signals, recent log tails, logarithmic checkpoint timeline, and relays). Long signals render as a 1-line headline + `→ signals/<id>.md` and older checkpoints roll into `→ expand: checkpoints/...` eras; whenever a headline, era, or truncated log cell is relevant to the active question, read the full file under the channel directory before advising.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Channel slug (from DIRECTORY.md)" },
      },
      required: ["channel"],
    },
  },
  {
    name: "carrier_search",
    description:
      "Fast partition-safe FTS5 + date-range search across Signals, Logs, Checkpoints, and Layer 0 Archive transcripts. Supports keyword queries, optional after/before ISO date bounds (YYYY-MM-DD), or date-only range queries with empty query.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query text (optional if after/before is provided)" },
        partition: {
          type: "string",
          description: "Partition to isolate search within (strongly recommended)",
        },
        channel: { type: "string", description: "Optional channel slug filter" },
        layer: {
          type: "string",
          enum: ["all", "signal", "log", "checkpoint", "archive", "channel"],
        },
        after: { type: "string", description: "Inclusive lower date/timestamp bound (YYYY-MM-DD or ISO)" },
        before: { type: "string", description: "Inclusive upper date/timestamp bound (YYYY-MM-DD or ISO)" },
        limit: { type: "number" },
        strictPartition: { type: "boolean" },
      },
    },
  },
  {
    name: "carrier_query_log",
    description:
      "Structured, partition-safe SQL query over any Layer 1 log table (including cold pointer-only logs with projectRows: 0). Supports date ranges (after/before), typed numeric/string where filters (= != > >= < <= contains), groupBy (day/week/month/column), and count/sum/avg/min/max aggregations.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Channel slug owning the log table" },
        logName: { type: "string", description: "Log table name (without .md)" },
        after: { type: "string", description: "Inclusive lower date bound (YYYY-MM-DD)" },
        before: { type: "string", description: "Inclusive upper date bound (YYYY-MM-DD)" },
        where: {
          type: "array",
          items: {
            type: "object",
            properties: {
              column: { type: "string" },
              op: { type: "string", enum: ["=", "!=", ">", ">=", "<", "<=", "contains"] },
              value: { oneOf: [{ type: "string" }, { type: "number" }] },
            },
            required: ["column", "op", "value"],
          },
        },
        groupBy: { type: "string", description: "Optional grouping: day | week | month | <column>" },
        agg: {
          type: "array",
          items: {
            type: "object",
            properties: {
              op: { type: "string", enum: ["count", "sum", "avg", "min", "max"] },
              column: { type: "string" },
              as: { type: "string" },
            },
            required: ["op"],
          },
        },
        orderBy: { type: "string", description: "date_desc (default), date_asc, or <column>_asc / <column>_desc" },
        limit: { type: "number", description: "Max rows returned (default 50, max 500)" },
      },
      required: ["channel", "logName"],
    },
  },
  {
    name: "carrier_log",
    description:
      "Append a structured cross-day time-series row to a channel's Layer 1 log table (weight, vitals, workouts, prs, doses, metrics, events) and realign the channel. The last 5 rows auto-project into projection.md by default (set projectRows: 0 for high-volume cold tables that project as a 1-line pointer and are queried via carrier_query_log). Keep high-frequency intraday scratch logs (e.g. individual meals or daily pill checkmarks) in daily notes instead of logging every item here.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string" },
        logName: {
          type: "string",
          description: "Log table name (e.g. weight, vitals, workouts, prs, doses, metrics, events)",
        },
        row: { type: "object", description: "Key-value column map for the new row" },
        sourceRef: { type: "string", description: "Optional archive:// or vault:// provenance URI" },
        description: { type: "string" },
        projectRows: {
          type: "number",
          description: "Optional number of tail rows shown in projection.md (default 5; 0 = cold pointer-only table)",
        },
      },
      required: ["channel", "logName", "row"],
    },
  },
  {
    name: "carrier_capture",
    description:
      "Auto-land one or more atomic signals as status: provisional (used before compaction or session idle when human has not explicitly said 'lock'). Surfaces cleanly in Needs Review next time the channel opens.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string" },
        title: { type: "string" },
        summary: { type: "string" },
        sourceRef: { type: "string" },
        signals: {
          type: "array",
          items: {
            type: "object",
            properties: {
              key: { type: "string" },
              body: { type: "string" },
              summary: { type: "string", description: "Optional 1-line headline for projection.md when body > 240 chars" },
              pin: { type: "boolean", description: "Pin true to always show full body verbatim in projection.md (e.g. live medical doses)" },
              kind: { type: "string", enum: ["fact", "decision", "hypothesis", "constraint"] },
              sourceRef: { type: "string" },
              supersedes: { type: "string" },
              effectiveDate: { type: "string", description: "Optional YYYY-MM-DD when the underlying event/lab/decision actually occurred (bi-temporal vs createdAt)" },
              reviewBy: { type: "string" },
            },
            required: ["key", "body"],
          },
        },
      },
      required: ["channel", "signals"],
    },
  },
  {
    name: "carrier_lock",
    description:
      "Lock (verify) durable signals when the user explicitly confirms ('lock it'). Use for baselines and decisions that change infrequently (standing supplement stack, calorie/macro targets, hormone protocols, lab takeaways, time-gated plans with reviewBy) — never for daily weight/BP/food readings (those go to Layer 1 logs or Obsidian Daily Logs). Confirms provisional signals or lands new locked signals with automatic supersession.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string" },
        confirmAll: { type: "boolean" },
        confirmIds: { type: "array", items: { type: "string" } },
        title: { type: "string" },
        summary: { type: "string" },
        sourceRef: { type: "string" },
        signals: {
          type: "array",
          items: {
            type: "object",
            properties: {
              key: { type: "string" },
              body: { type: "string" },
              summary: { type: "string", description: "Optional 1-line headline for projection.md when body > 240 chars" },
              pin: { type: "boolean", description: "Pin true to always show full body verbatim in projection.md (e.g. live medical doses)" },
              kind: { type: "string", enum: ["fact", "decision", "hypothesis", "constraint"] },
              sourceRef: { type: "string" },
              supersedes: { type: "string" },
              effectiveDate: { type: "string", description: "Optional YYYY-MM-DD when the underlying event/lab/decision actually occurred (bi-temporal vs createdAt)" },
              reviewBy: { type: "string" },
            },
            required: ["key", "body"],
          },
        },
      },
      required: ["channel"],
    },
  },
  {
    name: "carrier_close",
    description: "Mark a completed chapter or expired plan signal as status: closed (retains history, removes from hot projection).",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string" },
        signalId: { type: "string" },
        reason: { type: "string" },
      },
      required: ["channel", "signalId"],
    },
  },
  {
    name: "carrier_reject",
    description: "Reject a provisional or erroneous signal and restore its superseded predecessor if present.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string" },
        signalId: { type: "string" },
      },
      required: ["channel", "signalId"],
    },
  },
  {
    name: "carrier_check",
    description:
      "Run deterministic integrity checks (duplicate active keys, Jaccard near-duplicates, partition leaks, broken supersedes, missing sourceRefs, expired reviewBy dates, 90-day stale unreviewed decisions/hypotheses, oversized projections, keyword conflicts).",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string" },
      },
    },
  },
  {
    name: "carrier_align",
    description: "Deterministically recompile DIRECTORY.md, channel projection.md files, and the local SQLite FTS5 index.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string" },
      },
    },
  },
  {
    name: "carrier_channel_new",
    description: "Create a new flat CarrierWave channel and realign DIRECTORY.md.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        domain: { type: "string" },
        id: { type: "string" },
        partition: { type: "string" },
        summary: { type: "string" },
        cwd: { type: "string" },
      },
      required: ["title", "domain"],
    },
  },
  {
    name: "carrier_doctor",
    description:
      "Run active read/write vault access probes (macOS TCC check), audit Layer 0 Archive watermark completeness, and list unknotted archived sessions with first/last prompt topic previews. Pass optional since (YYYY-MM-DD) and minTurns (e.g. 1 to include short 1-5 turn chats) for historical or outage backfill discovery.",
    inputSchema: {
      type: "object",
      properties: {
        since: {
          type: "string",
          description: "Optional inclusive lower date bound (YYYY-MM-DD) for listing unknotted sessions",
        },
        minTurns: {
          type: "number",
          description: "Minimum turn count for unknotted sessions (default 6; set 1 to include short chats)",
        },
        limit: {
          type: "number",
          description: "Max unknotted sessions returned (default 15, or 50 when since is set)",
        },
      },
    },
  },
  {
    name: "carrier_ingest",
    description: "Run crash-safe incremental watermark ingestion from local harnesses into Layer 0 Archive and update the search index.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", enum: ["all", "hermes", "claude", "agy"] },
      },
    },
  },
];

function parseEnvList(...names: string[]): Set<string> | null {
  for (const name of names) {
    const raw = process.env[name]?.trim();
    if (!raw) continue;
    const items = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (items.length > 0) return new Set(items);
  }
  return null;
}

function getAllowedChannels(): Set<string> | null {
  return parseEnvList("CARRIER_ALLOWED_CHANNELS", "TAPESTRY_ALLOWED_CHANNELS");
}

function getWriteChannels(): Set<string> | null {
  return parseEnvList("CARRIER_WRITE_CHANNELS", "TAPESTRY_WRITE_CHANNELS");
}

function assertReadAllowed(channel: string): void {
  const allowed = getAllowedChannels();
  if (allowed && !allowed.has(channel)) {
    throw new Error(`Access denied: channel "${channel}" is outside CARRIER_ALLOWED_CHANNELS.`);
  }
}

function assertWriteAllowed(channel: string): void {
  assertReadAllowed(channel);
  const writable = getWriteChannels();
  if (writable && !writable.has(channel)) {
    throw new Error(`Write denied: channel "${channel}" is outside CARRIER_WRITE_CHANNELS.`);
  }
}

async function allowedPartitions(): Promise<Set<string> | null> {
  const allowed = getAllowedChannels();
  if (!allowed) return null;
  const parts = new Set<string>();
  for (const chId of allowed) {
    try {
      const ch = await loadChannel(chId);
      parts.add(ch.partition);
    } catch {
      /* ignore missing */
    }
  }
  return parts;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
  const scopedChannels = getAllowedChannels();
  const canonicalName = name.startsWith("tapestry_")
    ? `carrier_${name.slice("tapestry_".length)}`
    : name;

  switch (canonicalName) {
    case "carrier_directory": {
      if (scopedChannels) {
        const lines = ["# CarrierWave Directory (Scoped)", ""];
        for (const chId of scopedChannels) {
          try {
            const ch = await loadChannel(chId);
            const writable = getWriteChannels();
            const mode = !writable || writable.has(ch.id) ? "read/write" : "read-only";
            lines.push(`- \`${ch.id}\` (partition: \`${ch.partition}\`, ${mode}) — ${ch.summary || ch.title}`);
          } catch {
            /* skip */
          }
        }
        return lines.join("\n") + "\n";
      }
      const p = directoryFile();
      if (!fsSync.existsSync(channelsRoot())) {
        await initVaultScaffold();
      }
      if (!fsSync.existsSync(p)) await compileDirectory();
      return await fs.readFile(p, "utf8");
    }
    case "carrier_open": {
      const chId = String(args.channel);
      assertReadAllowed(chId);
      const ch = await loadChannel(chId);
      const p = channelFile(ch.id, "projection.md");
      if (!fsSync.existsSync(p)) await compileChannelProjection(ch.id);
      return await fs.readFile(p, "utf8");
    }
    case "carrier_search": {
      let channel = args.channel ? String(args.channel) : undefined;
      let partition = args.partition ? String(args.partition) : undefined;
      let strictPartition = Boolean(args.strictPartition);
      if (scopedChannels) {
        if (channel) {
          assertReadAllowed(channel);
        }
        const parts = await allowedPartitions();
        if (partition && parts && !parts.has(partition)) {
          throw new Error(`Access denied: partition "${partition}" is outside allowed scope.`);
        }
        if (!partition && parts && parts.size === 1) {
          partition = Array.from(parts)[0];
        }
        strictPartition = true;
      }
      const hits = await searchIndex(String(args.query || ""), {
        partition,
        channel,
        layer: (args.layer as "all") || "all",
        after: args.after ? String(args.after) : undefined,
        before: args.before ? String(args.before) : undefined,
        limit: typeof args.limit === "number" ? args.limit : 20,
        strictPartition,
      });
      const filteredHits = scopedChannels
        ? hits.filter((h) => !h.channel || scopedChannels.has(h.channel))
        : hits;
      return JSON.stringify({ count: filteredHits.length, hits: filteredHits }, null, 2);
    }
    case "carrier_query_log": {
      const ch = String(args.channel || "");
      assertReadAllowed(ch);
      const res = await queryLogIndex({
        channel: ch,
        log: String(args.logName || args.log || ""),
        after: args.after ? String(args.after) : undefined,
        before: args.before ? String(args.before) : undefined,
        where: Array.isArray(args.where) ? (args.where as LogWhereClause[]) : undefined,
        groupBy: args.groupBy ? String(args.groupBy) : undefined,
        agg: Array.isArray(args.agg) ? (args.agg as LogAggSpec[]) : undefined,
        orderBy: args.orderBy ? String(args.orderBy) : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined,
      });
      return JSON.stringify(res, null, 2);
    }
    case "carrier_log": {
      const ch = String(args.channel);
      assertWriteAllowed(ch);
      const res = await appendLogRow(
        ch,
        String(args.logName),
        (args.row as Record<string, unknown>) || {},
        {
          sourceRef: args.sourceRef ? String(args.sourceRef) : null,
          description: args.description ? String(args.description) : undefined,
          projectRows: typeof args.projectRows === "number" ? args.projectRows : undefined,
        },
      );
      await alignAll({ channel: ch });
      return JSON.stringify({ ok: true, path: res.path, rowCount: res.rowCount }, null, 2);
    }
    case "carrier_capture": {
      const ch = String(args.channel);
      assertWriteAllowed(ch);
      const res = await commitSitting(ch, {
        mode: "capture",
        title: args.title ? String(args.title) : undefined,
        summary: args.summary ? String(args.summary) : undefined,
        sourceRef: args.sourceRef ? String(args.sourceRef) : null,
        signals: (args.signals as Array<{
          key: string;
          body: string;
          summary?: string | null;
          pin?: boolean;
          kind?: SignalKind;
          sourceRef?: string | null;
          supersedes?: string | null;
          effectiveDate?: string | null;
          reviewBy?: string | null;
        }>) || [],
      });
      await alignAll({ channel: ch });
      return JSON.stringify({ ok: true, mode: "capture", ...res }, null, 2);
    }
    case "carrier_lock": {
      const ch = String(args.channel);
      assertWriteAllowed(ch);
      if (args.confirmAll || Array.isArray(args.confirmIds)) {
        const locked = await confirmProvisional(ch, {
          all: Boolean(args.confirmAll),
          ids: Array.isArray(args.confirmIds) ? args.confirmIds.map(String) : undefined,
        });
        await alignAll({ channel: ch });
        return JSON.stringify({ ok: true, confirmedCount: locked.length, signals: locked }, null, 2);
      }
      const res = await commitSitting(ch, {
        mode: "lock",
        title: args.title ? String(args.title) : undefined,
        summary: args.summary ? String(args.summary) : undefined,
        sourceRef: args.sourceRef ? String(args.sourceRef) : null,
        signals: (args.signals as Array<{
          key: string;
          body: string;
          summary?: string | null;
          pin?: boolean;
          kind?: SignalKind;
          sourceRef?: string | null;
          supersedes?: string | null;
          effectiveDate?: string | null;
          reviewBy?: string | null;
        }>) || [],
      });
      await alignAll({ channel: ch });
      return JSON.stringify({ ok: true, mode: "lock", ...res }, null, 2);
    }
    case "carrier_close": {
      const ch = String(args.channel);
      assertWriteAllowed(ch);
      const sig = await closeSignal(
        ch,
        String(args.signalId),
        args.reason ? String(args.reason) : undefined,
      );
      await alignAll({ channel: ch });
      return JSON.stringify({ ok: true, signal: sig }, null, 2);
    }
    case "carrier_reject": {
      const ch = String(args.channel);
      assertWriteAllowed(ch);
      const res = await rejectSignal(ch, String(args.signalId));
      await alignAll({ channel: ch });
      return JSON.stringify({ ok: true, ...res }, null, 2);
    }
    case "carrier_check": {
      const ch = args.channel ? String(args.channel) : undefined;
      if (scopedChannels) {
        if (!ch) throw new Error("Scoped MCP requires an explicit allowed channel for carrier_check.");
        assertReadAllowed(ch);
      }
      const report = await checkVault({ channel: ch });
      return JSON.stringify(report, null, 2);
    }
    case "carrier_align": {
      const ch = args.channel ? String(args.channel) : undefined;
      if (scopedChannels) {
        if (!ch) throw new Error("Scoped MCP requires an explicit writable channel for carrier_align.");
        assertWriteAllowed(ch);
      }
      const res = await alignAll({ channel: ch });
      return JSON.stringify(res, null, 2);
    }
    case "carrier_channel_new": {
      if (scopedChannels || getWriteChannels()) {
        throw new Error("Write denied: creating new channels is disabled in scoped MCP mode.");
      }
      const ch = await createChannel({
        id: args.id ? String(args.id) : undefined,
        title: String(args.title),
        domain: String(args.domain),
        partition: args.partition ? String(args.partition) : undefined,
        summary: args.summary ? String(args.summary) : undefined,
        cwd: args.cwd ? String(args.cwd) : null,
      });
      await alignAll({ channel: ch.id });
      return JSON.stringify(ch, null, 2);
    }
    case "carrier_doctor": {
      if (scopedChannels) {
        throw new Error("Access denied: carrier_doctor is disabled in scoped MCP mode.");
      }
      return JSON.stringify(
        await runDoctor({
          since: typeof args.since === "string" ? args.since : undefined,
          minTurns: typeof args.minTurns === "number" ? args.minTurns : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
        }),
        null,
        2,
      );
    }
    case "carrier_ingest": {
      if (scopedChannels) {
        throw new Error("Access denied: carrier_ingest is disabled in scoped MCP mode.");
      }
      const res = await runIngest({
        source: (args.source as "all") || "all",
      });
      await alignAll();
      return JSON.stringify(res, null, 2);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export async function handleMcpMessage(
  req: JsonRpcRequest,
): Promise<Record<string, unknown> | null> {
  const id = req.id;
  if (req.method === "notifications/initialized" || req.method === "notifications/cancelled") {
    return null;
  }

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "carrierwave", version: "3.2.0" },
      },
    };
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (req.method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  }

  if (req.method === "tools/call") {
    const params = req.params || {};
    const toolName = String(params.name || "");
    const toolArgs = (params.arguments as Record<string, unknown>) || {};
    try {
      const text = await callTool(toolName, toolArgs);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text }],
        },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: formatAccessError(err),
            },
          ],
        },
      };
    }
  }

  if (id === undefined) return null;
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

export async function startMcpServer(): Promise<void> {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        }) + "\n",
      );
      continue;
    }
    const resp = await handleMcpMessage(req);
    if (resp) {
      process.stdout.write(JSON.stringify(resp) + "\n");
    }
  }
}
