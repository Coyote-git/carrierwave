/**
 * Deterministic Alignment / Projection Compiler (Layer 3).
 *
 * `align` compiles:
 *   1. Each channel's single clean `projection.md` (ZERO surface/pack duplication,
 *      atomic rule composition, Needs Review banner, recent log tails, checkpoints, relays)
 *   2. Vault root `DIRECTORY.md` (Tier 0 always-on map + flat channel router)
 *   3. Local derived SQLite FTS5 index (`~/.carrierwave/index.db`)
 */
import fs from "node:fs/promises";
import path from "node:path";
import { channelFile, directoryFile, logsDir } from "./paths.js";
import { serializeFrontmatter } from "./frontmatter.js";
import {
  listChannels,
  listCheckpoints,
  listRuleAtoms,
  loadChannel,
  loadDomain,
  readGeneralDoc,
} from "./vault.js";
import { isActiveStatus, listSignals } from "./signals.js";
import { listLogs } from "./logs.js";
import { checkChannel, PROJECTION_WARN_CHARS } from "./check.js";
import { indexChannel, rebuildIndex } from "./index.js";
import type { Checkpoint, RuleAtom, Signal, SignalKind } from "./types.js";

const SIGNAL_INLINE_MAX_CHARS = 240;
const SIGNAL_HEADLINE_MAX_CHARS = 160;
const LOG_CELL_MAX_CHARS = 110;
const RECENT_CHECKPOINTS_VERBATIM = 4;

function stamp(): string {
  return new Date().toISOString();
}

function makeHeadline(text: string, maxChars: number): string {
  const flat = text.replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
  if (flat.length <= maxChars) return flat;
  // Prefer breaking cleanly at a sentence/clause boundary between 55% and 100% of maxChars
  const slice = flat.slice(0, maxChars);
  const minBreak = Math.floor(maxChars * 0.55);
  const sentIdx = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("; "));
  if (sentIdx >= minBreak) {
    return slice.slice(0, sentIdx + 1).trim();
  }
  const spaceIdx = slice.lastIndexOf(" ");
  const cut = spaceIdx >= minBreak ? slice.slice(0, spaceIdx) : slice;
  return cut.replace(/[,:;—–-]+$/, "").trim() + "…";
}

function formatSignalLine(s: Signal): string {
  const badge = s.status === "provisional" ? "**[PROVISIONAL]** " : "";
  const review = s.reviewBy ? ` _(reviewBy ${s.reviewBy})_` : "";
  const flatBody = s.body.replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
  const effTag =
    s.effectiveDate && !flatBody.includes(s.effectiveDate.slice(0, 10))
      ? ` _[${s.effectiveDate.slice(0, 10)}]_`
      : "";

  if (s.pin || flatBody.length <= SIGNAL_INLINE_MAX_CHARS) {
    return `- ${badge}\`${s.key}\` — ${flatBody}${effTag}${review} (\`signals/${s.id}.md\`)`;
  }

  const headline = s.summary?.trim()
    ? s.summary.replace(/\r?\n+/g, " ").trim()
    : makeHeadline(flatBody, SIGNAL_HEADLINE_MAX_CHARS);
  return `- ${badge}\`${s.key}\` — ${headline}${effTag}${review} → \`signals/${s.id}.md\``;
}

async function loadEraOverrides(channelId: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const raw = await fs.readFile(channelFile(channelId, "checkpoints", "_eras.md"), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*-\s+\*\*([^*]+)\*\*\s*[:—–-]\s*(.+)$/);
      if (m) map.set(m[1]!.trim(), m[2]!.trim());
    }
  } catch {
    /* optional cache */
  }
  return map;
}

function checkpointDate(cp: Checkpoint): string {
  if (/^\d{4}-\d{2}-\d{2}/.test(cp.timestamp)) return cp.timestamp.slice(0, 10);
  const m = cp.id.match(/(\d{4}-\d{2}-\d{2})/);
  return m ? m[1]! : "unknown";
}

