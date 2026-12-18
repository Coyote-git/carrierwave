/**
 * Layer 0 Archive — crash-safe, watermark-based incremental ingestion + `doctor` completeness checker.
 *
 * Every machine writes ONLY to its own host-namespaced directory:
 *   <CARRIER_ARCHIVE>/<host>/<source>/<YYYY-MM>/<sessionId>.jsonl
 *
 * Never relies on graceful session shutdown: reads live harness logs incrementally using
 * persisted byte/line/id watermarks in ~/.carrierwave/ingest-state.json.
 */
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  configDir,
  getArchiveRoot,
  getIndexPath,
  loadConfig,
  probePathAccess,
  slugify,
} from "./paths.js";
import { checkVault } from "./check.js";
import { listChannels, listCheckpoints } from "./vault.js";
import type { ArchiveTurn, CarrierConfig } from "./types.js";

export interface IngestState {
  version: number;
  updatedAt: string;
  hermesLastMessageId: number;
  /** Per-DB last ingested message id (supports default state.db + ~/.hermes/profiles/<name>/state.db) */
  hermesDbWatermarks: Record<string, number>;
  fileLineWatermarks: Record<string, number>;
  sessionStats: Record<
    string,
    {
      source: string;
      turns: number;
      lastTs: string;
      archiveRelPath: string;
      partition: string;
      channelHint?: string | null;
    }
  >;
}

function ingestStatePath(): string {
  return path.join(configDir(), "ingest-state.json");
}

