#!/usr/bin/env node
/**
 * CarrierWave CLI — Communications / Signals personal memory engine.
 */
import fs from "node:fs/promises";
import fsSync from "node:fs";
import {
  channelFile,
  directoryFile,
  formatAccessError,
  loadConfig,
} from "./paths.js";
import {
  createChannel,
  initVaultScaffold,
  listChannels,
  loadChannel,
} from "./vault.js";
import {
  closeSignal,
  commitSitting,
  confirmProvisional,
  listSignals,
  rejectSignal,
} from "./signals.js";
import { appendLogRow, listLogs } from "./logs.js";
import { checkVault } from "./check.js";
import { alignAll, compileChannelProjection, compileDirectory } from "./align.js";
import { queryLogIndex, searchIndex } from "./index.js";
import { runDoctor, runIngest } from "./ingest.js";
import { startMcpServer } from "./mcp.js";
import type { LogAggSpec, LogWhereClause, SignalKind, SignalStatus } from "./types.js";

function flagValue(args: string[], name: string): string | undefined {
  const idx = args.findIndex(
    (a) => a === `--${name}` || a.startsWith(`--${name}=`),
  );
  if (idx < 0) return undefined;
  const a = args[idx]!;
  if (a.includes("=")) return a.split("=").slice(1).join("=");
  const next = args[idx + 1];
  if (!next || next.startsWith("--")) return undefined;
  return next;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

function positionalArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      if (!a.includes("=") && args[i + 1] && !args[i + 1]!.startsWith("--")) {
        // Boolean flags that do not take a value
        if (
          ![
            "--json",
            "--all",
            "--strict",
            "--raw",
            "--archived",
            "--skip-index",
            "--keep-noise",
            "--force",
          ].includes(a)
        ) {
          i++;
        }
      }
      continue;
    }
    out.push(a);
  }
  return out;
}