function checkpointOneLine(cp: Checkpoint): string {
  // Prefer a meaningful title, otherwise first non-heading line of summary
  const title = (cp.title || "").trim();
  const isGenericTitle =
    !title ||
    title === cp.id ||
    /^\d{4}-\d{2}-\d{2}T/.test(title) ||
    /^Session\s+\d{4}-\d{2}-\d{2}/i.test(title);
  if (!isGenericTitle) {
    const cleanSummary = cp.summary
      .replace(/^#+\s*.*$/gm, "")
      .replace(/_Auto-summary[^_]*_/gi, "")
      .replace(/\r?\n+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (cleanSummary && !cleanSummary.toLowerCase().startsWith(title.toLowerCase())) {
      return makeHeadline(`${title}: ${cleanSummary}`, 180);
    }
    return makeHeadline(title, 180);
  }
  const headingMatch = cp.summary.match(/^#+\s+(.+)$/m);
  const candidate =
    headingMatch && !/^Session\s+\d{4}-\d{2}-\d{2}/i.test(headingMatch[1]!.trim())
      ? headingMatch[1]!.trim()
      : cp.summary
          .replace(/^#+\s*.*$/gm, "")
          .replace(/_Auto-summary[^_]*_/gi, "")
          .replace(/\r?\n+/g, " ")
          .replace(/\s+/g, " ")
          .trim();
  return makeHeadline(candidate || cp.id, 180);
}

/**
 * Logarithmic zero-loss checkpoint timeline:
 * - Latest RECENT_CHECKPOINTS_VERBATIM checkpoints render individually.
 * - Older checkpoints group by month (newest 2 older months stay 1-month eras;
 *   older months collapse into power-of-two multi-month eras: 2, 4, 8...).
 * - Every raw checkpoint file stays untouched on disk and is linked via expand pointer.
 */
async function formatCheckpointTimeline(
  channelId: string,
  allCheckpoints: Checkpoint[],
): Promise<string[]> {
  if (allCheckpoints.length === 0) return [];
  // allCheckpoints arrives newest-first from listCheckpoints()
  const recent = allCheckpoints.slice(0, RECENT_CHECKPOINTS_VERBATIM);
  const older = allCheckpoints.slice(RECENT_CHECKPOINTS_VERBATIM);
  const overrides = older.length > 0 ? await loadEraOverrides(channelId) : new Map<string, string>();

  const lines: string[] = [
    `## Timeline (${allCheckpoints.length} checkpoints — full files intact in \`checkpoints/\`)`,
    "",
  ];

  if (older.length > 0) {
    // Group older checkpoints by YYYY-MM (chronological oldest -> newest)
    const byMonth = new Map<string, Checkpoint[]>();
    for (const cp of [...older].reverse()) {
      const ym = checkpointDate(cp).slice(0, 7);
      const arr = byMonth.get(ym) || [];
      arr.push(cp);
      byMonth.set(ym, arr);
    }
    const months = Array.from(byMonth.keys()).sort(); // oldest -> newest

    // Logarithmic bucketing from newest older month backwards:
    // keep newest 2 older months as 1-month eras, then group older months in sizes 2, 4, 8...
    const buckets: Array<{ months: string[]; items: Checkpoint[] }> = [];
    let cursor = months.length;
    let bucketSpan = 1;
    let singlesLeft = 2;
    while (cursor > 0) {
      const span = singlesLeft > 0 ? 1 : bucketSpan;
      const start = Math.max(0, cursor - span);
      const sliceMonths = months.slice(start, cursor);
      const items = sliceMonths.flatMap((m) => byMonth.get(m) || []);
      buckets.unshift({ months: sliceMonths, items });
      cursor = start;
      if (singlesLeft > 0) {
        singlesLeft--;
        if (singlesLeft === 0) bucketSpan = 2;
      } else {
        bucketSpan *= 2;
      }
    }

    for (const b of buckets) {
      const eraKey =
        b.months.length === 1
          ? b.months[0]!
          : `${b.months[0]}..${b.months[b.months.length - 1]}`;
      const oldest = b.items[0]!;
      const newest = b.items[b.items.length - 1]!;
      let summary = overrides.get(eraKey);
      if (!summary) {
        const snippets: string[] = [];
        const seen = new Set<string>();
        for (const cp of b.items) {
          const s = checkpointOneLine(cp);
          if (!s || /^skipped:/i.test(s) || s === cp.id) continue;
          const norm = s.toLowerCase().slice(0, 32);
          if (seen.has(norm)) continue;
          seen.add(norm);
          snippets.push(makeHeadline(s, 72));
          if (snippets.length >= 3) break;
        }
        summary = snippets.length > 0 ? snippets.join("; ") : `${b.items.length} archived sessions`;
      }
      const expand =
        oldest.id === newest.id
          ? `checkpoints/${oldest.id}.md`
          : `checkpoints/${oldest.id}.md .. ${newest.id}.md (${b.items.length} files)`;
      lines.push(`- **${eraKey} (${b.items.length} checkpoints)** — ${summary} → expand: \`${expand}\``);
    }
  }

  // Render latest checkpoints oldest -> newest so the timeline reads chronologically top-to-bottom
  for (const cp of [...recent].reverse()) {
    const dt = checkpointDate(cp);
    const src = cp.sourceRef ? ` · src:\`${cp.sourceRef}\`` : "";
    lines.push(
      `- **${dt}** — ${checkpointOneLine(cp)} (\`checkpoints/${cp.id}.md\`${src})`,
    );
  }

  return lines;
}

function composeRuleAtoms(
  allRules: RuleAtom[],
  domainId: string,
  domainRuleIds: string[],
  channelRuleIds: string[],
): RuleAtom[] {
  const byId = new Map(allRules.map((r) => [r.id, r]));
  const orderedIds: string[] = [];
  const add = (id: string) => {
    if (!orderedIds.includes(id) && byId.has(id)) orderedIds.push(id);
  };

  for (const r of allRules) {
    if (r.scopes.includes("global") || r.scopes.includes(domainId)) {
      add(r.id);
    }
  }
  for (const id of domainRuleIds) add(id);
  for (const id of channelRuleIds) add(id);

  return orderedIds.map((id) => byId.get(id)!);
}

/**
 * Deterministically compile a single channel's `projection.md`.
 * Replaces both legacy `surface.md` and `context-pack.md` with one non-redundant view.
 */
export async function compileChannelProjection(
  channelId: string,
  opts: { maxChars?: number } = {},
): Promise<{
  channelId: string;
  path: string;
  chars: number;
  lockedCount: number;
  provisionalCount: number;
  logCount: number;
  warningCount: number;
}> {
  const ch = await loadChannel(channelId);
  const [domainDoc, allRules, allSignals, logs, checkpoints] = await Promise.all([
    loadDomain(ch.domain),
    listRuleAtoms(),
    listSignals(channelId, { status: "all" }),
    listLogs(channelId),
    listCheckpoints(channelId),
  ]);
  const activeRules = composeRuleAtoms(
    allRules,
    ch.domain,
    domainDoc?.rules || [],
    ch.rules,
  );

  const activeSignals = allSignals.filter((s) => isActiveStatus(s.status));
  const locked = activeSignals.filter((s) => s.status === "locked");
  const provisional = activeSignals.filter((s) => s.status === "provisional");
  const diags = await checkChannel(channelId, { channel: ch, allSignals });
  const reviewDiags = diags.filter(
    (d) =>
      d.code === "EXPIRED_REVIEW_BY" ||
      d.code === "DUPLICATE_ACTIVE_KEY" ||
      d.code === "KEYWORD_CONFLICT" ||
      d.code === "CROSS_PARTITION_LEAK" ||
      d.code === "PARTITION_MISMATCH" ||
      d.code === "INBOX_SPLIT_CANDIDATE",
  );

  const sections: string[] = [];

  const BUDGET_PLACEHOLDER = "%%BUDGET_METER%%";
  const pinnedSignals = locked.filter((s) => s.pin);
  const pinnedChars = pinnedSignals.reduce((acc, s) => acc + s.body.length, 0);

  // Header
  sections.push(
    `# Projection — ${ch.title} (\`${ch.id}\`)\n\n_Auto-compiled by \`carrier align\`. Edit signals/logs/channel.md, never hand-edit this file._\n\n> **Domain:** \`${ch.domain}\` · **Partition:** \`${ch.partition}\` · **Status:** \`${ch.status}\`${ch.cwd ? ` · **cwd:** \`${ch.cwd}\`` : ""} · ${BUDGET_PLACEHOLDER}`,
  );

  // Needs Review banner (provisional signals + expired plans + high-signal warnings)
  if (provisional.length > 0 || reviewDiags.length > 0) {
    const lines: string[] = ["## Needs Review"];
    if (provisional.length > 0) {
      lines.push(
        `\n_Ask the user in chat to confirm (\`carrier lock ${ch.id} --all\`) or tweak:_`,
      );
      for (const p of provisional) {
        lines.push(formatSignalLine(p));
      }
    }
    if (reviewDiags.length > 0) {
      lines.push("\n_Integrity & expiry flags:_");
      for (const d of reviewDiags.slice(0, 8)) {
        lines.push(`- **[${d.code}]** ${d.message}`);
      }
    }
    sections.push(lines.join("\n"));
  }

  // Composed Atomic Rules + Channel Context
  const ctxLines: string[] = ["## Operating Context"];
  if (activeRules.length > 0) {
    ctxLines.push("\n### Active Rules");
    for (const r of activeRules) {
      ctxLines.push(`- **${r.title}** (\`${r.id}\`): ${r.description || r.body.split("\n")[0]}`);
    }
  }
  if (domainDoc?.body) {
    const trimmed =
      domainDoc.body.length > 2200
        ? domainDoc.body.slice(0, 2200) + "\n…[domain lens truncated]"
        : domainDoc.body;
    ctxLines.push(`\n### Domain Lens (\`${ch.domain}\`)\n\n${trimmed}`);
  }
  if (ch.body) {
    const trimmed =
      ch.body.length > 2500
        ? ch.body.slice(0, 2500) + "\n…[channel notes truncated]"
        : ch.body;
    ctxLines.push(`\n### Channel Goals & Notes\n\n${trimmed}`);
  }
  sections.push(ctxLines.join("\n"));

  // Locked Signals (grouped cleanly by kind, zero duplication)
  const kindOrder: Array<{ kind: SignalKind; label: string }> = [
    { kind: "constraint", label: "Standing Constraints" },
    { kind: "decision", label: "Active Decisions" },
    { kind: "fact", label: "Current Facts" },
    { kind: "hypothesis", label: "Working Hypotheses" },
  ];

  const sigLines: string[] = [`## Locked Signals (${locked.length})`];
  if (locked.length === 0) {
    sigLines.push("\n_(no locked signals yet)_");
  } else {
    for (const { kind, label } of kindOrder) {
      const group = locked.filter((s) => s.kind === kind);
      if (group.length === 0) continue;
      sigLines.push(`\n### ${label} (${group.length})\n`);
      for (const s of group) {
        sigLines.push(formatSignalLine(s));
      }
    }
  }
  sections.push(sigLines.join("\n"));

  // Recent Time-Series Log Tails (Layer 1) — cold logs (projectRows: 0) render as 1-line pointers
  if (logs.length > 0) {
    const logLines: string[] = [`## Telemetry & Logs (${logs.length})`];
    const coldPointers: string[] = [];
    for (const log of logs) {
      const maxRows = typeof log.projectRows === "number" ? Math.max(0, log.projectRows) : 5;
      if (maxRows === 0) {
        const dates = log.rows
          .map((r) => (r.date || r.Date || r.timestamp || "").slice(0, 10))
          .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
          .sort();
        const span =
          dates.length >= 2
            ? `, ${dates[0]}..${dates[dates.length - 1]}`
            : dates.length === 1
              ? `, ${dates[0]}`
              : "";
        const colsPreview =
          log.columns.length > 0
            ? ` · cols: ${log.columns.slice(0, 10).join(", ")}${log.columns.length > 10 ? ", …" : ""}`
            : "";
        const desc = log.description ? ` — ${makeHeadline(log.description, 100)}` : "";
        coldPointers.push(
          `- \`logs/${log.name}.md\` (${log.rows.length} rows${span}; cold — query via \`carrier_query_log\`)${colsPreview}${desc}`,
        );
        continue;
      }

      const tail = log.rows.slice(-maxRows);
      logLines.push(
        `\n### \`logs/${log.name}.md\` (${log.rows.length} rows total; showing last ${tail.length})`,
      );
      if (log.columns.length > 0 && tail.length > 0) {
        logLines.push("");
        logLines.push(`| ${log.columns.join(" | ")} |`);
        logLines.push(`| ${log.columns.map(() => "---").join(" | ")} |`);
        for (const r of tail) {
          logLines.push(
            `| ${log.columns.map((c) => makeHeadline(r[c] ?? "", LOG_CELL_MAX_CHARS)).join(" | ")} |`,
          );
        }
      }
    }
    if (coldPointers.length > 0) {
      logLines.push("\n### Cold Log Tables (indexed in SQLite — query on demand)\n");
      logLines.push(...coldPointers);
    }
    sections.push(logLines.join("\n"));
  }

  // Logarithmic Checkpoint Timeline (Layer 2 -> Layer 0 Archive pointers; zero data loss)
  if (checkpoints.length > 0) {
    const cpLines = await formatCheckpointTimeline(ch.id, checkpoints);
    sections.push(cpLines.join("\n"));
  }

  // Explicit Relays (cross-channel links)
  if (ch.relays.length > 0) {
    const relayLines = [
      "## Explicit Relays",
      "",
      "_Cross-channel references allowed for this channel (load on demand; never merge partitions):_",
      ...ch.relays.map((r) => `- \`${r}\``),
    ];
    sections.push(relayLines.join("\n"));
  }

  let body = sections.join("\n\n---\n\n") + "\n";
  if (opts.maxChars && body.length > opts.maxChars) {
    body =
      body.slice(0, opts.maxChars) +
      `\n\n…[projection capped at ${opts.maxChars} chars; query full signals/logs via \`carrier search --partition ${ch.partition}\`]\n`;
  }

  const fmMeta = {
    type: "carrier-projection",
    version: "3.0",
    channel: ch.id,
    domain: ch.domain,
    partition: ch.partition,
    generatedAt: stamp(),
    lockedSignals: locked.length,
    provisionalSignals: provisional.length,
    logs: logs.length,
    needsReview: provisional.length + reviewDiags.length,
  };

  // Compute exact projection size including frontmatter and substitute live Letta-style budget meter
  const renderMeter = (chars: number): string => {
    const pct = Math.round((chars / PROJECTION_WARN_CHARS) * 100);
    const pinSuffix =
      pinnedSignals.length > 0
        ? ` · **Pinned:** ${pinnedSignals.length} (${pinnedChars.toLocaleString()} chars)`
        : "";
    return `**Budget:** ${chars.toLocaleString()} / ${PROJECTION_WARN_CHARS.toLocaleString()} chars (${pct}%)${pinSuffix}`;
  };

  const draft = serializeFrontmatter(fmMeta, body.replace(BUDGET_PLACEHOLDER, renderMeter(0)));
  const finalMeter = renderMeter(draft.length + 6);
  const full = serializeFrontmatter(fmMeta, body.replace(BUDGET_PLACEHOLDER, finalMeter));

  const outPath = channelFile(ch.id, "projection.md");
  await fs.writeFile(outPath, full, "utf8");

  return {
    channelId: ch.id,
    path: outPath,
    chars: full.length,
    lockedCount: locked.length,
    provisionalCount: provisional.length,
    logCount: logs.length,
    warningCount: reviewDiags.length,
  };
}

const DOMAIN_DISPLAY_ORDER = [
  "health",
  "projects",
  "career",
  "writing",
  "inbox",
];

function formatDomainTitle(domainId: string): string {
  const map: Record<string, string> = {
    health: "Health",
    projects: "Projects",
    coding: "Projects",
    career: "Career",
    writing: "Writing",
    inbox: "Inbox",
  };
  return (
    map[domainId] ||
    domainId
      .split("-")
      .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : ""))
      .join(" ")
  );
}

