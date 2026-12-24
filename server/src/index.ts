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
import { listChannels, listCheckpoints, loadChannel } from "./vault.js";
import { listSignals } from "./signals.js";
import { listLogs } from "./logs.js";
import type {
  ArchiveTurn,
  Channel,
  Checkpoint,
  LogAggSpec,
  LogQueryOptions,
  LogQueryResult,
  LogTable,
  LogWhereClause,
  SearchHit,
  Signal,
} from "./types.js";

const SCHEMA_SQL = `
PRAGMA busy_timeout = 5000;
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
CREATE INDEX IF NOT EXISTS idx_docs_timestamp ON docs(timestamp);
CREATE INDEX IF NOT EXISTS idx_docs_layer_source ON docs(layer, source_ref);

CREATE TABLE IF NOT EXISTS log_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  partition TEXT NOT NULL,
  log_name TEXT NOT NULL,
  row_index INTEGER NOT NULL,
  row_date TEXT,
  row_json TEXT NOT NULL,
  num_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_log_rows_lookup ON log_rows(channel, log_name, row_date);
CREATE INDEX IF NOT EXISTS idx_log_rows_partition ON log_rows(partition, log_name, row_date);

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

CREATE TABLE IF NOT EXISTS archive_files (
  rel_path TEXT PRIMARY KEY,
  mtime_ms REAL NOT NULL,
  size INTEGER NOT NULL,
  turn_count INTEGER NOT NULL
);
`;

const NUMERIC_CELL_RE =
  /^\s*([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(?:%|lb|lbs|kg|g|mg|mcg|ug|iu|ml|ul|cm|in|mm|kcal|cal|bpm|mmhg|ng\/ml|ng\/dl|pg\/ml|nmol\/l|mmol\/l|uiu\/ml|mg\/dl|k\/ul|m\/ul|u\/l|miu\/l|g\/dl|kb|mb|gb|tb|ms|min|sec|s|hrs?|h|d|days?|sets?|reps?)?\s*$/i;

function extractNumericMap(row: Record<string, string>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, raw] of Object.entries(row)) {
    const v = (raw ?? "").trim();
    if (!v) continue;
    // Never parse ISO dates or clock times as numbers
    if (/^\d{4}-\d{2}-\d{2}/.test(v) || /^\d{1,2}:\d{2}/.test(v)) continue;
    const m = v.match(NUMERIC_CELL_RE);
    if (!m) continue;
    const parsed = Number(m[1]!.replace(/,/g, ""));
    if (Number.isFinite(parsed)) {
      out[k] = parsed;
    }
  }
  return out;
}

function normalizeRowDate(row: Record<string, string>): string | null {
  const raw = (row.date || row.Date || row.timestamp || "").trim();
  if (!raw) return null;
  const iso = raw.match(/^(\d{4}-\d{2}-\d{2}(?:[T ][\d:.+-Z]+)?)/);
  return iso ? iso[1]! : raw;
}

function normalizeBeforeBound(before: string): string {
  const b = before.trim();
  // Bare YYYY-MM-DD should include all timestamps on that calendar day while preserving B-tree range use
  return /^\d{4}-\d{2}-\d{2}$/.test(b) ? `${b}T99` : b;
}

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

export interface IndexBuildStats {
  indexPath: string;
  signals: number;
  logs: number;
  checkpoints: number;
  channels: number;
  archiveTurns: number;
  incremental?: boolean;
}

interface ChannelIndexPayload {
  ch: Channel;
  signals: Signal[];
  logs: LogTable[];
  checkpoints: Checkpoint[];
}

async function loadChannelPayload(ch: Channel): Promise<ChannelIndexPayload> {
  const [signals, logs, checkpoints] = await Promise.all([
    listSignals(ch.id, { status: "all" }),
    listLogs(ch.id),
    listCheckpoints(ch.id),
  ]);
  return { ch, signals, logs, checkpoints };
}