export async function loadIngestState(): Promise<IngestState> {
  try {
    const raw = await fs.readFile(ingestStatePath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<IngestState>;
    return {
      version: parsed.version || 1,
      updatedAt: parsed.updatedAt || "",
      hermesLastMessageId: parsed.hermesLastMessageId || 0,
      hermesDbWatermarks: parsed.hermesDbWatermarks || {},
      fileLineWatermarks: parsed.fileLineWatermarks || {},
      sessionStats: parsed.sessionStats || {},
    };
  } catch {
    return {
      version: 1,
      updatedAt: "",
      hermesLastMessageId: 0,
      hermesDbWatermarks: {},
      fileLineWatermarks: {},
      sessionStats: {},
    };
  }
}

export async function saveIngestState(state: IngestState): Promise<void> {
  state.updatedAt = new Date().toISOString();
  await fs.mkdir(configDir(), { recursive: true });
  await fs.writeFile(
    ingestStatePath(),
    JSON.stringify(state, null, 2) + "\n",
    "utf8",
  );
}

function inferPartitionFromContext(
  cfg: CarrierConfig,
  fields: {
    source?: string | null;
    chat_id?: string | null;
    user_id?: string | null;
    display_name?: string | null;
    cwd?: string | null;
    title?: string | null;
    profile?: string | null;
  },
): { partition: string; channelHint: string | null } {
  // 1. User-configured explicit partition routing rules take priority
  for (const rule of cfg.partitionRoutes || []) {
    const val = fields[rule.matchField];
    if (!val) continue;
    try {
      if (new RegExp(rule.pattern, "i").test(String(val))) {
        return {
          partition: slugify(rule.partition) || "general",
          channelHint: rule.channelHint ? slugify(rule.channelHint) : null,
        };
      }
    } catch {
      /* ignore bad regex */
    }
  }

  // 2. Generic cwd fallback for CarrierWave itself
  const cwd = (fields.cwd || "").toLowerCase();
  if (cwd.includes("carrierwave")) {
    return { partition: "carrierwave", channelHint: "carrierwave" };
  }

  // 3. Messaging default (configurable via ~/.carrierwave/config.json defaultMessagingPartition)
  if (
    fields.source === "imessage" ||
    fields.source === "imsg" ||
    fields.source === "bluebubbles" ||
    fields.source === "telegram"
  ) {
    return {
      partition: slugify(cfg.defaultMessagingPartition || "general") || "general",
      channelHint: null,
    };
  }
  return { partition: "general", channelHint: null };
}

function archiveSessionRelPath(
  host: string,
  source: string,
  tsIso: string,
  sessionId: string,
): string {
  const ym = /^\d{4}-\d{2}/.test(tsIso)
    ? tsIso.slice(0, 7)
    : new Date().toISOString().slice(0, 7);
  const safeId = slugify(sessionId, 80) || "session";
  return path.join(host, slugify(source) || "unknown", ym, `${safeId}.jsonl`).replace(/\\/g, "/");
}

async function appendArchiveTurns(
  archiveRoot: string,
  relPath: string,
  turns: ArchiveTurn[],
): Promise<void> {
  if (turns.length === 0) return;
  const fullPath = path.join(archiveRoot, relPath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  const payload = turns.map((t) => JSON.stringify(t)).join("\n") + "\n";
  await fs.appendFile(fullPath, payload, "utf8");
}

// ---------------------------------------------------------------------------
// 1. Hermes state.db Adapter (covers CLI, Desktop, GUI, iMessage, Telegram, Cron)
// ---------------------------------------------------------------------------

function discoverHermesDbs(explicitDbPath?: string): Array<{ dbPath: string; profile: string }> {
  if (explicitDbPath) {
    return fsSync.existsSync(explicitDbPath)
      ? [{ dbPath: explicitDbPath, profile: "default" }]
      : [];
  }
  const out: Array<{ dbPath: string; profile: string }> = [];
  const rootDb = path.join(os.homedir(), ".hermes", "state.db");
  if (fsSync.existsSync(rootDb)) {
    out.push({ dbPath: rootDb, profile: "default" });
  }
  const profilesDir = path.join(os.homedir(), ".hermes", "profiles");
  if (fsSync.existsSync(profilesDir)) {
    try {
      for (const name of fsSync.readdirSync(profilesDir).sort()) {
        if (name.startsWith(".")) continue;
        const pDb = path.join(profilesDir, name, "state.db");
        if (fsSync.existsSync(pDb)) {
          out.push({ dbPath: pDb, profile: name });
        }
      }
    } catch {
      /* */
    }
  }
  return out;
}

async function ingestSingleHermesDb(
  state: IngestState,
  dbPath: string,
  profile: string,
  cfg: CarrierConfig,
): Promise<{ turnsAdded: number; sessionsTouched: number }> {
  const prevWatermark =
    state.hermesDbWatermarks[dbPath] ??
    (profile === "default" ? state.hermesLastMessageId : 0);

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return { turnsAdded: 0, sessionsTouched: 0 };
  }

  try {
    const rows = db
      .prepare(
        `SELECT
           m.id AS msg_id,
           m.session_id,
           m.role,
           m.content,
           m.timestamp,
           m.compacted,
           m._compressed_summary AS compressed_summary,
           s.source,
           s.user_id,
           s.chat_id,
           s.chat_type,
           s.display_name,
           s.cwd,
           s.title,
           s.profile_name,
           s.started_at
         FROM messages m
         JOIN sessions s ON s.id = m.session_id
         WHERE m.id > ?
           AND m.role IN ('user', 'assistant')
           AND m.content IS NOT NULL
           AND length(trim(m.content)) > 0
         ORDER BY m.id ASC`,
      )
      .all(prevWatermark) as Array<{
      msg_id: number;
      session_id: string;
      role: string;
      content: string;
      timestamp: number;
      compacted: number;
      compressed_summary: number;
      source: string;
      user_id: string | null;
      chat_id: string | null;
      chat_type: string | null;
      display_name: string | null;
      cwd: string | null;
      title: string | null;
      profile_name: string | null;
      started_at: number;
    }>;

    const byRelPath = new Map<string, ArchiveTurn[]>();
    const touched = new Set<string>();
    let maxMsgId = prevWatermark;
    let added = 0;

    for (const r of rows) {
      if (r.msg_id > maxMsgId) maxMsgId = r.msg_id;
      if (r.compressed_summary) continue;
      const tsIso = r.timestamp
        ? new Date(r.timestamp * 1000).toISOString()
        : r.started_at
          ? new Date(r.started_at * 1000).toISOString()
          : new Date().toISOString();

      const src =
        r.source === "imessage" || r.source === "imsg" || r.source === "bluebubbles"
          ? "imessage"
          : r.source === "telegram"
            ? "telegram"
            : "hermes";
      const effectiveProfile = profile !== "default" ? profile : r.profile_name || "default";
      const { partition, channelHint } = inferPartitionFromContext(cfg, {
        source: r.source,
        chat_id: r.chat_id,
        user_id: r.user_id,
        display_name: r.display_name,
        cwd: r.cwd,
        title: r.title,
        profile: effectiveProfile,
      });

      const scopedSessionId =
        effectiveProfile !== "default" ? `${effectiveProfile}-${r.session_id}` : r.session_id;
      const relPath = archiveSessionRelPath(cfg.host, src, tsIso, scopedSessionId);
      const turn: ArchiveTurn = {
        ts: tsIso,
        sessionId: scopedSessionId,
        source: src,
        host: cfg.host,
        partition,
        channelHint,
        role: r.role,
        text: r.content,
        meta: {
          hermesMsgId: r.msg_id,
          hermesSource: r.source,
          displayName: r.display_name || undefined,
          chatId: r.chat_id || undefined,
          cwd: r.cwd || undefined,
          title: r.title || undefined,
          profile: effectiveProfile,
        },
      };

      const bucket = byRelPath.get(relPath) || [];
      bucket.push(turn);
      byRelPath.set(relPath, bucket);
      touched.add(scopedSessionId);
      added++;

      const statKey = `${src}:${scopedSessionId}`;
      const prevStat = state.sessionStats[statKey];
      state.sessionStats[statKey] = {
        source: src,
        turns: (prevStat?.turns || 0) + 1,
        lastTs: tsIso,
        archiveRelPath: relPath,
        partition,
        channelHint,
      };
    }

    for (const [relPath, turns] of byRelPath.entries()) {
      await appendArchiveTurns(cfg.archivePath, relPath, turns);
    }

    state.hermesDbWatermarks[dbPath] = maxMsgId;
    if (profile === "default") {
      state.hermesLastMessageId = maxMsgId;
    }
    return { turnsAdded: added, sessionsTouched: touched.size };
  } finally {
    db.close();
  }
}

export async function ingestHermes(
  state: IngestState,
  opts: { dbPath?: string; cfg?: CarrierConfig } = {},
): Promise<{
  turnsAdded: number;
  sessionsTouched: number;
  dbsScanned?: number;
  skippedReason?: string;
}> {
  const cfg = opts.cfg || loadConfig();
  const dbs = discoverHermesDbs(opts.dbPath);
  if (dbs.length === 0) {
    return { turnsAdded: 0, sessionsTouched: 0, skippedReason: "no hermes state.db found" };
  }

  let turnsAdded = 0;
  let sessionsTouched = 0;
  for (const { dbPath, profile } of dbs) {
    const r = await ingestSingleHermesDb(state, dbPath, profile, cfg);
    turnsAdded += r.turnsAdded;
    sessionsTouched += r.sessionsTouched;
  }
  return { turnsAdded, sessionsTouched, dbsScanned: dbs.length };
}

// ---------------------------------------------------------------------------
// 2. Claude Code JSONL Adapter (~/.claude/projects/**/*.jsonl)
// ---------------------------------------------------------------------------

function extractClaudeText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (block && typeof block === "object") {
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string") {
          parts.push(b.text);
        }
      }
    }
    return parts.join("\n").trim();
  }
  return "";
}

