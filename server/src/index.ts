/**
 * Derived local SQLite + FTS5 index (Node 22 built-in `node:sqlite` — ZERO external dependencies).
 *
 * 100% rebuildable from disk (Vault markdown + Layer 0 Archive JSONL).
 * Enforces strict partition isolation on search queries.
 */
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getArchiveRoot, getIndexPath } from "./paths.js";
import { listChannels, listCheckpoints } from "./vault.js";
import { listSignals } from "./signals.js";
import { listLogs } from "./logs.js";
import type { ArchiveTurn, SearchHit } from "./types.js";

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS docs (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  layer TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  channel TEXT,
  partition TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  timestamp TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_docs_partition ON docs(partition);
CREATE INDEX IF NOT EXISTS idx_docs_channel ON docs(channel);
CREATE INDEX IF NOT EXISTS idx_docs_layer ON docs(layer);

CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
  title,
  body,
  content='docs',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS docs_ai AFTER INSERT ON docs BEGIN
  INSERT INTO docs_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
END;

CREATE TRIGGER IF NOT EXISTS docs_ad AFTER DELETE ON docs BEGIN
  INSERT INTO docs_fts(docs_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
END;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

async function walkJsonlFiles(rootDir: string): Promise<string[]> {
  if (!fsSync.existsSync(rootDir)) return [];
  const out: string[] = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        out.push(full);
      }
    }
  }
  return out.sort();
}

export async function rebuildIndex(): Promise<{
  indexPath: string;
  signals: number;
  logs: number;
  checkpoints: number;
  channels: number;
  archiveTurns: number;
}> {
  const indexPath = getIndexPath();
  await fs.mkdir(path.dirname(indexPath), { recursive: true });

  // Clean rebuild into existing db file inside one transaction
  const db = new DatabaseSync(indexPath);
  try {
    db.exec(SCHEMA_SQL);
    db.exec("BEGIN");
    db.exec("DELETE FROM docs");
    db.exec("INSERT INTO docs_fts(docs_fts) VALUES('rebuild')");

    const insert = db.prepare(
      `INSERT INTO docs (layer, doc_id, channel, partition, title, body, source_ref, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    let channelCount = 0;
    let signalCount = 0;
    let logRowCount = 0;
    let checkpointCount = 0;
    let archiveTurnCount = 0;

    const channels = await listChannels({ includeArchived: true });
    for (const ch of channels) {
      channelCount++;
      insert.run(
        "channel",
        ch.id,
        ch.id,
        ch.partition,
        `${ch.title} (${ch.domain})`,
        `${ch.summary}\n${ch.body}`,
        `carrier://channels/${ch.id}/channel.md`,
        ch.updatedAt,
      );

      const signals = await listSignals(ch.id, { status: "all" });
      for (const s of signals) {
        if (s.status === "rejected") continue;
        signalCount++;
        insert.run(
          "signal",
          s.id,
          ch.id,
          s.partition,
          `[${s.status}/${s.kind}] ${s.key}`,
          s.body,
          s.sourceRef || `carrier://channels/${ch.id}/signals/${s.id}.md`,
          s.updatedAt,
        );
      }

      const logs = await listLogs(ch.id);
      for (const log of logs) {
        for (let i = 0; i < log.rows.length; i++) {
          const r = log.rows[i]!;
          logRowCount++;
          const text = log.columns
            .map((c) => `${c}: ${r[c] ?? ""}`)
            .join(" | ");
          insert.run(
            "log",
            `${log.name}#${i + 1}`,
            ch.id,
            ch.partition,
            `log/${log.name} row ${i + 1}`,
            text,
            `log://${ch.id}/${log.name}#${i + 1}`,
            r.date || r.Date || r.timestamp || ch.updatedAt,
          );
        }
      }

      const checkpoints = await listCheckpoints(ch.id);
      for (const cp of checkpoints) {
        checkpointCount++;
        insert.run(
          "checkpoint",
          cp.id,
          ch.id,
          ch.partition,
          cp.title,
          cp.summary,
          cp.sourceRef || `carrier://channels/${ch.id}/checkpoints/${cp.id}.md`,
          cp.timestamp,
        );
      }
    }

    // Layer 0 Archive JSONL turns
    const archiveRoot = getArchiveRoot();
    const jsonlFiles = await walkJsonlFiles(archiveRoot);
    for (const file of jsonlFiles) {
      const rel = path.relative(archiveRoot, file).replace(/\\/g, "/");
      let raw: string;
      try {
        raw = await fs.readFile(file, "utf8");
      } catch {
        continue;
      }
      const lines = raw.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]?.trim();
        if (!line) continue;
        try {
          const turn = JSON.parse(line) as ArchiveTurn;
          if (!turn.text || !turn.text.trim()) continue;
          archiveTurnCount++;
          const uri = `archive://${rel}#L${i + 1}`;
          insert.run(
            "archive",
            `${turn.sessionId}#L${i + 1}`,
            turn.channelHint || null,
            turn.partition || "general",
            `${turn.source}/${turn.host} (${turn.role}) ${turn.sessionId}`,
            turn.text,
            uri,
            turn.ts || "",
          );
        } catch {
          /* skip malformed jsonl line */
        }
      }
    }

    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(
      "rebuiltAt",
      new Date().toISOString(),
    );
    db.exec("COMMIT");

    return {
      indexPath,
      signals: signalCount,
      logs: logRowCount,
      checkpoints: checkpointCount,
      channels: channelCount,
      archiveTurns: archiveTurnCount,
    };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* */
    }
    throw err;
  } finally {
    db.close();
  }
}

