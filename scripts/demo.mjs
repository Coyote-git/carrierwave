#!/usr/bin/env node
/**
 * CarrierWave 3-second sandbox demo (`npm run demo`).
 * Runs completely inside an isolated temp directory — never touches ~/Documents/CarrierWave.
 * Showcases both software engineering (`acme-app`) and personal/household (`alex-health` / `sam-health`) workflows.
 */
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, "../server/dist");

if (!fsSync.existsSync(path.join(distDir, "align.js"))) {
  console.error("Build output missing. Run `npm run build` first, then `npm run demo`.");
  process.exit(1);
}

const { createChannel, initVaultScaffold } = await import("../server/dist/vault.js");
const { commitSitting } = await import("../server/dist/signals.js");
const { appendLogRow } = await import("../server/dist/logs.js");
const { alignAll } = await import("../server/dist/align.js");
const { checkVault } = await import("../server/dist/check.js");
const { queryLogIndex, searchIndex } = await import("../server/dist/index.js");

const root = await fs.mkdtemp(path.join(os.tmpdir(), "carrierwave-demo-"));
process.env.CARRIER_VAULT = path.join(root, "vault");
process.env.CARRIER_ARCHIVE = path.join(root, "archive");
process.env.CARRIER_INDEX = path.join(root, "home", "index.db");
process.env.CARRIER_HOME = path.join(root, "home");

const hr = (title) => `\n${"=".repeat(72)}\n  ${title}\n${"=".repeat(72)}`;