async function walkMatchingFiles(
  rootDir: string,
  predicate: (fullPath: string, name: string) => boolean,
): Promise<string[]> {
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
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "subagents") continue; // Skip noisy nested subagent scratch
        stack.push(full);
      } else if (ent.isFile() && predicate(full, ent.name)) {
        out.push(full);
      }
    }
  }
  return out.sort();
}

function splitJsonlLines(raw: string): string[] {
  const lines = raw.split(/\r?\n/);
  // Newline-terminated JSONL ends with a trailing "" element; drop it so the
  // line-count watermark matches true line count and never skips the first
  // newly appended line on the next sweep.
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

export async function ingestClaudeCode(
  state: IngestState,
  opts: { projectsDir?: string; cfg?: CarrierConfig } = {},
): Promise<{ turnsAdded: number; sessionsTouched: number }> {
  const cfg = opts.cfg || loadConfig();
  const projectsDir =
    opts.projectsDir || path.join(os.homedir(), ".claude", "projects");
  const files = await walkMatchingFiles(projectsDir, (_f, name) =>
    name.endsWith(".jsonl"),
  );

  let turnsAdded = 0;
  let sessionsTouched = 0;

  for (const file of files) {
    const prevLines = state.fileLineWatermarks[file] || 0;
    let raw: string;
    try {
      raw = await fs.readFile(file, "utf8");
    } catch {
      continue;
    }
    const lines = splitJsonlLines(raw);
    if (lines.length <= prevLines) continue;

    const projectSlug = path.basename(path.dirname(file));
    const sessionId = path.basename(file, ".jsonl");
    const { partition, channelHint } = inferPartitionFromContext(cfg, {
      source: "claude-code",
      cwd: projectSlug,
    });

    const newTurns: ArchiveTurn[] = [];
    let firstTs = "";

    for (let i = prevLines; i < lines.length; i++) {
      const line = lines[i]?.trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const typ = obj.type;
        if (typ !== "user" && typ !== "assistant") continue;
        const msg = obj.message as Record<string, unknown> | undefined;
        if (!msg) continue;
        const text = extractClaudeText(msg.content);
        if (!text) continue;
        const ts = typeof obj.timestamp === "string" ? obj.timestamp : new Date().toISOString();
        if (!firstTs) firstTs = ts;
        newTurns.push({
          ts,
          sessionId,
          source: "claude-code",
          host: cfg.host,
          partition,
          channelHint,
          role: String(msg.role || typ),
          text,
          meta: { project: projectSlug },
        });
      } catch {
        /* skip malformed line */
      }
    }

    state.fileLineWatermarks[file] = lines.length;

    if (newTurns.length > 0) {
      const relPath = archiveSessionRelPath(
        cfg.host,
        "claude-code",
        firstTs || new Date().toISOString(),
        sessionId,
      );
      await appendArchiveTurns(cfg.archivePath, relPath, newTurns);
      turnsAdded += newTurns.length;
      sessionsTouched++;
      const statKey = `claude-code:${sessionId}`;
      const prev = state.sessionStats[statKey];
      state.sessionStats[statKey] = {
        source: "claude-code",
        turns: (prev?.turns || 0) + newTurns.length,
        lastTs: newTurns[newTurns.length - 1]!.ts,
        archiveRelPath: relPath,
        partition,
        channelHint,
      };
    }
  }

  return { turnsAdded, sessionsTouched };
}