/**
 * Compile Tier 0 always-on `DIRECTORY.md` (~500–800 tokens: global life profile + flat channels grouped by category).
 * Storage stays 1-level flat under `channels/<id>/`; grouping happens purely in this compiled view.
 */
export async function compileDirectory(): Promise<{
  path: string;
  chars: number;
  channelCount: number;
}> {
  const rawProfile = await readGeneralDoc("profile.md");
  const profile = rawProfile.replace(/^#\s+General Profile\s*\n+/i, "").trim();
  const channels = await listChannels({ includeArchived: false });

  // Group flat channels by domain
  const grouped = new Map<string, typeof channels>();
  for (const ch of channels) {
    const arr = grouped.get(ch.domain) || [];
    arr.push(ch);
    grouped.set(ch.domain, arr);
  }

  const orderedDomains = Array.from(grouped.keys()).sort((a, b) => {
    const ia = DOMAIN_DISPLAY_ORDER.indexOf(a);
    const ib = DOMAIN_DISPLAY_ORDER.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });

  const today = stamp().slice(0, 10);
  const countLogFiles = async (chId: string): Promise<number> => {
    try {
      const names = await fs.readdir(logsDir(chId));
      return names.filter((n) => n.endsWith(".md") && !n.startsWith(".")).length;
    } catch {
      return 0;
    }
  };

  // Fetch per-channel directory stats concurrently without running O(N^2) full checkChannel or parsing all log tables
  const channelStats = new Map<
    string,
    { locked: number; prov: number; logCount: number; expired: number }
  >();
  await Promise.all(
    channels.map(async (ch) => {
      const [active, logCount] = await Promise.all([
        listSignals(ch.id, { status: "active" }),
        countLogFiles(ch.id),
      ]);
      let locked = 0;
      let prov = 0;
      let expired = 0;
      for (const s of active) {
        if (s.status === "locked") locked++;
        else if (s.status === "provisional") prov++;
        if (s.reviewBy && s.reviewBy < today) expired++;
      }
      channelStats.set(ch.id, { locked, prov, logCount, expired });
    }),
  );

  const categoryBlocks: string[] = [];
  for (const dom of orderedDomains) {
    const list = grouped.get(dom) || [];
    const rows: string[] = [
      `### ${formatDomainTitle(dom)} (\`${dom}\`)`,
      "",
      "| Channel | Partition | Signals | Logs | Review | Summary |",
      "| --- | --- | --- | --- | --- | --- |",
    ];
    for (const ch of list) {
      const st = channelStats.get(ch.id) || { locked: 0, prov: 0, logCount: 0, expired: 0 };
      const { locked, prov, logCount, expired } = st;
      const reviewCol =
        prov > 0 || expired > 0
          ? `${prov ? `${prov} prov` : ""}${prov && expired ? ", " : ""}${expired ? `${expired} exp` : ""}`
          : "—";
      const summary = (ch.summary || ch.title).replace(/\|/g, "\\|").slice(0, 110);
      rows.push(
        `| \`${ch.id}\` | \`${ch.partition}\` | ${locked} | ${logCount} | ${reviewCol} | ${summary} |`,
      );
    }
    categoryBlocks.push(rows.join("\n"));
  }

  const body = [
    "# CarrierWave Directory",
    "",
    "_Tier 0 always-on map. Infer the relevant channel from the conversation, then run `carrier open <channel>` (or read `channels/<id>/projection.md`). Folders on disk stay flat under `channels/<id>/`. Never cross partitions._",
    "",
    ...(profile ? ["## General Profile", "", profile, ""] : []),
    `## Active Channels (${channels.length})`,
    "",
    ...categoryBlocks.flatMap((b) => [b, ""]),
    "## On Demand",
    "",
    "- **Open a channel (+1 layer):** `carrier open <channel>`",
    "- **Search Archive + Logs + Signals:** `carrier search \"<query>\" --partition <partition>`",
    "- **Shared household facts:** `general/household.md`",
    "",
  ].join("\n");

  const full = serializeFrontmatter(
    {
      type: "carrier-directory",
      version: "3.0",
      generatedAt: stamp(),
      channelCount: channels.length,
    },
    body,
  );

  const outPath = directoryFile();
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, full, "utf8");
  return { path: outPath, chars: full.length, channelCount: channels.length };
}

/**
 * Full deterministic alignment: recompile projections + DIRECTORY.md + derived SQLite FTS5 index.
 */
export async function alignAll(
  opts: { channel?: string; skipIndex?: boolean; force?: boolean } = {},
) {
  const channels = opts.channel
    ? [await loadChannel(opts.channel)]
    : await listChannels({ includeArchived: false });

  const projections = await Promise.all(
    channels.map((ch) => compileChannelProjection(ch.id)),
  );
  const directory = await compileDirectory();
  const index = opts.skipIndex
    ? null
    : opts.channel && !opts.force
      ? await indexChannel(opts.channel)
      : await rebuildIndex({ force: opts.force });

  return {
    ok: true,
    alignedAt: stamp(),
    directory,
    projections,
    index,
  };
}