const HELP_TEXT = `carrier (CarrierWave v3) — Communications / Signals memory engine

Core loop:
  directory [--json]                           Print Tier 0 DIRECTORY.md (auto-aligns if missing)
  open <channel> [--json]                      Print channel's compiled projection.md
  search [query] [--partition p] [--channel c] [--layer all|signal|log|checkpoint|archive] [--after YYYY-MM-DD] [--before YYYY-MM-DD] [--limit 20] [--strict]
  log <channel> <logName> --row '{"col":"val"}' [--source uri] [--project-rows N]
  query-log <channel> <logName> [--after YYYY-MM-DD] [--before YYYY-MM-DD] [--where '[...]'] [--group-by day|week|month|col] [--agg '[...]'] [--order-by date_desc] [--limit 50]
  capture <channel> --key <k> --body <text> [--kind fact|decision|hypothesis|constraint] [--source uri] [--effective-date YYYY-MM-DD] [--review-by YYYY-MM-DD] [--title t] [--summary s]
  capture <channel> --batch <path.json>        Auto-land provisional signals (+ optional checkpoint)
  lock <channel> --all | --ids id1,id2         Confirm existing provisional signals -> locked
  lock <channel> --key <k> --body <text> ...   Land a new verified (locked) signal directly
  close <channel> <signalId> [--reason "..."]  Mark a completed chapter/plan as closed
  reject <channel> <signalId>                  Reject a signal and restore superseded predecessor

Deterministic checks & projections:
  check [--channel c]                          Validate keys, partitions, supersedes, sourceRefs, reviewBy, conflicts
  align [--channel c] [--skip-index]           Recompile DIRECTORY.md + projection.md + SQLite FTS5 index (alias: compile)

Archive & hygiene:
  ingest [--source all|hermes|claude|agy]      Crash-safe watermark ingest into Layer 0 Archive
  doctor                                       Completeness, watermark lag, unknotted sessions & vault health

Setup & migration:
  init                                         Initialize a fresh CarrierWave vault scaffold
  config                                       Show resolved vault / archive / index paths
  channels [--archived] [--domain d]           List channels
  channel-new --title "..." --domain d [--id slug] [--partition p] [--summary s] [--cwd path]
  signals <channel> [--status active|locked|provisional|superseded|closed|all]
  logs <channel>                               List log tables in a channel
  mcp                                          Start stdio MCP server (for Hermes, Claude Code, Codex, etc.)
`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);

  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(HELP_TEXT);
    return;
  }

  if (cmd === "mcp") {
    await startMcpServer();
    return;
  }

  if (cmd === "config") {
    console.log(JSON.stringify(loadConfig(), null, 2));
    return;
  }

  if (cmd === "init") {
    const res = await initVaultScaffold();
    const aligned = await alignAll();
    console.log(JSON.stringify({ ok: true, ...res, aligned }, null, 2));
    return;
  }

  if (cmd === "directory") {
    const p = directoryFile();
    if (!fsSync.existsSync(p)) {
      await compileDirectory();
    }
    const text = await fs.readFile(p, "utf8");
    if (hasFlag(rest, "json")) {
      console.log(JSON.stringify({ path: p, chars: text.length, content: text }, null, 2));
    } else {
      process.stdout.write(text);
    }
    return;
  }

  if (cmd === "open") {
    const [channelId] = positionalArgs(rest);
    if (!channelId) {
      console.error("usage: carrier open <channel>");
      process.exit(1);
    }
    const ch = await loadChannel(channelId);
    const projPath = channelFile(ch.id, "projection.md");
    if (!fsSync.existsSync(projPath)) {
      await compileChannelProjection(ch.id);
    }
    const text = await fs.readFile(projPath, "utf8");
    if (hasFlag(rest, "json")) {
      console.log(
        JSON.stringify(
          {
            channel: ch.id,
            domain: ch.domain,
            partition: ch.partition,
            path: projPath,
            chars: text.length,
            content: text,
          },
          null,
          2,
        ),
      );
    } else {
      process.stdout.write(text);
    }
    return;
  }

  if (cmd === "channels") {
    const channels = await listChannels({
      includeArchived: hasFlag(rest, "archived"),
      domain: flagValue(rest, "domain"),
      partition: flagValue(rest, "partition"),
    });
    console.log(JSON.stringify(channels, null, 2));
    return;
  }

  if (cmd === "channel-new") {
    const title = flagValue(rest, "title");
    const domain = flagValue(rest, "domain") || "general";
    if (!title) {
      console.error('usage: carrier channel-new --title "..." --domain health [--partition p]');
      process.exit(1);
    }
    const ch = await createChannel({
      id: flagValue(rest, "id"),
      title,
      domain,
      partition: flagValue(rest, "partition"),
      summary: flagValue(rest, "summary"),
      cwd: flagValue(rest, "cwd") || null,
      relays: flagValue(rest, "relays")
        ? flagValue(rest, "relays")!.split(",").map((s) => s.trim()).filter(Boolean)
        : [],
    });
    await alignAll({ channel: ch.id });
    console.log(JSON.stringify(ch, null, 2));
    return;
  }

  if (cmd === "signals") {
    const [channelId] = positionalArgs(rest);
    if (!channelId) {
      console.error("usage: carrier signals <channel> [--status active|locked|provisional|all]");
      process.exit(1);
    }
    const status = (flagValue(rest, "status") || "active") as SignalStatus | "active" | "all";
    const list = await listSignals(channelId, { status });
    console.log(JSON.stringify(list, null, 2));
    return;
  }

  if (cmd === "logs") {
    const [channelId] = positionalArgs(rest);
    if (!channelId) {
      console.error("usage: carrier logs <channel>");
      process.exit(1);
    }
    console.log(JSON.stringify(await listLogs(channelId), null, 2));
    return;
  }

  if (cmd === "log") {
    const [channelId, logName] = positionalArgs(rest);
    const rowRaw = flagValue(rest, "row");
    if (!channelId || !logName || !rowRaw) {
      console.error('usage: carrier log <channel> <logName> --row \'{"date":"2026-12-03","value":"..."}\'');
      process.exit(1);
    }
    const row = JSON.parse(rowRaw) as Record<string, unknown>;
    const projRowsRaw = flagValue(rest, "project-rows");
    const res = await appendLogRow(channelId, logName, row, {
      sourceRef: flagValue(rest, "source") || null,
      description: flagValue(rest, "desc"),
      projectRows: projRowsRaw !== undefined ? Number(projRowsRaw) : undefined,
    });
    await alignAll({ channel: channelId });
    console.log(JSON.stringify({ ok: true, path: res.path, rowCount: res.rowCount }, null, 2));
    return;
  }

  if (cmd === "query-log") {
    const [channelId, logName] = positionalArgs(rest);
    if (!channelId || !logName) {
      console.error(
        'usage: carrier query-log <channel> <logName> [--after YYYY-MM-DD] [--before YYYY-MM-DD] [--where \'[{"column":"...","op":">","value":10}]\'] [--group-by month] [--agg \'[{"op":"avg","column":"..."}]\']',
      );
      process.exit(1);
    }
    const whereRaw = flagValue(rest, "where");
    const aggRaw = flagValue(rest, "agg");
    const res = await queryLogIndex({
      channel: channelId,
      log: logName,
      after: flagValue(rest, "after"),
      before: flagValue(rest, "before"),
      where: whereRaw ? (JSON.parse(whereRaw) as LogWhereClause[]) : undefined,
      groupBy: flagValue(rest, "group-by"),
      agg: aggRaw ? (JSON.parse(aggRaw) as LogAggSpec[]) : undefined,
      orderBy: flagValue(rest, "order-by"),
      limit: flagValue(rest, "limit") ? Number(flagValue(rest, "limit")) : undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "capture" || cmd === "lock") {
    const [channelId] = positionalArgs(rest);
    if (!channelId) {
      console.error(`usage: carrier ${cmd} <channel> ...`);
      process.exit(1);
    }

    // Confirm existing provisional signals when `lock <channel> --all` or `--ids ...`
    if (cmd === "lock" && (hasFlag(rest, "all") || flagValue(rest, "ids"))) {
      const ids = flagValue(rest, "ids")
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const locked = await confirmProvisional(channelId, {
        all: hasFlag(rest, "all"),
        ids,
      });
      await alignAll({ channel: channelId });
      console.log(JSON.stringify({ ok: true, lockedCount: locked.length, signals: locked }, null, 2));
      return;
    }

    const batchPath = flagValue(rest, "batch");
    if (batchPath) {
      const batch = JSON.parse(await fs.readFile(batchPath, "utf8")) as {
        title?: string;
        summary?: string;
        sourceRef?: string | null;
        signals: Array<{
          key: string;
          body: string;
          kind?: SignalKind;
          sourceRef?: string | null;
          supersedes?: string | null;
          effectiveDate?: string | null;
          reviewBy?: string | null;
          tags?: string[];
        }>;
      };
      const res = await commitSitting(channelId, {
        mode: cmd,
        signals: batch.signals || [],
        title: batch.title,
        summary: batch.summary,
        sourceRef: batch.sourceRef ?? flagValue(rest, "source") ?? null,
      });
      await alignAll({ channel: channelId });
      console.log(JSON.stringify({ ok: true, mode: cmd, ...res }, null, 2));
      return;
    }

    const key = flagValue(rest, "key");
    const body = flagValue(rest, "body");
    if (!key || !body) {
      console.error(`usage: carrier ${cmd} <channel> --key <key> --body "<text>" [--kind fact|decision|hypothesis|constraint]`);
      process.exit(1);
    }
    const res = await commitSitting(channelId, {
      mode: cmd,
      title: flagValue(rest, "title"),
      summary: flagValue(rest, "summary"),
      sourceRef: flagValue(rest, "source") || null,
      signals: [
        {
          key,
          body,
          kind: (flagValue(rest, "kind") as SignalKind) || "fact",
          sourceRef: flagValue(rest, "source") || null,
          supersedes: flagValue(rest, "supersedes") || null,
          effectiveDate: flagValue(rest, "effective-date") || null,
          reviewBy: flagValue(rest, "review-by") || null,
        },
      ],
    });
    await alignAll({ channel: channelId });
    console.log(JSON.stringify({ ok: true, mode: cmd, ...res }, null, 2));
    return;
  }

  if (cmd === "close") {
    const [channelId, signalId] = positionalArgs(rest);
    if (!channelId || !signalId) {
      console.error('usage: carrier close <channel> <signalId> [--reason "..."]');
      process.exit(1);
    }
    const sig = await closeSignal(channelId, signalId, flagValue(rest, "reason"));
    await alignAll({ channel: channelId });
    console.log(JSON.stringify({ ok: true, signal: sig }, null, 2));
    return;
  }

  if (cmd === "reject") {
    const [channelId, signalId] = positionalArgs(rest);
    if (!channelId || !signalId) {
      console.error("usage: carrier reject <channel> <signalId>");
      process.exit(1);
    }
    const res = await rejectSignal(channelId, signalId);
    await alignAll({ channel: channelId });
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    return;
  }

  if (cmd === "check") {
    const report = await checkVault({ channel: flagValue(rest, "channel") });
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 2;
    return;
  }

  if (cmd === "align" || cmd === "compile") {
    const res = await alignAll({
      channel: flagValue(rest, "channel"),
      skipIndex: hasFlag(rest, "skip-index"),
      force: hasFlag(rest, "force"),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "search") {
    const query = positionalArgs(rest).join(" ").trim();
    const after = flagValue(rest, "after");
    const before = flagValue(rest, "before");
    if (!query && !after && !before) {
      console.error('usage: carrier search "<query>" [--partition p] [--channel c] [--layer all|signal|log|checkpoint|archive] [--after YYYY-MM-DD] [--before YYYY-MM-DD]');
      process.exit(1);
    }
    const hits = await searchIndex(query, {
      partition: flagValue(rest, "partition"),
      strictPartition: hasFlag(rest, "strict"),
      channel: flagValue(rest, "channel"),
      layer: (flagValue(rest, "layer") as "all") || "all",
      after,
      before,
      limit: flagValue(rest, "limit") ? Number(flagValue(rest, "limit")) : 20,
    });
    console.log(JSON.stringify({ query, after: after || null, before: before || null, count: hits.length, hits }, null, 2));
    return;
  }

  if (cmd === "ingest") {
    const source = (flagValue(rest, "source") || "all") as
      | "all"
      | "hermes"
      | "claude"
      | "agy";
    const res = await runIngest({ source });
    if (!hasFlag(rest, "skip-index")) {
      await alignAll();
    }
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "doctor") {
    const since = flagValue(rest, "since");
    const minTurnsRaw = flagValue(rest, "min-turns");
    const limitRaw = flagValue(rest, "limit");
    console.log(
      JSON.stringify(
        await runDoctor({
          since,
          minTurns: minTurnsRaw ? Number(minTurnsRaw) : undefined,
          limit: limitRaw ? Number(limitRaw) : undefined,
        }),
        null,
        2,
      ),
    );
    return;
  }

  console.error(`Unknown command: ${cmd}\nRun 'carrier help' for usage.`);
  process.exit(1);
}

main().catch((err) => {
  console.error(formatAccessError(err));
  process.exit(1);
});