function writeChannelPayload(
  insert: ReturnType<DatabaseSync["prepare"]>,
  insertLogRow: ReturnType<DatabaseSync["prepare"]>,
  payload: ChannelIndexPayload,
): { signals: number; logs: number; checkpoints: number } {
  const { ch, signals, logs, checkpoints } = payload;
  let signalCount = 0;
  let logRowCount = 0;
  let checkpointCount = 0;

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
      s.effectiveDate || s.updatedAt,
    );
  }

  for (const log of logs) {
    for (let i = 0; i < log.rows.length; i++) {
      const r = log.rows[i]!;
      logRowCount++;
      const text = log.columns
        .map((c) => `${c}: ${r[c] ?? ""}`)
        .join(" | ");
      const rowDate = normalizeRowDate(r);
      insert.run(
        "log",
        `${log.name}#${i + 1}`,
        ch.id,
        ch.partition,
        `log/${log.name} row ${i + 1}`,
        text,
        `log://${ch.id}/${log.name}#${i + 1}`,
        rowDate || ch.updatedAt,
      );
      insertLogRow.run(
        ch.id,
        ch.partition,
        log.name,
        i + 1,
        rowDate,
        JSON.stringify(r),
        JSON.stringify(extractNumericMap(r)),
      );
    }
  }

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

  return { signals: signalCount, logs: logRowCount, checkpoints: checkpointCount };
}

function readIndexCounts(db: DatabaseSync, indexPath: string, incremental: boolean): IndexBuildStats {
  const rows = db.prepare("SELECT layer, COUNT(*) AS c FROM docs GROUP BY layer").all() as Array<{
    layer: string;
    c: number;
  }>;
  const byLayer = new Map(rows.map((r) => [r.layer, Number(r.c)]));
  return {
    indexPath,
    signals: byLayer.get("signal") ?? 0,
    logs: byLayer.get("log") ?? 0,
    checkpoints: byLayer.get("checkpoint") ?? 0,
    channels: byLayer.get("channel") ?? 0,
    archiveTurns: byLayer.get("archive") ?? 0,
    incremental,
  };
}

/**
 * Fast incremental single-channel index update (~5-15 ms vs ~4,000 ms full rebuild).
 * Leaves all Layer 0 Archive turns and all other channels untouched in SQLite.
 * Automatically falls back to full `rebuildIndex()` if `index.db` has not been built yet.
 */
export async function indexChannel(channelId: string): Promise<IndexBuildStats> {
  const indexPath = getIndexPath();
  if (!fsSync.existsSync(indexPath)) {
    return rebuildIndex();
  }

  // Load disk markdown BEFORE acquiring SQLite write lock so the transaction stays <5ms
  let payload: ChannelIndexPayload | null = null;
  try {
    const ch = await loadChannel(channelId);
    payload = await loadChannelPayload(ch);
  } catch {
    payload = null;
  }

  const db = new DatabaseSync(indexPath);
  try {
    db.exec(SCHEMA_SQL);
    const rebuiltRow = db.prepare("SELECT value FROM meta WHERE key = 'rebuiltAt'").get() as
      | { value?: string }
      | undefined;
    if (!rebuiltRow?.value) {
      db.close();
      return rebuildIndex();
    }

    const insert = db.prepare(
      `INSERT INTO docs (layer, doc_id, channel, partition, title, body, source_ref, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertLogRow = db.prepare(
      `INSERT INTO log_rows (channel, partition, log_name, row_index, row_date, row_json, num_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );

    db.exec("BEGIN");
    // Preserve Layer 0 archive turns that carry channelHint = channelId
    db.prepare("DELETE FROM docs WHERE channel = ? AND layer != 'archive'").run(channelId);
    db.prepare("DELETE FROM log_rows WHERE channel = ?").run(channelId);
    if (payload) {
      writeChannelPayload(insert, insertLogRow, payload);
    }
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(
      "rebuiltAt",
      new Date().toISOString(),
    );
    db.exec("COMMIT");

    return readIndexCounts(db, indexPath, true);
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* */
    }
    throw err;
  } finally {
    try {
      db.close();
    } catch {
      /* already closed on fallback */
    }
  }
}