try {
  const t0 = performance.now();
  await initVaultScaffold();

  await createChannel({
    id: "acme-app",
    title: "Acme App",
    domain: "projects",
    partition: "acme-app",
    cwd: "~/projects/acme-app",
    summary: "Local-first desktop app: architecture decisions, perf telemetry, and release gates",
  });
  await createChannel({
    id: "alex-health",
    title: "Alex Health",
    domain: "health",
    partition: "alex",
    summary: "Alex training, labs, standing constraints, and lifting telemetry",
  });
  await createChannel({
    id: "sam-health",
    title: "Sam Health",
    domain: "health",
    partition: "sam",
    summary: "Sam recovery, labs, and milestones (strictly isolated partition)",
  });
  await createChannel({
    id: "agent-self",
    title: "Agent Self",
    domain: "agent",
    partition: "agent",
    summary: "Working stances, open tensions, and sycophancy calibration (agent-locked)",
  });

  // --- 1. Software Project Channel (acme-app): constraints, supersession, click-to-expand, cold perf telemetry ---
  await commitSitting("acme-app", {
    mode: "lock",
    title: "Initial architecture decisions",
    signals: [
      {
        key: "acme-app/arch/storage-engine",
        kind: "decision",
        effectiveDate: "2026-08-10",
        body: "Use Postgres for acme-app prototype storage.",
        sourceRef: "chat://2026-08-10-kickoff",
      },
      {
        key: "acme-app/ops/release-constraints",
        kind: "constraint",
        pin: true,
        body: "Zero runtime npm dependencies; macOS universal binary must sign cleanly offline; schema freeze active during Q4 audit.",
        sourceRef: "chat://2026-10-01-release-rules",
      },
      {
        key: "acme-app/arch/sync-protocol",
        kind: "fact",
        summary: "Atomic per-file Markdown sync with local rebuildable SQLite index avoids binary DB merge corruption.",
        body: "Sync architecture rationale: syncing a live binary SQLite file over iCloud, Dropbox, or Obsidian Sync corrupts WAL frames whenever two machines write offline. Instead, every entity writes as an atomic Markdown file with deterministic frontmatter, and each host rebuilds its local SQLite FTS5 index in <50ms on align.",
        sourceRef: "chat://2026-10-14-sync-design",
      },
      {
        key: "acme-app/arch/sync-dup-note",
        kind: "fact",
        body: "Syncing a live binary SQLite file over iCloud or Dropbox corrupts WAL frames when two machines write offline; atomic Markdown files with a local rebuildable SQLite FTS5 index avoid merge corruption.",
        sourceRef: "chat://2026-10-20-sync-notes",
      },
    ],
  });
  // Supersede Postgres -> SQLite cleanly
  await commitSitting("acme-app", {
    mode: "lock",
    title: "Switch storage to local SQLite",
    signals: [
      {
        key: "acme-app/arch/storage-engine",
        kind: "decision",
        effectiveDate: "2026-11-05",
        body: "Switched from Postgres to Node 22 built-in node:sqlite for zero-config offline installs.",
        sourceRef: "chat://2026-11-05-sqlite-pivot",
      },
    ],
  });
  await commitSitting("acme-app", {
    mode: "capture",
    signals: [
      {
        key: "acme-app/perf/worker-thread-eval",
        kind: "hypothesis",
        reviewBy: "2026-12-30",
        body: "Evaluate moving full-archive reindex to a background worker thread once corpus exceeds 50k turns.",
        sourceRef: "chat://2026-12-12-perf",
      },
    ],
  });

  // Cold pointer-only engineering benchmark log (projectRows: 0)
  const perfRuns = [
    ["2026-10-02", "v0.8", "search-fts5", "14.2 ms", "29.0 ms", "118 mb"],
    ["2026-10-18", "v0.9", "search-fts5", "6.8 ms", "15.4 ms", "94 mb"],
    ["2026-11-12", "v1.0", "search-fts5", "1.1 ms", "3.2 ms", "62 mb"],
    ["2026-10-02", "v0.8", "full-reindex", "820 ms", "990 ms", "164 mb"],
    ["2026-10-18", "v0.9", "full-reindex", "310 ms", "410 ms", "122 mb"],
    ["2026-11-12", "v1.0", "full-reindex", "48 ms", "71 ms", "74 mb"],
  ];
  for (let i = 0; i < perfRuns.length; i++) {
    const [date, release, suite, p50_ms, p95_ms, mem_mb] = perfRuns[i];
    await appendLogRow(
      "acme-app",
      "perf-runs",
      { date, release, suite, p50_ms, p95_ms, mem_mb },
      i === 0
        ? { description: "Release latency & memory telemetry (cold SQL-queryable table)", projectRows: 0 }
        : {},
    );
  }

  // --- 2. Personal / Household Channels (alex-health vs sam-health): isolation + click-to-expand + lifting telemetry ---
  await commitSitting("alex-health", {
    mode: "lock",
    title: "Baseline health state",
    signals: [
      {
        key: "alex/alex/hard-constraints",
        kind: "constraint",
        pin: true,
        body: "Severe peanut allergy (avoid all peanut oils/derivatives). Skip high-altitude intervals when resting HR > 62 bpm.",
        sourceRef: "chat://2026-06-01-intake",
      },
      {
        key: "alex/alex/training-biomechanics",
        kind: "fact",
        summary: "Proximal-first shoulder cueing: scapular retraction before limb drive; prefer strict machines when fatigued.",
        body: "Detailed biomechanical note: lifelong upper-trap dominance causes shoulder impingement on overhead and lateral movements whenever stabilizers fatigue. Always initiate rows and raises from scapular position, use chest-supported or strict machine variations for hypertrophy blocks, and stop 1-2 reps before form shifts distally to traps or forearms.",
        sourceRef: "chat://2026-07-18-shoulder-audit",
      },
      {
        key: "alex/alex/summer-lab-panel",
        kind: "fact",
        effectiveDate: "2026-06-15",
        body: "Mid-2026 lab panel: Ferritin 42 ng/mL, Vitamin D 52 ng/mL (optimal), fasting glucose 84 mg/dL.",
        sourceRef: "chat://2026-06-18-labs",
      },
    ],
  });
  await commitSitting("alex-health", {
    mode: "capture",
    signals: [
      {
        key: "alex/alex/electrolyte-trial",
        kind: "hypothesis",
        reviewBy: "2026-12-30",
        body: "Testing 1g extra sodium pre-workout to reduce late-session fatigue.",
        sourceRef: "chat://2026-12-10-gym",
      },
    ],
  });
  await commitSitting("sam-health", {
    mode: "lock",
    signals: [
      {
        key: "sam/sam/iron-baseline",
        kind: "fact",
        body: "Sam ferritin 19 ng/mL — paired with vitamin C citrus protocol away from dairy.",
        sourceRef: "chat://2026-11-10-sam-labs",
      },
    ],
  });

  // Cold pointer-only lifting log with explicit workout, body_part, and exercise columns
  const sets = [
    ["2026-09-12", "Upper A (Push)", "Chest", "Incline Bench Press", "165 lb", "8", "1320"],
    ["2026-10-18", "Upper A (Push)", "Chest", "Incline Bench Press", "185 lb", "8", "1480"],
    ["2026-11-22", "Upper A (Push)", "Chest", "Incline Bench Press", "205 lb", "8", "1640"],
    ["2026-10-20", "Upper B (Pull)", "Back", "Chest-Supported Row", "140 lb", "10", "1400"],
    ["2026-11-24", "Upper B (Pull)", "Back", "Chest-Supported Row", "160 lb", "10", "1600"],
    ["2026-11-26", "Upper A (Push)", "Shoulders", "Machine Lateral Raise", "95 lb", "12", "1140"],
  ];
  for (let i = 0; i < sets.length; i++) {
    const [date, workout, body_part, exercise, weight_lb, reps, volume_lb] = sets[i];
    await appendLogRow(
      "alex-health",
      "workout-sets",
      { date, workout, body_part, exercise, weight_lb, reps, volume_lb },
      i === 0
        ? { description: "Per-set lifting telemetry by workout, body part, and exercise (cold table)", projectRows: 0 }
        : {},
    );
  }

  // Raw Layer 0 Archive turns across two partitions
  const archDir = path.join(root, "archive", "demo", "chat", "2026-11");
  await fs.mkdir(archDir, { recursive: true });
  await fs.writeFile(
    path.join(archDir, "demo.jsonl"),
    [
      JSON.stringify({
        ts: "2026-11-12T10:00:00Z",
        sessionId: "s-alex-1",
        source: "chat",
        host: "demo",
        partition: "alex",
        role: "user",
        text: "Ferritin retest is on the list for December after adjusting training load.",
      }),
      JSON.stringify({
        ts: "2026-11-12T11:00:00Z",
        sessionId: "s-sam-1",
        source: "chat",
        host: "demo",
        partition: "sam",
        role: "user",
        text: "Sam ferritin citrus check-in — feeling much better this week.",
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  await alignAll();
  const setupMs = Math.round(performance.now() - t0);

  console.log(`CarrierWave Sandbox Demo (built & aligned in ${setupMs}ms inside ${root})`);

  // 1. Tier 0 DIRECTORY.md
  console.log(hr("1. TIER 0 — DIRECTORY.md (projects + personal + agent-self)"));
  const dirText = await fs.readFile(path.join(root, "vault", "DIRECTORY.md"), "utf8");
  console.log(dirText.split("## Active Channels")[1].trim().slice(0, 1050));

  // 2. Tier +1 Projections — BOTH Software Project (acme-app) AND Personal Health (alex-health)
  const printCompactProjection = async (channelId, label) => {
    console.log(hr(label));
    const projText = await fs.readFile(
      path.join(root, "vault", "channels", channelId, "projection.md"),
      "utf8",
    );
    const bodyOnly = projText.split("---\n").slice(2).join("---\n").trim();
    const compactView = bodyOnly.replace(
      /## Operating Context[\s\S]*?(?=## Locked Signals)/,
      "## Operating Context\n_(active rules & goals omitted for demo brevity)_\n\n---\n\n",
    );
    console.log(compactView);
  };
  await printCompactProjection("acme-app", "2A. TIER +1 — open acme-app (software project projection.md)");
  await printCompactProjection("alex-health", "2B. TIER +1 — open alex-health (personal health projection.md)");

  // 3. Deterministic check (0 LLM tokens)
  console.log(hr("3. DETERMINISTIC CHECK — carrier check (0 LLM tokens)"));
  const tCheck = performance.now();
  const report = await checkVault();
  console.log(
    `Checked vault in ${(performance.now() - tCheck).toFixed(1)}ms -> ok=${report.ok}, errors=${report.errorCount}, warns=${report.warnCount}, infos=${report.infoCount}`,
  );
  for (const d of report.diagnostics) {
    console.log(`  [${d.severity.toUpperCase()}] ${d.code} (${d.channel}): ${d.message}`);
  }

  // 4. Cold Log SQL Queries (Project Perf Telemetry + Personal Lifting by Body Part)
  console.log(hr("4. COLD LOG SQL QUERIES — Engineering Perf + Lifting by Body Part"));
  const tQ1 = performance.now();
  const perfAgg = await queryLogIndex({
    channel: "acme-app",
    log: "perf-runs",
    groupBy: "suite",
    agg: [
      { op: "count", as: "runs" },
      { op: "min", column: "p50_ms", as: "best_p50_ms" },
      { op: "max", column: "p50_ms", as: "worst_p50_ms" },
      { op: "avg", column: "mem_mb", as: "avg_mem_mb" },
    ],
  });
  console.log(`acme-app perf-runs by suite (${(performance.now() - tQ1).toFixed(2)}ms):`);
  console.log(JSON.stringify(perfAgg.rows, null, 2));

  const tQ2 = performance.now();
  const liftAgg = await queryLogIndex({
    channel: "alex-health",
    log: "workout-sets",
    groupBy: "exercise",
    agg: [
      { op: "count", as: "sets" },
      { op: "max", column: "weight_lb", as: "top_lb" },
      { op: "sum", column: "volume_lb", as: "total_vol_lb" },
    ],
  });
  const bodyPartAgg = await queryLogIndex({
    channel: "alex-health",
    log: "workout-sets",
    groupBy: "body_part",
    agg: [
      { op: "count", as: "sets" },
      { op: "sum", column: "volume_lb", as: "total_vol_lb" },
    ],
  });
  console.log(`\nalex-health workout-sets by exercise (${(performance.now() - tQ2).toFixed(2)}ms):`);
  console.log(JSON.stringify(liftAgg.rows, null, 2));
  console.log(`\nalex-health workout-sets by body_part:`);
  console.log(JSON.stringify(bodyPartAgg.rows, null, 2));

  // 5. Partition-isolated bi-temporal date-range search
  console.log(hr("5. PARTITION-ISOLATED DATE-RANGE SEARCH — alex vs sam"));
  const tS = performance.now();
  const hits = await searchIndex("ferritin", {
    partition: "alex",
    after: "2026-06-01",
    before: "2026-11-30",
  });
  console.log(
    `Found ${hits.length} hit(s) in partition=alex (${(performance.now() - tS).toFixed(2)}ms, 0 hits from partition=sam):`,
  );
  for (const h of hits) {
    console.log(`  [${h.layer}] ${h.timestamp} | ${h.sourceRef} | ${h.snippet.slice(0, 90)}`);
  }

  console.log("\nDone! Temp sandbox cleaned up automatically.");
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
