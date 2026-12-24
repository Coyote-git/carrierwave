/**
 * Deterministic vault checker (the Librarian / schema validator).
 * Catches graph drift, partition leaks, duplicate active keys, expired plans,
 * broken supersession chains, missing provenance, and keyword conflicts — zero LLM tokens.
 */
import fsSync from "node:fs";
import { channelFile, loadConfig, resolveSourceRef } from "./paths.js";
import { listChannels, loadChannel } from "./vault.js";
import { isActiveStatus, listSignals, signalAspect } from "./signals.js";
import { isNoiseClaimBody } from "./claimNoise.js";
import type { CarrierConfig, Channel, Diagnostic, Signal } from "./types.js";

// Soft ceiling below ~30k-char tool-output truncation thresholds in common CLI harnesses
export const PROJECTION_WARN_CHARS = 24_000;
const STALE_DECISION_DAYS = 90;
const JACCARD_DUP_THRESHOLD = 0.45;
const JACCARD_MIN_TOKENS = 6;
const INBOX_CLUSTER_MIN_SIGNALS = 3;
const INBOX_OVERFLOW_THRESHOLD = 5;

const GENERIC_CLUSTER_TOKENS = new Set([
  "scratch", "inbox", "general", "misc", "notes", "note", "todo", "plan", "planned",
  "project", "projects", "status", "update", "updated", "setup", "config", "system",
  "local", "machine", "default", "active", "current", "currently", "keep", "make", "work",
  "working", "built", "build", "building", "pending", "ready", "need", "needs", "want",
  "wants", "added", "create", "created", "moved", "running", "parked", "launch", "later",
  "first", "next", "done", "open", "close", "closed", "check", "review", "track", "tracking",
  "repo", "site", "file", "files", "folder", "session", "agent", "user", "users", "data",
  "list", "item", "items", "thing", "things", "time", "week", "month", "year", "today",
  "daily", "weekly", "just", "like", "some", "many", "most", "very", "much", "even",
  "back", "down", "without", "because", "since", "until", "through", "around", "between",
  "start", "started", "stop", "stopped", "change", "changed", "based", "draft", "idea", "ideas",
]);

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
  "not", "but", "has", "have", "had", "can", "will", "per", "into", "only",
  "also", "when", "more", "less", "than", "still", "been", "being", "about",
  "over", "under", "after", "before", "while", "where", "which", "their",
  "there", "these", "those", "should", "would", "could", "using", "used",
]);