export async function rebuildIndex(opts: { force?: boolean } = {}): Promise<IndexBuildStats> {
  const indexPath = getIndexPath();
  await fs.mkdir(path.dirname(indexPath), { recursive: true });

  // Load all vault channels concurrently BEFORE taking SQLite write lock
  const channels = await listChannels({ includeArchived: true });
  const payloads = await Promise.all(channels.map((ch) => loadChannelPayload(ch)));

  const archiveRoot = getArchiveRoot();
  const jsonlFiles = await walkJsonlFiles(archiveRoot);
  const fileStats = await Promise.all(
    jsonlFiles.map(async (file) => {
      const rel = path.relative(archiveRoot, file).replace(/\\/g, "/");
      try {
        const st = await fs.stat(file);
        return { file, rel, mtimeMs: st.mtimeMs, size: st.size };
      } catch {
        return null;
      }
    }),
  );
  const currentArchive = fileStats.filter((x): x is NonNullable<typeof x> => x !== null);

  const db = new DatabaseSync(indexPath);
  try {
    db.exec(SCHEMA_SQL);

    const prevArchiveRootRow = db
      .prepare("SELECT value FROM meta WHERE key = 'archiveRoot'")
      .get() as { value?: string } | undefined;
    const prevArchiveFilesRows = db
      .prepare("SELECT rel_path, mtime_ms, size, turn_count FROM archive_files")
      .all() as Array<{ rel_path: string; mtime_ms: number; size: number; turn_count: number }>;
    const existingArchiveDocs = (
      db.prepare("SELECT COUNT(*) AS c FROM docs WHERE layer = 'archive'").get() as { c: number }
    ).c;

    // Force full archive wipe on explicit --force, archiveRoot change, or upgrade from pre-archive_files DB
    const fullArchiveWipe =
      Boolean(opts.force) ||
      (prevArchiveRootRow?.value && prevArchiveRootRow.value !== archiveRoot) ||
      (existingArchiveDocs > 0 && prevArchiveFilesRows.length === 0);

    const prevMap = new Map(
      fullArchiveWipe ? [] : prevArchiveFilesRows.map((r) => [r.rel_path, r]),
    );
    const currentSet = new Set(currentArchive.map((f) => f.rel));
    const deletedRels = fullArchiveWipe
      ? []
      : prevArchiveFilesRows.filter((r) => !currentSet.has(r.rel_path)).map((r) => r.rel_path);
    const changedFiles = currentArchive.filter((f) => {
      const prev = prevMap.get(f.rel);
      return !prev || prev.mtime_ms !== f.mtimeMs || prev.size !== f.size;
    });

    // Read only changed/new archive JSONL files from disk BEFORE starting the write transaction
    const parsedChanged = await Promise.all(
      changedFiles.map(async (f) => {
        let raw = "";
        try {
          raw = await fs.readFile(f.file, "utf8");
        } catch {
          return { ...f, turns: [] as Array<{ docId: string; channel: string | null; partition: string; title: string; text: string; uri: string; ts: string }> };
        }
        const turns: Array<{
          docId: string;
          channel: string | null;
          partition: string;
          title: string;
          text: string;
          uri: string;
          ts: string;
        }> = [];
        const lines = raw.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]?.trim();
          if (!line) continue;
          try {
            const turn = JSON.parse(line) as ArchiveTurn;
            if (!turn.text || !turn.text.trim()) continue;
            turns.push({
              docId: `${turn.sessionId}#L${i + 1}`,
              channel: turn.channelHint || null,
              partition: turn.partition || "general",
              title: `${turn.source}/${turn.host} (${turn.role}) ${turn.sessionId}`,
              text: turn.text,
              uri: `archive://${f.rel}#L${i + 1}`,
              ts: turn.ts || "",
            });
          } catch {
            /* skip malformed jsonl line */
          }
        }
        return { ...f, turns };
      }),
    );

    const insert = db.prepare(
      `INSERT INTO docs (layer, doc_id, channel, partition, title, body, source_ref, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertLogRow = db.prepare(
      `INSERT INTO log_rows (channel, partition, log_name, row_index, row_date, row_json, num_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const delArchiveRange = db.prepare(
      "DELETE FROM docs WHERE layer = 'archive' AND source_ref >= ? AND source_ref < ?",
    );
    const upsertArchiveMeta = db.prepare(
      "INSERT OR REPLACE INTO archive_files (rel_path, mtime_ms, size, turn_count) VALUES (?, ?, ?, ?)",
    );
    const delArchiveMeta = db.prepare("DELETE FROM archive_files WHERE rel_path = ?");

    db.exec("BEGIN");
    if (fullArchiveWipe) {
      db.exec("DELETE FROM docs");
      db.exec("DELETE FROM log_rows");
      db.exec("DELETE FROM archive_files");
      db.exec("INSERT INTO docs_fts(docs_fts) VALUES('rebuild')");
    } else {
      db.exec("DELETE FROM docs WHERE layer != 'archive'");
      db.exec("DELETE FROM log_rows");
    }

    for (const payload of payloads) {
      writeChannelPayload(insert, insertLogRow, payload);
    }

    for (const rel of deletedRels) {
      delArchiveRange.run(`archive://${rel}#`, `archive://${rel}$`);
      delArchiveMeta.run(rel);
    }

    for (const f of parsedChanged) {
      if (!fullArchiveWipe && prevMap.has(f.rel)) {
        delArchiveRange.run(`archive://${f.rel}#`, `archive://${f.rel}$`);
      }
      for (const t of f.turns) {
        insert.run("archive", t.docId, t.channel, t.partition, t.title, t.text, t.uri, t.ts);
      }
      upsertArchiveMeta.run(f.rel, f.mtimeMs, f.size, f.turns.length);
    }

    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(
      "archiveRoot",
      archiveRoot,
    );
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(
      "rebuiltAt",
      new Date().toISOString(),
    );
    db.exec("COMMIT");

    return readIndexCounts(db, indexPath, !fullArchiveWipe);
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

const SEARCH_STOPWORDS = new Set([
  "a", "an", "and", "any", "are", "as", "at", "be", "been", "being", "but", "by",
  "can", "could", "did", "do", "does", "doing", "done", "for", "from", "had", "has",
  "have", "he", "her", "him", "his", "how", "i", "if", "in", "into", "is", "it",
  "its", "just", "me", "more", "most", "much", "my", "not", "of", "on", "or", "our",
  "out", "over", "really", "she", "should", "so", "some", "still", "than", "that",
  "the", "their", "them", "then", "there", "these", "they", "this", "those", "to",
  "too", "up", "very", "was", "we", "were", "what", "when", "where", "which", "who",
  "whom", "whose", "why", "will", "with", "would", "you", "your",
]);

/** Clean raw user/agent search text into normalized FTS5 tokens (strips punctuation, possessives, stopwords). */
function tokenizeSearchQuery(raw: string): string[] {
  const cleaned = (raw || "")
    .replace(/['’]s\b/gi, "")
    .replace(/["'’()*^?:,!;.()[\]{}<>/\\]+/g, " ")
    .trim();
  if (!cleaned) return [];

  const rawTokens = cleaned
    .split(/\s+/)
    .map((t) => t.replace(/^-+|-+$/g, "").trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const t of rawTokens) {
    const low = t.toLowerCase();
    if (!seen.has(low)) {
      seen.add(low);
      deduped.push(t);
    }
  }

  // Drop stopwords only if meaningful content tokens remain (preserves short literal queries)
  const content = deduped.filter((t) => !SEARCH_STOPWORDS.has(t.toLowerCase()));
  return content.length > 0 ? content : deduped;
}

/** Build a safe FTS5 MATCH expression with either AND (precision) or OR (BM25 recall backfill). */
function buildFtsMatch(tokens: string[], op: "AND" | "OR"): string {
  if (tokens.length === 0) return "";
  // Quote each token so hyphenated terms like "foo-bar" or "multi-step" never trigger FTS5 NOT syntax
  return tokens.map((t) => `"${t}"`).join(` ${op} `);
}

/** Escape special regex characters in a literal search token. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Build a highlighted snippet around the first matched query token on ONLY the final top-K rows.
 * Avoids calling SQLite's `snippet(docs_fts, ...)` across thousands of candidate rows before LIMIT.
 */
function buildHighlightSnippet(body: string, tokens: string[], maxChars = 220): string {
  const flat = (body || "").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  if (tokens.length === 0) {
    return flat.length > maxChars ? flat.slice(0, maxChars) + "…" : flat;
  }

  const patterns = tokens
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => {
      const stem = t.length > 4 ? t.slice(0, Math.max(4, t.length - 2)) : t;
      return `${escapeRegExp(stem)}[a-z0-9_'-]*`;
    });
  if (patterns.length === 0) {
    return flat.length > maxChars ? flat.slice(0, maxChars) + "…" : flat;
  }

  const re = new RegExp(`\\b(?:${patterns.join("|")})`, "gi");
  const firstMatch = re.exec(flat);
  let start = 0;
  let end = Math.min(flat.length, maxChars);
  if (firstMatch) {
    const idx = firstMatch.index;
    if (idx > Math.floor(maxChars * 0.45)) {
      start = Math.max(0, idx - Math.floor(maxChars * 0.35));
      // Snap forward to a word boundary when slicing mid-text
      const nextSpace = flat.indexOf(" ", start);
      if (nextSpace > start && nextSpace - start < 24) start = nextSpace + 1;
    }
    end = Math.min(flat.length, start + maxChars);
    if (end < flat.length) {
      const lastSpace = flat.lastIndexOf(" ", end);
      if (lastSpace > start + Math.floor(maxChars * 0.6)) end = lastSpace;
    }
  }

  let slice = flat.slice(start, end);
  re.lastIndex = 0;
  slice = slice.replace(re, (m) => `[${m}]`);
  return `${start > 0 ? "…" : ""}${slice}${end < flat.length ? "…" : ""}`;
}

export async function searchIndex(
  query: string,
  opts: {
    partition?: string;
    strictPartition?: boolean;
    channel?: string;
    layer?: "all" | "signal" | "log" | "checkpoint" | "archive" | "channel";
    after?: string;
    before?: string;
    limit?: number;
  } = {},
): Promise<SearchHit[]> {
  const indexPath = getIndexPath();
  if (!fsSync.existsSync(indexPath)) {
    await rebuildIndex();
  }
  const cleanRaw = (query || "").trim();
  const tokens = cleanRaw === "*" ? [] : tokenizeSearchQuery(cleanRaw);
  const after = opts.after?.trim() || "";
  const before = opts.before?.trim() || "";
  if (tokens.length === 0 && !after && !before) return [];

  const db = new DatabaseSync(indexPath, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  try {
    const baseWhere: string[] = [];
    const baseParams: Array<string | number> = [];

    if (opts.partition) {
      if (opts.strictPartition) {
        baseWhere.push("d.partition = ?");
        baseParams.push(opts.partition);
      } else {
        // Strict isolation across people/projects, while allowing shared general/household context
        baseWhere.push("d.partition IN (?, 'general', 'household')");
        baseParams.push(opts.partition);
      }
    }
    if (opts.channel) {
      baseWhere.push("d.channel = ?");
      baseParams.push(opts.channel);
    }
    if (opts.layer && opts.layer !== "all") {
      baseWhere.push("d.layer = ?");
      baseParams.push(opts.layer);
    }
    if (after) {
      baseWhere.push("d.timestamp >= ?");
      baseParams.push(after);
    }
    if (before) {
      baseWhere.push("d.timestamp <= ?");
      baseParams.push(normalizeBeforeBound(before));
    }

    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);

    type RawHit = {
      rowid: number;
      layer: SearchHit["layer"];
      doc_id: string;
      channel: string | null;
      partition: string;
      title: string;
      body?: string;
      snippet?: string;
      source_ref: string;
      timestamp: string;
      rank: number;
    };

    let rows: RawHit[] = [];

    if (tokens.length === 0) {
      const sql = `
        SELECT
          d.rowid,
          d.layer,
          d.doc_id,
          d.channel,
          d.partition,
          d.title,
          substr(d.body, 1, 220) AS snippet,
          d.source_ref,
          d.timestamp,
          0 AS rank
        FROM docs d
        WHERE ${baseWhere.join(" AND ")}
        ORDER BY d.timestamp DESC
        LIMIT ?
      `;
      rows = db.prepare(sql).all(...baseParams, limit) as RawHit[];
    } else {
      const runFts = (matchExpr: string, maxRows: number): RawHit[] => {
        const where = ["docs_fts MATCH ?", ...baseWhere];
        // CROSS JOIN forces SQLite to probe FTS5 first and look up docs by INTEGER PRIMARY KEY,
        // preventing the planner from scanning idx_docs_partition and doing N nested FTS5 lookups (~200x faster).
        // Snippet highlighting is deferred to JS on ONLY the final top-K rows.
        const sql = `
          SELECT
            d.rowid,
            d.layer,
            d.doc_id,
            d.channel,
            d.partition,
            d.title,
            d.body,
            d.source_ref,
            d.timestamp,
            bm25(docs_fts) AS rank
          FROM docs_fts
          CROSS JOIN docs d ON d.rowid = docs_fts.rowid
          WHERE ${where.join(" AND ")}
          ORDER BY rank ASC
          LIMIT ?
        `;
        return db.prepare(sql).all(matchExpr, ...baseParams, maxRows) as RawHit[];
      };

      // Pass 1: Precision-first strict AND (all content tokens in one document)
      rows = runFts(buildFtsMatch(tokens, "AND"), limit);

      // Pass 2: Automatic BM25-ranked OR backfill boosted by distinct matched query-term coverage
      if (tokens.length >= 2 && rows.length < limit) {
        const seen = new Set(rows.map((r) => r.rowid));
        const poolLimit = Math.min(Math.max(limit * 4, 80), 400);
        const orRows = runFts(buildFtsMatch(tokens, "OR"), poolLimit);

        // Positive coverage signal: prefer documents matching more distinct query terms, tie-break by BM25
        const stems = tokens.map((t) => {
          const low = t.toLowerCase();
          return low.length > 4 ? low.slice(0, Math.max(4, low.length - 2)) : low;
        });
        const scored = orRows
          .filter((r) => !seen.has(r.rowid))
          .map((r) => {
            const hay = `${r.title} ${r.body || ""}`.toLowerCase();
            let coverage = 0;
            for (const st of stems) {
              if (hay.includes(st)) coverage++;
            }
            return { row: r, coverage };
          })
          .sort((a, b) => b.coverage - a.coverage || a.row.rank - b.row.rank);

        for (const item of scored) {
          seen.add(item.row.rowid);
          rows.push(item.row);
          if (rows.length >= limit) break;
        }
      }
    }

    return rows.map((r) => ({
      layer: r.layer,
      id: r.doc_id,
      channel: r.channel,
      partition: r.partition,
      title: r.title,
      snippet: r.snippet ?? buildHighlightSnippet(r.body || "", tokens, 220),
      sourceRef: r.source_ref,
      timestamp: r.timestamp,
      score: Number(r.rank),
    }));
  } finally {
    db.close();
  }
}

const SAFE_COL_RE = /^[A-Za-z0-9_ -]{1,64}$/;

function assertSafeColumn(col: string): string {
  const clean = (col || "").trim();
  if (!SAFE_COL_RE.test(clean)) {
    throw new Error(`Invalid column name: "${col}"`);
  }
  return clean;
}

function jsonPath(col: string): string {
  return `$."${assertSafeColumn(col)}"`;
}

function parseNumericFilterValue(v: string | number): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const s = String(v).trim();
  if (!s) return null;
  const n = Number(s.replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

function buildWhereClauses(
  clauses: LogWhereClause[] | undefined,
  where: string[],
  params: Array<string | number>,
): void {
  if (!clauses || clauses.length === 0) return;
  const allowedOps = new Set(["=", "!=", ">", ">=", "<", "<=", "contains"]);
  for (const c of clauses) {
    if (!allowedOps.has(c.op)) {
      throw new Error(`Unsupported where operator: "${c.op}"`);
    }
    const jp = jsonPath(c.column);
    if (c.op === "contains") {
      where.push(`LOWER(COALESCE(json_extract(row_json, '${jp}'), '')) LIKE '%' || LOWER(?) || '%'`);
      params.push(String(c.value ?? ""));
      continue;
    }
    const num = parseNumericFilterValue(c.value);
    if (c.op === ">" || c.op === ">=" || c.op === "<" || c.op === "<=") {
      if (num !== null) {
        where.push(`json_extract(num_json, '${jp}') ${c.op} ?`);
        params.push(num);
      } else {
        where.push(`json_extract(row_json, '${jp}') ${c.op} ?`);
        params.push(String(c.value ?? ""));
      }
      continue;
    }
    if (c.op === "=") {
      if (typeof c.value === "number" && num !== null) {
        where.push(`(json_extract(num_json, '${jp}') = ? OR json_extract(row_json, '${jp}') = ?)`);
        params.push(num, String(c.value));
      } else {
        where.push(`LOWER(COALESCE(json_extract(row_json, '${jp}'), '')) = LOWER(?)`);
        params.push(String(c.value ?? ""));
      }
      continue;
    }
    if (c.op === "!=") {
      if (typeof c.value === "number" && num !== null) {
        where.push(`(json_extract(num_json, '${jp}') IS NULL OR json_extract(num_json, '${jp}') != ?)`);
        params.push(num);
      } else {
        where.push(`LOWER(COALESCE(json_extract(row_json, '${jp}'), '')) != LOWER(?)`);
        params.push(String(c.value ?? ""));
      }
    }
  }
}

function hasLogRowsTable(indexPath: string): boolean {
  if (!fsSync.existsSync(indexPath)) return false;
  const db = new DatabaseSync(indexPath, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'log_rows'")
      .get();
    return Boolean(row);
  } finally {
    db.close();
  }
}

/**
 * Safe, parameterized structured query over Layer 1 log tables via the derived SQLite `log_rows` table.
 * Enforces channel scoping and validates all column identifiers before compiling JSON path expressions.
 */
export async function queryLogIndex(opts: LogQueryOptions): Promise<LogQueryResult> {
  const channel = (opts.channel || "").trim();
  const logName = (opts.log || "").trim().replace(/\.md$/, "");
  if (!channel || !logName) {
    throw new Error("Both channel and log name are required for queryLogIndex.");
  }

  const indexPath = getIndexPath();
  if (!hasLogRowsTable(indexPath)) {
    await rebuildIndex();
  }

  const db = new DatabaseSync(indexPath, { readOnly: true });
  try {
    const where: string[] = ["channel = ?", "log_name = ?"];
    const params: Array<string | number> = [channel, logName];

    if (opts.after?.trim()) {
      where.push("row_date >= ?");
      params.push(opts.after.trim());
    }
    if (opts.before?.trim()) {
      where.push("row_date <= ?");
      params.push(normalizeBeforeBound(opts.before));
    }
    buildWhereClauses(opts.where, where, params);

    const whereSql = where.join(" AND ");
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);

    const hasGroupOrAgg = Boolean(opts.groupBy?.trim()) || Boolean(opts.agg && opts.agg.length > 0);
    if (hasGroupOrAgg) {
      const specs: LogAggSpec[] =
        opts.agg && opts.agg.length > 0 ? opts.agg : [{ op: "count", as: "count" }];
      const selectParts: string[] = [];
      let groupExpr: string | null = null;
      const groupByRaw = opts.groupBy?.trim();

      if (groupByRaw) {
        if (groupByRaw === "day") {
          groupExpr = "substr(row_date, 1, 10)";
        } else if (groupByRaw === "month") {
          groupExpr = "substr(row_date, 1, 7)";
        } else if (groupByRaw === "week") {
          groupExpr = "strftime('%Y-W%W', substr(row_date, 1, 10))";
        } else {
          groupExpr = `COALESCE(json_extract(row_json, '${jsonPath(groupByRaw)}'), '')`;
        }
        selectParts.push(`${groupExpr} AS group_key`);
      }

      const validAggOps = new Set(["count", "sum", "avg", "min", "max"]);
      for (let i = 0; i < specs.length; i++) {
        const s = specs[i]!;
        if (!validAggOps.has(s.op)) {
          throw new Error(`Unsupported aggregation op: "${s.op}"`);
        }
        const alias = assertSafeColumn(
          s.as || (s.column ? `${s.op}_${s.column}` : s.op),
        ).replace(/[^A-Za-z0-9_]/g, "_");
        if (s.op === "count") {
          if (s.column) {
            selectParts.push(`COUNT(json_extract(row_json, '${jsonPath(s.column)}')) AS "${alias}"`);
          } else {
            selectParts.push(`COUNT(*) AS "${alias}"`);
          }
        } else {
          if (!s.column) {
            throw new Error(`Aggregation "${s.op}" requires a column name.`);
          }
          const numExpr = `json_extract(num_json, '${jsonPath(s.column)}')`;
          if (s.op === "avg") {
            selectParts.push(`ROUND(AVG(${numExpr}), 4) AS "${alias}"`);
          } else {
            selectParts.push(`${s.op.toUpperCase()}(${numExpr}) AS "${alias}"`);
          }
        }
      }

      const groupSql = groupExpr ? `GROUP BY ${groupExpr} ORDER BY group_key ASC` : "";
      const sql = `SELECT ${selectParts.join(", ")} FROM log_rows WHERE ${whereSql} ${groupSql} LIMIT ?`;
      const rows = db.prepare(sql).all(...params, limit) as Array<Record<string, unknown>>;
      const totalRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM log_rows WHERE ${whereSql}`)
        .get(...params) as { cnt: number } | undefined;

      return {
        mode: "aggregate",
        channel,
        log: logName,
        ...(groupByRaw ? { groupBy: groupByRaw } : {}),
        totalMatched: Number(totalRow?.cnt ?? 0),
        returned: rows.length,
        rows,
      };
    }

    const totalRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM log_rows WHERE ${whereSql}`)
      .get(...params) as { cnt: number } | undefined;

    let orderSql = "ORDER BY row_date DESC, row_index DESC";
    const ord = opts.orderBy?.trim();
    if (ord === "date_asc") {
      orderSql = "ORDER BY row_date ASC, row_index ASC";
    } else if (ord === "date_desc" || !ord) {
      orderSql = "ORDER BY row_date DESC, row_index DESC";
    } else {
      const m = ord.match(/^(.+)_(asc|desc)$/i);
      if (m) {
        const jp = jsonPath(m[1]!);
        const dir = m[2]!.toUpperCase();
        orderSql = `ORDER BY COALESCE(json_extract(num_json, '${jp}'), json_extract(row_json, '${jp}')) ${dir}, row_index ${dir}`;
      }
    }

    const rawRows = db
      .prepare(
        `SELECT row_index, row_date, row_json FROM log_rows WHERE ${whereSql} ${orderSql} LIMIT ?`,
      )
      .all(...params, limit) as Array<{
      row_index: number;
      row_date: string | null;
      row_json: string;
    }>;

    const rows = rawRows.map((r) => {
      const parsed = JSON.parse(r.row_json) as Record<string, unknown>;
      return {
        _rowIndex: r.row_index,
        ...(r.row_date ? { _date: r.row_date } : {}),
        ...parsed,
      };
    });

    return {
      mode: "rows",
      channel,
      log: logName,
      totalMatched: Number(totalRow?.cnt ?? 0),
      returned: rows.length,
      rows,
    };
  } finally {
    db.close();
  }
}
