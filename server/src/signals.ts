/**
 * Layer 2 Signals — atomic facts, decisions, hypotheses, and constraints.
 *
 * Lifecycle:
 *   capture() -> status: "provisional" (auto-landed before compaction / idle)
 *   lock()    -> status: "locked"      (human confirmed or explicitly landed)
 *   supersede -> old signal becomes status: "superseded" with supersededBy link
 *   close()   -> completed chapter / expired plan -> status: "closed"
 *   reject()  -> dismissed provisional signal -> status: "rejected"
 */
import fs from "node:fs/promises";
import { signalFile, signalsDir, slugify } from "./paths.js";
import {
  asNullableString,
  asString,
  asStringList,
  parseFrontmatter,
  serializeFrontmatter,
} from "./frontmatter.js";
import { loadChannel, saveCheckpoint } from "./vault.js";
import { isNoiseClaimBody } from "./claimNoise.js";
import type {
  Checkpoint,
  Signal,
  SignalKind,
  SignalStatus,
} from "./types.js";

function stamp(): string {
  return new Date().toISOString();
}

export function makeSignalId(aspectHint?: string): string {
  const ts = stamp().replace(/[:.]/g, "-");
  const suffix = aspectHint
    ? slugify(aspectHint, 20) || Math.random().toString(36).slice(2, 7)
    : Math.random().toString(36).slice(2, 7);
  return `sig-${ts}-${suffix}`;
}

export function makeCheckpointId(): string {
  return `chk-${stamp().replace(/[:.]/g, "-")}`;
}

/**
 * Normalize a signal key to "<partition>/<subject>/<aspect>" (+ optional "/<slot>").
 * Guarantees the partition prefix always matches the owning channel's partition.
 */
export function normalizeSignalKey(
  rawKey: string,
  partition: string,
  defaultSubject?: string,
): string {
  const part = slugify(partition) || "general";
  const subj = slugify(defaultSubject || part) || part;
  const segments = (rawKey || "")
    .split("/")
    .map((s) => slugify(s))
    .filter(Boolean);

  if (segments.length === 0) return `${part}/${subj}/general`;
  if (segments.length === 1) return `${part}/${subj}/${segments[0]}`;
  if (segments.length === 2) {
    // Could be "<subject>/<aspect>" or "<partition>/<aspect>"
    if (segments[0] === part) return `${part}/${subj}/${segments[1]}`;
    return `${part}/${segments[0]}/${segments[1]}`;
  }
  // 3+ segments: enforce partition in slot 0
  const rest = segments[0] === part ? segments.slice(1) : segments.slice(1);
  if (segments[0] !== part) {
    return [part, ...segments].slice(0, 4).join("/");
  }
  return [part, ...rest].slice(0, 4).join("/");
}

export function signalAspect(key: string): string {
  const parts = key.split("/").filter(Boolean);
  return parts[2] || parts[parts.length - 1] || "general";
}

export function isActiveStatus(status: SignalStatus): boolean {
  return status === "locked" || status === "provisional";
}

export async function loadSignal(
  channelId: string,
  signalId: string,
): Promise<Signal> {
  const raw = await fs.readFile(signalFile(channelId, signalId), "utf8");
  const { frontmatter, body } = parseFrontmatter(raw);
  return {
    id: asString(frontmatter.id, signalId),
    channel: asString(frontmatter.channel, channelId),
    domain: asString(frontmatter.domain, "general"),
    partition: asString(frontmatter.partition, ""),
    kind: (asString(frontmatter.kind, "fact") as SignalKind) || "fact",
    status: (asString(frontmatter.status, "locked") as SignalStatus) || "locked",
    key: asString(frontmatter.key, ""),
    body: body.trim(),
    summary: asNullableString(frontmatter.summary),
    pin: frontmatter.pin === true || frontmatter.pin === "true" ? true : undefined,
    sourceRef: asNullableString(frontmatter.sourceRef),
    sourceExcerpt: asNullableString(frontmatter.sourceExcerpt),
    supersedes: asNullableString(frontmatter.supersedes),
    supersededBy: asNullableString(frontmatter.supersededBy),
    checkpointId: asNullableString(frontmatter.checkpointId),
    effectiveDate: asNullableString(frontmatter.effectiveDate),
    reviewBy: asNullableString(frontmatter.reviewBy),
    tags: asStringList(frontmatter.tags),
    createdAt: asString(frontmatter.createdAt, stamp()),
    updatedAt: asString(frontmatter.updatedAt, stamp()),
    createdBy: asString(frontmatter.createdBy, "agent"),
  };
}