// ---------------------------------------------------------------------------
// 3. Antigravity (AGY) Transcript Adapter (~/.gemini/antigravity-cli/brain/*/...)
// ---------------------------------------------------------------------------

function cleanAgyUserRequest(raw: string): string {
  const m = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return (m ? m[1]! : raw).trim();
}

export async function ingestAgy(
  state: IngestState,
  opts: { brainDir?: string; cfg?: CarrierConfig } = {},
): Promise<{ turnsAdded: number; sessionsTouched: number }> {
  const cfg = opts.cfg || loadConfig();
  const brainDir =
    opts.brainDir || path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
  if (!fsSync.existsSync(brainDir)) {
    return { turnsAdded: 0, sessionsTouched: 0 };
  }

  let convDirs: string[];
  try {
    convDirs = await fs.readdir(brainDir);
  } catch {
    return { turnsAdded: 0, sessionsTouched: 0 };
  }

  let turnsAdded = 0;
  let sessionsTouched = 0;

  for (const convId of convDirs) {
    if (convId.startsWith(".")) continue;
    const file = path.join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl");
    if (!fsSync.existsSync(file)) continue;

    const prevLines = state.fileLineWatermarks[file] || 0;
    let raw: string;
    try {
      raw = await fs.readFile(file, "utf8");
    } catch {
      continue;
    }
    const lines = splitJsonlLines(raw);
    if (lines.length <= prevLines) continue;

    const newTurns: ArchiveTurn[] = [];
    let firstTs = "";

    for (let i = prevLines; i < lines.length; i++) {
      const line = lines[i]?.trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const typ = String(obj.type || "");
        const ts = typeof obj.created_at === "string" ? obj.created_at : new Date().toISOString();
        if (typ === "USER_INPUT" && typeof obj.content === "string") {
          const text = cleanAgyUserRequest(obj.content);
          if (!text) continue;
          if (!firstTs) firstTs = ts;
          newTurns.push({
            ts,
            sessionId: convId,
            source: "agy",
            host: cfg.host,
            partition: "general",
            channelHint: null,
            role: "user",
            text,
          });
        } else if (typ === "PLANNER_RESPONSE") {
          const text =
            typeof obj.response === "string"
              ? obj.response.trim()
              : typeof obj.content === "string"
                ? obj.content.trim()
                : "";
          if (!text) continue;
          if (!firstTs) firstTs = ts;
          newTurns.push({
            ts,
            sessionId: convId,
            source: "agy",
            host: cfg.host,
            partition: "general",
            channelHint: null,
            role: "assistant",
            text,
          });
        }
      } catch {
        /* skip malformed */
      }
    }

    state.fileLineWatermarks[file] = lines.length;

    if (newTurns.length > 0) {
      const relPath = archiveSessionRelPath(
        cfg.host,
        "agy",
        firstTs || new Date().toISOString(),
        convId,
      );
      await appendArchiveTurns(cfg.archivePath, relPath, newTurns);
      turnsAdded += newTurns.length;
      sessionsTouched++;
      const statKey = `agy:${convId}`;
      const prev = state.sessionStats[statKey];
      state.sessionStats[statKey] = {
        source: "agy",
        turns: (prev?.turns || 0) + newTurns.length,
        lastTs: newTurns[newTurns.length - 1]!.ts,
        archiveRelPath: relPath,
        partition: "general",
        channelHint: null,
      };
    }
  }

  return { turnsAdded, sessionsTouched };
}