/** Sanitize user query text into a safe FTS5 MATCH expression. */
function toFtsQuery(raw: string): string {
  const tokens = (raw || "")
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'()*^:]/g, "").trim())
    .filter(Boolean);
  if (tokens.length === 0) return "";
  // Quote each token so hyphenated terms like "foo-bar" or "multi-step" never trigger FTS5 NOT syntax
  return tokens.map((t) => `"${t}"`).join(" AND ");
}

export async function searchIndex(
  query: string,
  opts: {
    partition?: string;
    strictPartition?: boolean;
    channel?: string;
    layer?: "all" | "signal" | "log" | "checkpoint" | "archive" | "channel";
    limit?: number;
  } = {},
): Promise<SearchHit[]> {
  const indexPath = getIndexPath();
  if (!fsSync.existsSync(indexPath)) {
    await rebuildIndex();
  }
  const ftsQuery = toFtsQuery(query);
  if (!ftsQuery) return [];

  const db = new DatabaseSync(indexPath, { readOnly: true });
  try {
    const where: string[] = ["docs_fts MATCH ?"];
    const params: Array<string | number> = [ftsQuery];

    if (opts.partition) {
      if (opts.strictPartition) {
        where.push("d.partition = ?");
        params.push(opts.partition);
      } else {
        // Strict isolation across people/projects, while allowing shared general/household context
        where.push("d.partition IN (?, 'general', 'household')");
        params.push(opts.partition);
      }
    }
    if (opts.channel) {
      where.push("d.channel = ?");
      params.push(opts.channel);
    }
    if (opts.layer && opts.layer !== "all") {
      where.push("d.layer = ?");
      params.push(opts.layer);
    }

    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
    params.push(limit);

    const sql = `
      SELECT
        d.layer,
        d.doc_id,
        d.channel,
        d.partition,
        d.title,
        snippet(docs_fts, 1, '[', ']', '…', 24) AS snippet,
        d.source_ref,
        d.timestamp,
        bm25(docs_fts) AS rank
      FROM docs_fts
      JOIN docs d ON d.rowid = docs_fts.rowid
      WHERE ${where.join(" AND ")}
      ORDER BY rank ASC
      LIMIT ?
    `;

    const rows = db.prepare(sql).all(...params) as Array<{
      layer: SearchHit["layer"];
      doc_id: string;
      channel: string | null;
      partition: string;
      title: string;
      snippet: string;
      source_ref: string;
      timestamp: string;
      rank: number;
    }>;

    return rows.map((r) => ({
      layer: r.layer,
      id: r.doc_id,
      channel: r.channel,
      partition: r.partition,
      title: r.title,
      snippet: r.snippet,
      sourceRef: r.source_ref,
      timestamp: r.timestamp,
      score: Number(r.rank),
    }));
  } finally {
    db.close();
  }
}