export async function saveSignal(signal: Signal): Promise<string> {
  await fs.mkdir(signalsDir(signal.channel), { recursive: true });
  signal.updatedAt = stamp();
  const tags = Array.from(
    new Set([
      "signal",
      `kind/${signal.kind}`,
      `status/${signal.status}`,
      `partition/${signal.partition}`,
      ...signal.tags.filter(
        (t) =>
          t !== "signal" &&
          !t.startsWith("kind/") &&
          !t.startsWith("status/") &&
          !t.startsWith("partition/"),
      ),
    ]),
  );

  const md = serializeFrontmatter(
    {
      type: "carrier-signal",
      id: signal.id,
      channel: signal.channel,
      domain: signal.domain,
      partition: signal.partition,
      kind: signal.kind,
      status: signal.status,
      key: signal.key,
      ...(signal.summary ? { summary: signal.summary } : {}),
      ...(signal.pin ? { pin: true } : {}),
      supersedes: signal.supersedes,
      supersededBy: signal.supersededBy,
      sourceRef: signal.sourceRef,
      sourceExcerpt: signal.sourceExcerpt,
      checkpointId: signal.checkpointId,
      ...(signal.effectiveDate ? { effectiveDate: signal.effectiveDate } : {}),
      reviewBy: signal.reviewBy,
      createdAt: signal.createdAt,
      updatedAt: signal.updatedAt,
      createdBy: signal.createdBy,
      tags,
    },
    signal.body.trim() + "\n",
  );
  const p = signalFile(signal.channel, signal.id);
  await fs.writeFile(p, md, "utf8");
  return p;
}