export async function runIngest(opts: {
  source?: "all" | "hermes" | "claude" | "agy";
  cfg?: CarrierConfig;
} = {}) {
  const cfg = opts.cfg || loadConfig();
  const state = await loadIngestState();
  const which = opts.source || "all";

  const results: Record<string, unknown> = {};
  if (which === "all" || which === "hermes") {
    results.hermes = await ingestHermes(state, { cfg });
  }
  if (which === "all" || which === "claude") {
    results.claude = await ingestClaudeCode(state, { cfg });
  }
  if (which === "all" || which === "agy") {
    results.agy = await ingestAgy(state, { cfg });
  }

  await saveIngestState(state);
  return {
    ok: true,
    host: cfg.host,
    archivePath: cfg.archivePath,
    results,
  };
}

// ---------------------------------------------------------------------------
// Doctor — Completeness & Hygiene Audit
// ---------------------------------------------------------------------------

export interface DoctorOptions {
  /** Optional inclusive ISO date/timestamp lower bound (YYYY-MM-DD) for listing unknotted sessions */
  since?: string;
  /** Minimum turn count for unknotted sessions (default 6; pass 1 to include short 1-5 turn chats) */
  minTurns?: number;
  /** Maximum unknotted sessions returned (default 15, or 50 when `since` is provided) */
  limit?: number;
}

function readSessionTopicPreviews(archiveAbsPath: string): {
  topicPreview: string;
  lastPromptPreview?: string;
} {
  try {
    const raw = fsSync.readFileSync(archiveAbsPath, "utf8");
    let firstUser = "";
    let lastUser = "";
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as { role?: string; text?: string };
        if (obj.role === "user" && typeof obj.text === "string" && obj.text.trim()) {
          const clean = obj.text.replace(/\s+/g, " ").trim();
          if (!firstUser) firstUser = clean;
          lastUser = clean;
        }
      } catch {
        /* ignore malformed line */
      }
    }
    const topicPreview = firstUser.length > 100 ? firstUser.slice(0, 99).trimEnd() + "…" : firstUser;
    const lastClean = lastUser.length > 80 ? lastUser.slice(0, 79).trimEnd() + "…" : lastUser;
    return {
      topicPreview,
      ...(lastClean && lastUser !== firstUser ? { lastPromptPreview: lastClean } : {}),
    };
  } catch {
    return { topicPreview: "" };
  }
}