function tokenizeForJaccard(text: string): Set<string> {
  const words = (text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
  return new Set(words);
}

/**
 * Deterministic channel-promotion detector for inbox / triage lanes (0 LLM tokens).
 * Flags when >= 3 active inbox signals cluster around a shared topic/key prefix, or when
 * inbox accumulates >= 5 active signals overall so it stays a triage bucket rather than a junk drawer.
 */
function detectInboxSplitCandidates(channel: Channel, active: Signal[]): Diagnostic[] {
  if (channel.id !== "inbox" && channel.domain !== "inbox") return [];
  if (active.length < INBOX_CLUSTER_MIN_SIGNALS) return [];

  const out: Diagnostic[] = [];
  const clusteredIds = new Set<string>();

  // 1. Key-prefix topic clusters: e.g. scratch/<topic>/<slug>
  const byTopic = new Map<string, Signal[]>();
  for (const s of active) {
    const parts = (s.key || "").split("/").filter(Boolean);
    const topic = parts.length >= 3 ? parts[1]!.toLowerCase() : "";
    if (!topic || topic.length < 3 || GENERIC_CLUSTER_TOKENS.has(topic)) continue;
    const arr = byTopic.get(topic) || [];
    arr.push(s);
    byTopic.set(topic, arr);
  }
  for (const [topic, list] of byTopic.entries()) {
    if (list.length >= INBOX_CLUSTER_MIN_SIGNALS) {
      for (const s of list) clusteredIds.add(s.id);
      const keys = list.slice(0, 5).map((s) => `\`${s.key}\``).join(", ");
      out.push({
        code: "INBOX_SPLIT_CANDIDATE",
        severity: "warn",
        channel: channel.id,
        relatedIds: list.map((s) => s.id),
        message: `Inbox has ${list.length} active signals under topic \`${topic}\` (${keys}). Consider promoting to a dedicated channel via \`carrier_channel_new\` and rehoming them.`,
      });
    }
  }

  // 2. Shared-keyword clusters across remaining unclustered signals
  const remaining = active.filter((s) => !clusteredIds.has(s.id));
  if (remaining.length >= INBOX_CLUSTER_MIN_SIGNALS) {
    const tokenHits = new Map<string, Signal[]>();
    for (const s of remaining) {
      const toks = tokenizeForJaccard(`${s.key} ${s.body}`);
      for (const tok of toks) {
        if (tok.length < 4 || GENERIC_CLUSTER_TOKENS.has(tok)) continue;
        const arr = tokenHits.get(tok) || [];
        arr.push(s);
        tokenHits.set(tok, arr);
      }
    }
    const ranked = [...tokenHits.entries()]
      .filter(([, list]) => list.length >= INBOX_CLUSTER_MIN_SIGNALS)
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));

    for (const [tok, list] of ranked) {
      const fresh = list.filter((s) => !clusteredIds.has(s.id));
      if (fresh.length < INBOX_CLUSTER_MIN_SIGNALS) continue;
      for (const s of fresh) clusteredIds.add(s.id);
      const keys = fresh.slice(0, 5).map((s) => `\`${s.key}\``).join(", ");
      out.push({
        code: "INBOX_SPLIT_CANDIDATE",
        severity: "warn",
        channel: channel.id,
        relatedIds: fresh.map((s) => s.id),
        message: `Inbox has ${fresh.length} signals clustering around "${tok}" (${keys}). Consider creating a dedicated channel via \`carrier_channel_new\` and rehoming them.`,
      });
    }
  }

  // 3. General inbox overflow nudge when >= 5 active signals exist without a single topic cluster
  if (out.length === 0 && active.length >= INBOX_OVERFLOW_THRESHOLD) {
    out.push({
      code: "INBOX_SPLIT_CANDIDATE",
      severity: "warn",
      channel: channel.id,
      relatedIds: active.map((s) => s.id),
      message: `Inbox has ${active.length} active signals (threshold: ${INBOX_OVERFLOW_THRESHOLD}). Review for recurring topics to promote into dedicated channels via \`carrier_channel_new\`.`,
    });
  }

  return out;
}

/**
 * Deterministic Jaccard near-duplicate detector across active signals in a channel (0 LLM tokens).
 * Catches overlapping signals stored under different keys so they can be merged cleanly.
 */
