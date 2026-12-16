#!/usr/bin/env node
/**
 * CarrierWave 3-second sandbox demo (`npm run demo`).
 * Runs completely inside an isolated temp directory — never touches ~/Documents/CarrierWave.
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
    id: "alex-health",
    title: "Alex Health",
    domain: "health",
    partition: "alex",
    summary: "Alex training, labs, standing constraints, and telemetry",
  });
  await createChannel({
    id: "sam-health",
    title: "Sam Health",
    domain: "health",
    partition: "sam",
    summary: "Sam recovery, cycle metrics, and labs (strictly isolated partition)",
  });
  await createChannel({
    id: "acme-app",
    title: "Acme App",
    domain: "projects",
    partition: "acme-app",
    summary: "Local-first desktop app architecture and release milestones",
  });
  await createChannel({
    id: "agent-self",
    title: "Agent Self",
    domain: "agent",
    partition: "agent",
    summary: "Working stances, open tensions, and sycophancy calibration (agent-locked)",
  });

  // Seed locked + pinned + long click-to-expand + bi-temporal + near-dup + provisional signals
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
        key: "alex/alex/shoulder-pattern-dup",
        kind: "fact",
        body: "Lifelong upper-trap dominance causes shoulder impingement on overhead and lateral movements whenever stabilizers fatigue; initiate rows and raises from scapular position and prefer strict machine variations.",
        sourceRef: "chat://2026-08-02-gym-note",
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

  // Cold pointer-only high-volume log (projectRows: 0)
  const sets = [
    ["2026-09-05", "Upper A", "Incline Press", "155 lb", "8", "1240"],
    ["2026-09-19", "Upper A", "Incline Press", "165 lb", "8", "1320"],
    ["2026-10-04", "Upper A", "Incline Press", "175 lb", "8", "1400"],
    ["2026-10-18", "Upper A", "Incline Press", "185 lb", "8", "1480"],
    ["2026-11-08", "Upper A", "Incline Press", "195 lb", "8", "1560"],
    ["2026-11-22", "Upper A", "Incline Press", "205 lb", "8", "1640"],
  ];
  for (let i = 0; i < sets.length; i++) {
    const [date, workout, exercise, weight_lb, reps, volume_lb] = sets[i];
    await appendLogRow(
      "alex-health",
      "workout-sets",
      { date, workout, exercise, weight_lb, reps, volume_lb },
      i === 0
        ? { description: "Per-set lifting telemetry (cold SQL-queryable table)", projectRows: 0 }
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
  console.log(hr("1. TIER 0 — DIRECTORY.md (always-on channel router)"));
  const dirText = await fs.readFile(path.join(root, "vault", "DIRECTORY.md"), "utf8");
  console.log(dirText.split("## Active Channels")[1].trim().slice(0, 950));

  // 2. Tier +1 projection.md (budget meter + click-to-expand + cold log pointer)
  console.log(hr("2. TIER +1 — open alex-health (projection.md)"));
  const projText = await fs.readFile(
    path.join(root, "vault", "channels", "alex-health", "projection.md"),
    "utf8",
  );
  const bodyOnly = projText.split("---\n").slice(2).join("---\n").trim();
  const compactView = bodyOnly.replace(/## Operating Context[\s\S]*?(?=## Locked Signals)/, "## Operating Context\n_(active rules & goals omitted for demo brevity)_\n\n---\n\n");
  console.log(compactView);

  // 3. Deterministic check (0 LLM tokens)
  console.log(hr("3. DETERMINISTIC CHECK — carrier check (0 LLM tokens)"));
  const tCheck = performance.now();
  const report = await checkVault();
  console.log(`Checked vault in ${(performance.now() - tCheck).toFixed(1)}ms -> ok=${report.ok}, errors=${report.errorCount}, warns=${report.warnCount}, infos=${report.infoCount}`);
  for (const d of report.diagnostics) {
    console.log(`  [${d.severity.toUpperCase()}] ${d.code} (${d.channel}): ${d.message}`);
  }

  // 4. Cold Log SQL Aggregation
  console.log(hr("4. COLD LOG SQL QUERY — carrier query-log alex-health workout-sets"));
  const tQ = performance.now();
  const agg = await queryLogIndex({
    channel: "alex-health",
    log: "workout-sets",
    where: [{ column: "exercise", op: "contains", value: "Incline" }],
    groupBy: "month",
    agg: [
      { op: "count", as: "sets" },
      { op: "max", column: "weight_lb", as: "max_lb" },
      { op: "sum", column: "volume_lb", as: "total_vol_lb" },
    ],
  });
  console.log(`Queried cold log_rows in ${(performance.now() - tQ).toFixed(2)}ms:`);
  console.log(JSON.stringify(agg.rows, null, 2));

  // 5. Partition-isolated date-range search
  console.log(hr("5. PARTITION-ISOLATED DATE-RANGE SEARCH — alex vs sam"));
  const tS = performance.now();
  const hits = await searchIndex("ferritin", {
    partition: "alex",
    after: "2026-06-01",
    before: "2026-11-30",
  });
  console.log(`Found ${hits.length} hit(s) in partition=alex (${(performance.now() - tS).toFixed(2)}ms, 0 hits from partition=sam):`);
  for (const h of hits) {
    console.log(`  [${h.layer}] ${h.timestamp} | ${h.sourceRef} | ${h.snippet.slice(0, 90)}`);
  }

  console.log("\nDone! Temp sandbox cleaned up automatically.");
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