export async function runDoctor(opts: DoctorOptions = {}) {
  const cfg = loadConfig();
  const archivePath = getArchiveRoot();
  const indexPath = getIndexPath();
  const minTurns = Math.max(1, Number.isFinite(opts.minTurns) ? Number(opts.minTurns) : 6);
  const sinceIso = opts.since?.trim() || undefined;
  const maxSessions = Math.max(
    1,
    Number.isFinite(opts.limit) ? Number(opts.limit) : sinceIso ? 50 : 15,
  );

  // Active read+write probes FIRST so EPERM/TCC lockouts fail loud cleanly instead of crashing doctor
  const accessProbes = [
    probePathAccess("vault", cfg.vaultPath, "dir"),
    probePathAccess("archive", archivePath, "dir"),
    probePathAccess("index", indexPath, "file"),
  ];
  const blockedAccess = accessProbes.filter((p) => !p.ok);
  const accessWarnings = accessProbes
    .filter((p) => p.ok && p.hint)
    .map((p) => p.hint!);
  const accessOk = blockedAccess.length === 0;
  const vaultAccessible = accessProbes[0]!.ok;

  const state = await loadIngestState();
  const vaultCheck = vaultAccessible
    ? await checkVault()
    : { ok: false, errorCount: 1, warnCount: 0, infoCount: 0, diagnostics: [] };
  const channels = vaultAccessible ? await listChannels({ includeArchived: false }) : [];

  // Collect all checkpoint sourceRefs to spot uncaptured substantive archive sessions
  const checkpointRefs = new Set<string>();
  for (const ch of channels) {
    const cps = await listCheckpoints(ch.id);
    for (const cp of cps) {
      if (cp.sourceRef) checkpointRefs.add(cp.sourceRef);
    }
  }

  // Check Hermes lag across default state.db + all profile DBs
  let hermesLag = 0;
  const hermesDbs = discoverHermesDbs();
  const hermesAvailable = hermesDbs.length > 0;
  for (const { dbPath, profile } of hermesDbs) {
    try {
      const prevWm =
        state.hermesDbWatermarks[dbPath] ??
        (profile === "default" ? state.hermesLastMessageId : 0);
      const db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db
        .prepare(
          `SELECT count(*) AS cnt FROM messages WHERE id > ? AND role IN ('user','assistant') AND content IS NOT NULL`,
        )
        .get(prevWm) as { cnt: number };
      hermesLag += row?.cnt || 0;
      db.close();
    } catch {
      /* */
    }
  }

  // Check index existence & age
  let indexExists = false;
  let indexMtime: string | null = null;
  if (fsSync.existsSync(indexPath)) {
    indexExists = true;
    indexMtime = fsSync.statSync(indexPath).mtime.toISOString();
  }

  // Find unknotted archived sessions not linked from any checkpoint
  const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
  const unknottedSessions: Array<{
    key: string;
    source: string;
    turns: number;
    lastTs: string;
    partition: string;
    archiveUri: string;
    topicPreview: string;
    lastPromptPreview?: string;
  }> = [];

  for (const [k, s] of Object.entries(state.sessionStats)) {
    if (s.turns < minTurns) continue;
    const t = Date.parse(s.lastTs);
    if (sinceIso) {
      if ((s.lastTs || "") < sinceIso) continue;
    } else if (!Number.isNaN(t) && t > twoHoursAgo) {
      continue;
    }
    const uri = `archive://${s.archiveRelPath}`;
    if (!checkpointRefs.has(uri)) {
      const previews = readSessionTopicPreviews(path.join(archivePath, s.archiveRelPath));
      unknottedSessions.push({
        key: k,
        source: s.source,
        turns: s.turns,
        lastTs: s.lastTs,
        partition: s.partition,
        archiveUri: uri,
        ...previews,
      });
    }
  }
  unknottedSessions.sort((a, b) => b.lastTs.localeCompare(a.lastTs));

  return {
    ok: accessOk && vaultCheck.ok && hermesLag === 0,
    host: cfg.host,
    vaultPath: cfg.vaultPath,
    archivePath,
    archiveExists: fsSync.existsSync(archivePath),
    access: {
      ok: accessOk,
      blocked: blockedAccess.map((p) => ({
        label: p.label,
        path: p.path,
        code: p.code,
        hint: p.hint,
      })),
      warnings: accessWarnings,
      probes: accessProbes,
    },
    indexExists,
    indexMtime,
    lastIngestAt: state.updatedAt || null,
    trackedArchiveSessions: Object.keys(state.sessionStats).length,
    hermesAvailable,
    hermesUningestedMessages: hermesLag,
    unknottedSubstantiveSessions: unknottedSessions.slice(0, maxSessions),
    vaultCheck: {
      ok: vaultCheck.ok,
      errorCount: vaultCheck.errorCount,
      warnCount: vaultCheck.warnCount,
      infoCount: vaultCheck.infoCount,
    },
  };
}