function detectNearDuplicates(channel: Channel, active: Signal[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  const tokenSets = active.map((s) => ({ sig: s, tokens: tokenizeForJaccard(s.body) }));

  for (let i = 0; i < tokenSets.length; i++) {
    const a = tokenSets[i]!;
    if (a.tokens.size < JACCARD_MIN_TOKENS) continue;
    for (let j = i + 1; j < tokenSets.length; j++) {
      const b = tokenSets[j]!;
      if (b.tokens.size < JACCARD_MIN_TOKENS) continue;
      if (a.sig.key === b.sig.key) continue; // handled by DUPLICATE_ACTIVE_KEY

      let intersection = 0;
      for (const tok of a.tokens) {
        if (b.tokens.has(tok)) intersection++;
      }
      const union = a.tokens.size + b.tokens.size - intersection;
      if (union === 0) continue;
      const jaccard = intersection / union;
      if (jaccard >= JACCARD_DUP_THRESHOLD) {
        const pct = Math.round(jaccard * 100);
        out.push({
          code: "NEAR_DUPLICATE_SIGNAL",
          severity: "warn",
          channel: channel.id,
          signalId: a.sig.id,
          key: a.sig.key,
          relatedIds: [b.sig.id],
          message: `Possible near-duplicate (${pct}% token overlap): \`${a.sig.key}\` overlaps with \`${b.sig.key}\`. Consider consolidating into one canonical signal.`,
        });
      }
    }
  }
  return out;
}

async function resolvePersonPartitions(cfg: CarrierConfig): Promise<Set<string>> {
  if (cfg.personPartitions && cfg.personPartitions.length > 0) {
    return new Set(cfg.personPartitions.map((p) => p.toLowerCase()));
  }
  const channels = await listChannels({ includeArchived: true });
  const set = new Set<string>();
  for (const ch of channels) {
    if (ch.domain === "health" && ch.partition && !["general", "main"].includes(ch.partition)) {
      set.add(ch.partition.toLowerCase());
    }
  }
  return set;
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Detect likely cross-partition data leakage inside person-partitioned channels.
 * Example: an "Alex side (per daily log): ..." paragraph sitting inside partition: sam.
 */
function detectCrossPartitionLeak(
  channel: Channel,
  sig: Signal,
  personPartitions: Set<string>,
): string | null {
  if (!personPartitions.has(channel.partition.toLowerCase())) return null;
  const lower = sig.body.toLowerCase();
  for (const other of personPartitions) {
    if (other === channel.partition.toLowerCase()) continue;
    // Flag explicit section-level bleed ("alex side", "alex stack:", "sam protocol:")
    // while ignoring benign relational mentions ("alex snoring", "sam report").
    const leakRe = new RegExp(
      `\\b${other}\\s+(side|stack|protocol|supplement|doses?|labs?|panel)\\b|\\b${other}\\s*:\\s*\\d`,
      "i",
    );
    if (leakRe.test(lower)) {
      return other;
    }
  }
  return null;
}

/**
 * Detect potential semantic contradictions when a recently updated active signal on aspect X
 * has another older active signal in the same channel mentioning X (e.g. `protocol-a` updated
 * to "start next month" while `near-term-plan` still says "Held: ... protocol-a").
 */
function detectKeywordConflicts(channel: Channel, active: Signal[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  const holdRe = /\b(held|hold|paused|not started|stopped|off)\b/i;
  const startRe = /\b(start(?:ing)?|active|live|running|daily|confirmed)\b/i;

  for (const sig of active) {
    const aspect = signalAspect(sig.key);
    if (!aspect || aspect.length < 5 || /^(general|main|plan|notes|status|summary)$/.test(aspect)) {
      continue;
    }
    const aspectToken = aspect.replace(/-/g, "[-\\s]?");
    let aspectRe: RegExp;
    try {
      aspectRe = new RegExp(`\\b${aspectToken}\\b`, "i");
    } catch {
      continue;
    }
    const sigStarts = startRe.test(sig.body) && !holdRe.test(sig.body.slice(0, 120));
    const sigHolds = holdRe.test(sig.body.slice(0, 120));

    for (const other of active) {
      if (other.id === sig.id || other.key === sig.key) continue;
      // Only flag when `other` is older than `sig` (tie-break by createdAt then id)
      const cmp =
        other.updatedAt.localeCompare(sig.updatedAt) ||
        other.createdAt.localeCompare(sig.createdAt) ||
        other.id.localeCompare(sig.id);
      if (cmp >= 0) continue;
      if (!aspectRe.test(other.body)) continue;

      const otherHolds = holdRe.test(other.body);
      const otherStarts = startRe.test(other.body);

      if ((sigStarts && otherHolds) || (sigHolds && otherStarts)) {
        out.push({
          code: "KEYWORD_CONFLICT",
          severity: "warn",
          channel: channel.id,
          signalId: other.id,
          key: other.key,
          relatedIds: [sig.id],
          message: `Possible stale contradiction: newer signal \`${sig.key}\` (${sig.updatedAt.slice(0, 10)}) may conflict with older active signal \`${other.key}\` (${other.updatedAt.slice(0, 10)}) mentioning "${aspect}".`,
        });
      }
    }
  }
  return out;
}

export interface CheckChannelContext {
  cfg?: CarrierConfig;
  channel?: Channel;
  allSignals?: Signal[];
  personPartitions?: Set<string>;
}

export async function checkChannel(
  channelId: string,
  ctx: CheckChannelContext = {},
): Promise<Diagnostic[]> {
  const cfg = ctx.cfg ?? loadConfig();
  const channel = ctx.channel ?? (await loadChannel(channelId));
  const personPartitions = ctx.personPartitions ?? (await resolvePersonPartitions(cfg));
  const all = ctx.allSignals ?? (await listSignals(channelId, { status: "all" }));
  const active = all.filter((s) => isActiveStatus(s.status));
  const byId = new Map(all.map((s) => [s.id, s]));
  const diags: Diagnostic[] = [];
  const today = todayIso();

  // 1. Duplicate active keys
  const activeByKey = new Map<string, Signal[]>();
  for (const s of active) {
    if (!s.key) continue;
    const arr = activeByKey.get(s.key) || [];
    arr.push(s);
    activeByKey.set(s.key, arr);
  }
  for (const [key, list] of activeByKey.entries()) {
    if (list.length > 1) {
      diags.push({
        code: "DUPLICATE_ACTIVE_KEY",
        severity: "error",
        channel: channel.id,
        key,
        relatedIds: list.map((s) => s.id),
        message: `${list.length} active signals share key \`${key}\` (${list.map((s) => s.id).join(", ")}). Supersede or merge so only one is active.`,
      });
    }
  }

  for (const s of all) {
    // 2. Partition integrity
    if (s.partition !== channel.partition) {
      diags.push({
        code: "PARTITION_MISMATCH",
        severity: "error",
        channel: channel.id,
        signalId: s.id,
        key: s.key,
        message: `Signal partition \`${s.partition}\` does not match channel partition \`${channel.partition}\`.`,
      });
    } else if (s.key && !s.key.startsWith(`${channel.partition}/`)) {
      diags.push({
        code: "PARTITION_MISMATCH",
        severity: "warn",
        channel: channel.id,
        signalId: s.id,
        key: s.key,
        message: `Signal key \`${s.key}\` does not start with partition prefix \`${channel.partition}/\`.`,
      });
    }

    // 3. Supersession chain integrity
    if (s.supersedes) {
      const prev = byId.get(s.supersedes);
      if (!prev) {
        diags.push({
          code: "BROKEN_SUPERSEDES_REF",
          severity: "warn",
          channel: channel.id,
          signalId: s.id,
          key: s.key,
          message: `Signal references missing predecessor \`${s.supersedes}\`.`,
        });
      } else if (prev.status !== "superseded" || prev.supersededBy !== s.id) {
        diags.push({
          code: "ONE_WAY_SUPERSEDE",
          severity: "error",
          channel: channel.id,
          signalId: s.id,
          relatedIds: [prev.id],
          message: `Signal supersedes \`${prev.id}\`, but predecessor has status=\`${prev.status}\` and supersededBy=\`${prev.supersededBy}\`.`,
        });
      }
    }

    if (!isActiveStatus(s.status)) continue;

    // 4. Provisional pending review
    if (s.status === "provisional") {
      diags.push({
        code: "PROVISIONAL_PENDING",
        severity: "info",
        channel: channel.id,
        signalId: s.id,
        key: s.key,
        message: `Provisional signal \`${s.key}\` awaiting confirmation (lock or reject).`,
      });
    }

    // 5. Cross-partition content bleed
    const leaked = detectCrossPartitionLeak(channel, s, personPartitions);
    if (leaked) {
      diags.push({
        code: "CROSS_PARTITION_LEAK",
        severity: "warn",
        channel: channel.id,
        signalId: s.id,
        key: s.key,
        message: `Signal in partition \`${channel.partition}\` appears to contain section-level data for partition \`${leaked}\`. Split into separate partitions or general/household.`,
      });
    }

    // 6. Provenance check
    if (!s.sourceRef) {
      diags.push({
        code: "MISSING_SOURCE_REF",
        severity: "warn",
        channel: channel.id,
        signalId: s.id,
        key: s.key,
        message: `Active signal \`${s.key}\` has no sourceRef provenance pointer.`,
      });
    } else {
      const resolved = resolveSourceRef(s.sourceRef, cfg);
      if (resolved.checkable && (!resolved.filePath || !fsSync.existsSync(resolved.filePath))) {
        diags.push({
          code: "UNRESOLVABLE_SOURCE_REF",
          severity: "warn",
          channel: channel.id,
          signalId: s.id,
          key: s.key,
          message: `sourceRef \`${s.sourceRef}\` does not resolve to an existing file on disk.`,
        });
      }
    }

    // 7. Expired time-boxed reviewBy date + 90-day staleness nudge for unreviewed decisions/hypotheses
    if (s.reviewBy && s.reviewBy < today) {
      diags.push({
        code: "EXPIRED_REVIEW_BY",
        severity: "warn",
        channel: channel.id,
        signalId: s.id,
        key: s.key,
        message: `Signal \`${s.key}\` passed reviewBy date ${s.reviewBy}. Confirm, update, or close.`,
      });
    } else if (
      s.status === "locked" &&
      !s.reviewBy &&
      (s.kind === "decision" || s.kind === "hypothesis")
    ) {
      const refIso = s.updatedAt || s.createdAt;
      const ts = Date.parse(refIso);
      if (Number.isFinite(ts)) {
        const ageDays = Math.floor((Date.now() - ts) / 86_400_000);
        if (ageDays > STALE_DECISION_DAYS) {
          diags.push({
            code: "STALE_UNREVIEWED_SIGNAL",
            severity: "info",
            channel: channel.id,
            signalId: s.id,
            key: s.key,
            message: `${s.kind} \`${s.key}\` has been untouched for ${ageDays}d (no reviewBy). Confirm still active or \`carrier close\`.`,
          });
        }
      }
    }

    // 8. Atomicity & noise hygiene
    if (isNoiseClaimBody(s.body)) {
      diags.push({
        code: "NOISE_SIGNAL",
        severity: "warn",
        channel: channel.id,
        signalId: s.id,
        key: s.key,
        message: `Signal \`${s.key}\` looks like transcript/admin noise: "${s.body.slice(0, 70)}".`,
      });
    } else if (s.body.length > 750) {
      diags.push({
        code: "NON_ATOMIC_BODY",
        severity: "warn",
        channel: channel.id,
        signalId: s.id,
        key: s.key,
        message: `Signal \`${s.key}\` is ${s.body.length} chars (non-atomic composite). Consider splitting into atomic signals or moving tabular data to logs/.`,
      });
    }
  }

  // 9. Keyword contradiction, Jaccard near-duplicate, and inbox channel-promotion checks
  diags.push(...detectKeywordConflicts(channel, active));
  diags.push(...detectNearDuplicates(channel, active));
  diags.push(...detectInboxSplitCandidates(channel, active));

  // 10. Projection size budget warning (avoid ~30k-char harness tool-output truncation)
  const projPath = channelFile(channel.id, "projection.md");
  if (fsSync.existsSync(projPath)) {
    try {
      const projChars = fsSync.readFileSync(projPath, "utf8").length;
      if (projChars > PROJECTION_WARN_CHARS) {
        diags.push({
          code: "PROJECTION_OVERSIZED",
          severity: "warn",
          channel: channel.id,
          message: `projection.md is ${projChars.toLocaleString()} chars (exceeds ${PROJECTION_WARN_CHARS.toLocaleString()}-char harness-safe budget). Consider tightening verbose signals or moving detail to Obsidian notes with sourceRef.`,
        });
      }
    } catch {
      /* ignore unreadable projection */
    }
  }

  return diags;
}

export async function checkVault(opts: { channel?: string } = {}): Promise<{
  ok: boolean;
  errorCount: number;
  warnCount: number;
  infoCount: number;
  diagnostics: Diagnostic[];
}> {
  const cfg = loadConfig();
  const allChannels = await listChannels({ includeArchived: true });
  const personPartitions = cfg.personPartitions && cfg.personPartitions.length > 0
    ? new Set(cfg.personPartitions.map((p) => p.toLowerCase()))
    : new Set(
        allChannels
          .filter((ch) => ch.domain === "health" && ch.partition && !["general", "main"].includes(ch.partition))
          .map((ch) => ch.partition.toLowerCase()),
      );

  const channels = opts.channel
    ? [await loadChannel(opts.channel)]
    : allChannels.filter((ch) => ch.status !== "archived");

  const perChannel = await Promise.all(
    channels.map((ch) => checkChannel(ch.id, { cfg, channel: ch, personPartitions })),
  );
  const diagnostics = perChannel.flat();

  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warnCount = diagnostics.filter((d) => d.severity === "warn").length;
  const infoCount = diagnostics.filter((d) => d.severity === "info").length;

  return {
    ok: errorCount === 0,
    errorCount,
    warnCount,
    infoCount,
    diagnostics,
  };
}