export async function listSignals(
  channelId: string,
  opts: {
    status?: SignalStatus | "active" | "all";
    kind?: SignalKind;
    key?: string;
  } = {},
): Promise<Signal[]> {
  let names: string[];
  try {
    names = await fs.readdir(signalsDir(channelId));
  } catch {
    return [];
  }
  const mdNames = names.filter((n) => n.endsWith(".md") && !n.startsWith("."));
  const loaded = await Promise.all(
    mdNames.map(async (name) => {
      const id = name.slice(0, -3);
      try {
        return await loadSignal(channelId, id);
      } catch {
        return null;
      }
    }),
  );
  const out = loaded.filter((s): s is Signal => s !== null);

  let filtered = out;
  const want = opts.status ?? "active";
  if (want === "active") {
    filtered = filtered.filter((s) => isActiveStatus(s.status));
  } else if (want !== "all") {
    filtered = filtered.filter((s) => s.status === want);
  }
  if (opts.kind) {
    filtered = filtered.filter((s) => s.kind === opts.kind);
  }
  if (opts.key) {
    filtered = filtered.filter((s) => s.key === opts.key);
  }
  return filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export interface UpsertSignalInput {
  key: string;
  body: string;
  summary?: string | null;
  pin?: boolean;
  kind?: SignalKind;
  sourceRef?: string | null;
  sourceExcerpt?: string | null;
  supersedes?: string | null;
  effectiveDate?: string | null;
  reviewBy?: string | null;
  tags?: string[];
  checkpointId?: string | null;
  createdBy?: string;
  allowNoise?: boolean;
}

/**
 * Land a new signal as either "provisional" (capture) or "locked" (lock).
 * Automatically links `supersedes` <-> `supersededBy` when an active signal shares the same key
 * (or when `supersedes` is explicitly supplied), enforcing 1-active-signal-per-key.
 */
export async function landSignal(
  channelId: string,
  input: UpsertSignalInput,
  targetStatus: "locked" | "provisional",
): Promise<{ signal: Signal; supersededIds: string[] }> {
  const ch = await loadChannel(channelId);
  const body = (input.body || "").trim();
  if (!body) throw new Error("signal body cannot be empty");
  if (!input.allowNoise && isNoiseClaimBody(body)) {
    throw new Error(`refusing noise signal body: ${body.slice(0, 80)}`);
  }

  const key = normalizeSignalKey(input.key, ch.partition);
  const now = stamp();
  const id = makeSignalId(signalAspect(key));

  // Find active signals sharing this exact key (or explicit supersedes id)
  const active = await listSignals(channelId, { status: "active" });
  const toSupersede: Signal[] = [];
  if (input.supersedes) {
    try {
      const explicit = await loadSignal(channelId, input.supersedes);
      toSupersede.push(explicit);
    } catch {
      /* explicit predecessor not found — leave link for check() */
    }
  }
  for (const existing of active) {
    if (existing.key === key && !toSupersede.some((s) => s.id === existing.id)) {
      toSupersede.push(existing);
    }
  }

  const primaryPredecessor = input.supersedes || toSupersede[0]?.id || null;

  const signal: Signal = {
    id,
    channel: ch.id,
    domain: ch.domain,
    partition: ch.partition,
    kind: input.kind || "fact",
    status: targetStatus,
    key,
    body,
    summary: input.summary ?? null,
    pin: input.pin ? true : undefined,
    sourceRef: input.sourceRef ?? null,
    sourceExcerpt: input.sourceExcerpt ?? null,
    supersedes: primaryPredecessor,
    supersededBy: null,
    checkpointId: input.checkpointId ?? null,
    effectiveDate: input.effectiveDate ?? null,
    reviewBy: input.reviewBy ?? null,
    tags: input.tags || [],
    createdAt: now,
    updatedAt: now,
    createdBy: input.createdBy || (targetStatus === "locked" ? "user" : "agent"),
  };

  await saveSignal(signal);

  const supersededIds: string[] = [];
  for (const prev of toSupersede) {
    prev.status = "superseded";
    prev.supersededBy = signal.id;
    await saveSignal(prev);
    supersededIds.push(prev.id);
  }

  return { signal, supersededIds };
}

/**
 * Capture (provisional) or Lock (verified) a batch of signals + optional sitting checkpoint.
 */
export async function commitSitting(
  channelId: string,
  opts: {
    mode: "capture" | "lock";
    signals: UpsertSignalInput[];
    title?: string;
    summary?: string;
    sourceRef?: string | null;
    createdBy?: string;
  },
): Promise<{
  checkpoint: Checkpoint | null;
  signals: Signal[];
  supersededIds: string[];
}> {
  const ch = await loadChannel(channelId);
  const status: "locked" | "provisional" =
    opts.mode === "lock" ? "locked" : "provisional";
  const checkpointId = opts.summary || opts.title ? makeCheckpointId() : null;

  const landed: Signal[] = [];
  const supersededIds: string[] = [];

  for (const s of opts.signals) {
    const res = await landSignal(
      channelId,
      {
        ...s,
        sourceRef: s.sourceRef ?? opts.sourceRef ?? null,
        checkpointId: s.checkpointId ?? checkpointId,
        createdBy: s.createdBy ?? opts.createdBy,
      },
      status,
    );
    landed.push(res.signal);
    supersededIds.push(...res.supersededIds);
  }

  let checkpoint: Checkpoint | null = null;
  if (checkpointId) {
    checkpoint = {
      id: checkpointId,
      channel: ch.id,
      partition: ch.partition,
      title: opts.title?.trim() || `${opts.mode === "lock" ? "Lock" : "Capture"} ${stamp().slice(0, 16)}`,
      timestamp: stamp(),
      sourceRef: opts.sourceRef ?? null,
      signalIds: landed.map((s) => s.id),
      summary:
        opts.summary?.trim() ||
        landed.map((s) => `- [${s.kind}] \`${s.key}\`: ${s.body.slice(0, 160)}`).join("\n"),
    };
    await saveCheckpoint(checkpoint);
  }

  return { checkpoint, signals: landed, supersededIds };
}

/**
 * Confirm existing provisional signal(s) -> status: "locked".
 */
export async function confirmProvisional(
  channelId: string,
  opts: { ids?: string[]; all?: boolean },
): Promise<Signal[]> {
  const provisional = await listSignals(channelId, { status: "provisional" });
  const targets = opts.all
    ? provisional
    : provisional.filter((s) => opts.ids?.includes(s.id));

  const updated: Signal[] = [];
  for (const sig of targets) {
    sig.status = "locked";
    await saveSignal(sig);
    updated.push(sig);
  }
  return updated;
}

/**
 * Close a completed chapter / expired plan (keeps history, removes from hot projection).
 */
export async function closeSignal(
  channelId: string,
  signalId: string,
  reason?: string,
): Promise<Signal> {
  const sig = await loadSignal(channelId, signalId);
  sig.status = "closed";
  if (reason?.trim()) {
    sig.body = `${sig.body.trim()}\n\n_Closed (${stamp().slice(0, 10)}): ${reason.trim()}_`;
  }
  await saveSignal(sig);
  return sig;
}

/**
 * Reject a provisional or erroneous signal, restoring its superseded predecessor if one exists.
 */
export async function rejectSignal(
  channelId: string,
  signalId: string,
): Promise<{ rejected: Signal; restored: Signal | null }> {
  const sig = await loadSignal(channelId, signalId);
  sig.status = "rejected";
  await saveSignal(sig);

  let restored: Signal | null = null;
  if (sig.supersedes) {
    try {
      const prev = await loadSignal(channelId, sig.supersedes);
      if (prev.supersededBy === sig.id) {
        prev.status = "locked";
        prev.supersededBy = null;
        await saveSignal(prev);
        restored = prev;
      }
    } catch {
      /* predecessor missing */
    }
  }
  return { rejected: sig, restored };
}
