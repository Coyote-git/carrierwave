/**
 * CarrierWave core types — Communications / Signals memory architecture.
 *
 * Layers:
 *   Layer 0 — Archive (immutable raw session transcripts + attachments, outside Obsidian Sync)
 *   Layer 1 — Log (append-only structured time-series tables per channel)
 *   Layer 2 — Signal + Checkpoint (atomic facts/decisions/hypotheses/constraints with provenance)
 *   Layer 3 — Projection + Directory (deterministic compiled hot views; never hand-edited)
 */

export type SignalKind = "fact" | "decision" | "hypothesis" | "constraint";

export type SignalStatus =
  | "locked"      // Confirmed / verified by human
  | "provisional" // Auto-captured; surfaced in Needs Review until locked
  | "superseded"  // Replaced by a newer signal on the same key
  | "closed"      // Completed chapter or expired plan (history only)
  | "rejected";   // Dismissed during review

export type ChannelStatus = "active" | "paused" | "archived";

export interface Signal {
  id: string;
  channel: string;
  domain: string;
  partition: string;
  kind: SignalKind;
  status: SignalStatus;
  /** Stable slot for supersession: "<partition>/<subject>/<aspect>" (+ optional "/<slot>") */
  key: string;
  body: string;
  /** Optional 1-line headline shown in projection.md when body is long (full body stays in signals/<id>.md) */
  summary?: string | null;
  /** When true, always render full body verbatim in projection.md regardless of length */
  pin?: boolean;
  /** Checkable logical URI: archive://..., vault://..., log://..., attachment://..., or chat://... */
  sourceRef: string | null;
  sourceExcerpt: string | null;
  supersedes: string | null;
  supersededBy: string | null;
  checkpointId: string | null;
  /** Optional ISO date YYYY-MM-DD when the underlying event/lab/decision actually occurred (bi-temporal vs createdAt) */
  effectiveDate?: string | null;
  /** Optional ISO date YYYY-MM-DD when a time-boxed plan/trial should be reviewed */
  reviewBy: string | null;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export interface Channel {
  id: string;
  title: string;
  domain: string;
  partition: string;
  status: ChannelStatus;
  /** Short 1-line description shown in DIRECTORY.md */
  summary: string;
  /** Explicit cross-channel links (e.g. ["general/household", "coding/tapestry"]) */
  relays: string[];
  /** Atomic rule atom ids composed into this channel's projection */
  rules: string[];
  /** Optional local repo/working directory for coding channels */
  cwd: string | null;
  /** Body markdown of channel.md (goals, sequence, reasoning notes) */
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface DomainDoc {
  id: string;
  title: string;
  summary: string;
  /** Default rule atom ids inherited by all channels in this domain */
  rules: string[];
  /** Markdown lens / how-to-think for this domain */
  body: string;
}

export interface RuleAtom {
  id: string;
  title: string;
  description: string;
  /** Optional scopes where this rule applies by default (e.g. ["global"], ["health"], ["coding"]) */
  scopes: string[];
  body: string;
}

export interface Checkpoint {
  id: string;
  channel: string;
  partition: string;
  title: string;
  timestamp: string;
  /** Logical URI pointing to Layer 0 Archive session */
  sourceRef: string | null;
  signalIds: string[];
  summary: string;
}

export interface LogTable {
  name: string;
  channel: string;
  partition: string;
  description: string;
  columns: string[];
  rows: Array<Record<string, string>>;
  notes: string;
  /** Number of recent rows to render in projection.md (default 5; 0 = cold pointer-only log) */
  projectRows?: number;
}

export type LogWhereOp = "=" | "!=" | ">" | ">=" | "<" | "<=" | "contains";

export interface LogWhereClause {
  column: string;
  op: LogWhereOp;
  value: string | number;
}

export type LogAggOp = "count" | "sum" | "avg" | "min" | "max";

export interface LogAggSpec {
  op: LogAggOp;
  column?: string;
  as?: string;
}

export interface LogQueryOptions {
  channel: string;
  log: string;
  after?: string;
  before?: string;
  where?: LogWhereClause[];
  /** Group rows by "day" | "week" | "month" | column name */
  groupBy?: string;
  agg?: LogAggSpec[];
  /** "date_desc" (default), "date_asc", or "<column>_asc" / "<column>_desc" */
  orderBy?: string;
  limit?: number;
}

export interface LogQueryResult {
  mode: "rows" | "aggregate";
  channel: string;
  log: string;
  groupBy?: string;
  totalMatched: number;
  returned: number;
  rows: Array<Record<string, unknown>>;
}

export interface ArchiveTurn {
  ts: string;
  sessionId: string;
  source: "hermes" | "imessage" | "telegram" | "claude-code" | "agy" | "grok" | "obsidian" | string;
  host: string;
  partition: string;
  channelHint?: string | null;
  role: "user" | "assistant" | "system" | "tool" | string;
  text: string;
  lineNo?: number;
  archiveUri?: string;
  meta?: Record<string, unknown>;
}

export type DiagnosticSeverity = "error" | "warn" | "info";

export interface Diagnostic {
  code:
    | "DUPLICATE_ACTIVE_KEY"
    | "BROKEN_SUPERSEDES_REF"
    | "ONE_WAY_SUPERSEDE"
    | "PARTITION_MISMATCH"
    | "CROSS_PARTITION_LEAK"
    | "MISSING_SOURCE_REF"
    | "UNRESOLVABLE_SOURCE_REF"
    | "EXPIRED_REVIEW_BY"
    | "NON_ATOMIC_BODY"
    | "NOISE_SIGNAL"
    | "KEYWORD_CONFLICT"
    | "NEAR_DUPLICATE_SIGNAL"
    | "STALE_UNREVIEWED_SIGNAL"
    | "STALE_PROJECTION"
    | "PROJECTION_OVERSIZED"
    | "INBOX_SPLIT_CANDIDATE"
    | "PROVISIONAL_PENDING";
  severity: DiagnosticSeverity;
  channel: string;
  signalId?: string;
  key?: string;
  message: string;
  relatedIds?: string[];
}

export interface SearchHit {
  layer: "signal" | "log" | "checkpoint" | "archive" | "channel";
  id: string;
  channel: string | null;
  partition: string;
  title: string;
  snippet: string;
  sourceRef: string;
  timestamp: string;
  score: number;
}

export interface CarrierConfig {
  /** Machine identifier used to namespace archive writes (e.g. "mbp", "mini") */
  host: string;
  vaultPath: string;
  archivePath: string;
  indexPath: string;
  /** Optional external Obsidian personal vault path for vault:// URI resolution */
  personalVaultPath?: string;
  /** Optional canonical shared SOUL markdown path used by scripts/sync-soul.py */
  sharedSoulPath?: string;
  /** Optional NAS rsync target for archive backup */
  nasArchivePath?: string;
  /** Optional hub rsync target (e.g. "mini:~/CarrierWaveRaw") */
  miniSyncTarget?: string;
  /**
   * Optional list of person partition slugs (e.g. ["alex", "sam"]) checked for cross-partition
   * content bleed by `carrier check`. When omitted, auto-derived from `domain: health` channels.
   */
  personPartitions?: string[];
  /** Default partition for messaging sources (iMessage/Telegram) when no partitionRoute matches */
  defaultMessagingPartition?: string;
  /** Partition routing rules for Hermes/iMessage/Telegram/Claude/AGY ingestion */
  partitionRoutes?: Array<{
    matchField: "chat_id" | "user_id" | "display_name" | "source" | "cwd" | "title" | "profile";
    pattern: string;
    partition: string;
    channelHint?: string;
  }>;
}

/** Backwards-compatible alias */
export type TapestryConfig = CarrierConfig;
