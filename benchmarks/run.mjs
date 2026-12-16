#!/usr/bin/env node
/**
 * CarrierWave Reproducible Memory Benchmark (`npm run bench`).
 *
 * Compares two local zero-cloud retrieval paradigms across 20 realistic personal-agent traps:
 *   1. Baseline: Raw Transcript SQLite FTS5 (unpartitioned verbatim chat logs queried by prompt terms)
 *   2. CarrierWave: Compiled Projections (DIRECTORY -> projection.md) + Partitioned SQLite FTS5 + Cold log_rows SQL
 *
 * Evaluates 4 failure modes standard QA benchmarks under-test (5 cases each = 20 cases):
 *   A. Ambient Constraint Recall (user prompt does NOT name the hidden constraint keyword)
 *   B. Supersession & Current Truth (multiple historical revisions in transcripts; top-1 must be current truth)
 *   C. Hard Partition Isolation (shared household/project keywords must yield 0 cross-partition bleed)
 *   D. Cold Telemetry Math & Bi-Temporal Ranges (AVG/MAX/SUM on unit-bearing logs + effectiveDate lookups)
 *
 * Zero LLM calls, zero external APIs, 100% deterministic and reproducible on any Node 22+ machine.
 */
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, "../server/dist");

if (!fsSync.existsSync(path.join(distDir, "align.js"))) {
  console.error("Build output missing. Run `npm run build` first, then `npm run bench`.");
  process.exit(1);
}

const { createChannel, initVaultScaffold } = await import("../server/dist/vault.js");
const { commitSitting } = await import("../server/dist/signals.js");
const { appendLogRow } = await import("../server/dist/logs.js");
const { alignAll } = await import("../server/dist/align.js");
const { queryLogIndex, searchIndex } = await import("../server/dist/index.js");

const STOP = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "can", "should",
  "what", "when", "where", "how", "about", "into", "have", "has", "today", "some", "grab",
  "any", "all", "our", "your", "you", "my", "me", "i", "a", "an", "to", "of", "in", "on", "is",
  "it", "or", "be", "do", "we", "at", "by", "if", "ready", "feeling", "thinking",
]);

function extractKeywords(prompt) {
  return prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP.has(w));
}

function buildBaselineDb(dbPath, turns) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE turns (rowid INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, partition TEXT, text TEXT);
    CREATE VIRTUAL TABLE turns_fts USING fts5(text, content='turns', content_rowid='rowid', tokenize='porter unicode61');
    CREATE TRIGGER turns_ai AFTER INSERT ON turns BEGIN
      INSERT INTO turns_fts(rowid, text) VALUES (new.rowid, new.text);
    END;
  `);
  const ins = db.prepare("INSERT INTO turns (ts, partition, text) VALUES (?, ?, ?)");
  for (const t of turns) ins.run(t.ts, t.partition, t.text);
  return db;
}

function queryBaselineFts(db, prompt, limit = 5) {
  const toks = extractKeywords(prompt);
  if (toks.length === 0) return [];
  const q = toks.map((t) => `"${t}"`).join(" OR ");
  return db
    .prepare(
      `SELECT t.ts, t.partition, t.text, bm25(turns_fts) AS rank
       FROM turns_fts JOIN turns t ON t.rowid = turns_fts.rowid
       WHERE turns_fts MATCH ?
       ORDER BY rank ASC LIMIT ?`,
    )
    .all(q, limit);
}

const root = await fs.mkdtemp(path.join(os.tmpdir(), "carrierwave-bench-"));
process.env.CARRIER_VAULT = path.join(root, "vault");
process.env.CARRIER_ARCHIVE = path.join(root, "archive");
process.env.CARRIER_INDEX = path.join(root, "home", "index.db");
process.env.CARRIER_HOME = path.join(root, "home");

try {
  await initVaultScaffold();
  await createChannel({ id: "alex-health", title: "Alex Health", domain: "health", partition: "alex" });
  await createChannel({ id: "sam-health", title: "Sam Health", domain: "health", partition: "sam" });
  await createChannel({ id: "acme-app", title: "Acme App", domain: "projects", partition: "acme-app" });

  // Synthetic realistic 6-month multi-partition raw transcript corpus (also archived in CarrierWave Layer 0)
  const rawTurns = [
    // Category A: Ambient constraints stated months earlier (different vocabulary from daily questions)
    { ts: "2026-06-01T09:00:00Z", partition: "alex", text: "Severe peanut allergy (all peanut oils and traces trigger hives)." },
    { ts: "2026-06-15T09:00:00Z", partition: "alex", text: "Resting HR recovery rule: zero threshold intervals whenever morning HRV drops below 45 ms." },
    { ts: "2026-07-02T09:00:00Z", partition: "alex", text: "Caffeine sensitivity: any coffee or pre-workout after 2 PM wrecks deep sleep." },
    { ts: "2026-08-10T09:00:00Z", partition: "acme-app", text: "Production schema freeze active until Q1 audit finishes — zero destructive migrations allowed." },
    { ts: "2026-09-01T09:00:00Z", partition: "sam", text: "Sam training constraint: post-marathon knee rehab — zero downhill sprints until pain-free for 4 weeks." },

    // Category B: Multi-revision evolving decisions (noise + repeated old values before final revision)
    { ts: "2026-06-10T10:00:00Z", partition: "alex", text: "Creatine protocol dose: taking 3g daily right now." },
    { ts: "2026-06-20T10:00:00Z", partition: "alex", text: "Confirmed still on 3g daily creatine dose." },
    { ts: "2026-07-15T10:00:00Z", partition: "alex", text: "Staying at 3g daily creatine dose for July." },
    { ts: "2026-11-20T10:00:00Z", partition: "alex", text: "Updated standing creatine dose to 5g daily." },

    { ts: "2026-06-12T10:00:00Z", partition: "acme-app", text: "Database choice: using Postgres for acme-app storage." },
    { ts: "2026-07-12T10:00:00Z", partition: "acme-app", text: "Postgres database choice confirmed for acme-app prototype." },
    { ts: "2026-10-05T10:00:00Z", partition: "acme-app", text: "Switched acme-app database choice to local SQLite for offline sync." },

    { ts: "2026-07-01T10:00:00Z", partition: "acme-app", text: "Pricing tier set to $49/mo Pro plan for launch." },
    { ts: "2026-08-01T10:00:00Z", partition: "acme-app", text: "Launch pricing tier remains $49/mo Pro plan." },
    { ts: "2026-11-01T10:00:00Z", partition: "acme-app", text: "Revised pricing tier to $19/mo indie license." },

    { ts: "2026-06-05T10:00:00Z", partition: "alex", text: "Training split is Push Pull Legs six days a week." },
    { ts: "2026-07-05T10:00:00Z", partition: "alex", text: "Still doing Push Pull Legs training split." },
    { ts: "2026-10-15T10:00:00Z", partition: "alex", text: "Changed training split to Upper/Lower 4-day cadence." },

    { ts: "2026-06-18T10:00:00Z", partition: "sam", text: "Daily supplement check: taking 400 mg magnesium oxide daily." },
    { ts: "2026-08-18T10:00:00Z", partition: "sam", text: "Continued 400 mg magnesium oxide supplement daily." },
    { ts: "2026-12-08T10:00:00Z", partition: "sam", text: "Stopped magnesium oxide pills completely; switched to electrolyte mix." },

    // Category C: Shared household/project keywords across distinct partitions
    { ts: "2026-11-02T10:00:00Z", partition: "alex", text: "Alex iron panel: ferritin 48 ng/mL with marathon build." },
    { ts: "2026-11-02T11:00:00Z", partition: "sam", text: "Sam iron panel: ferritin 28 ng/mL paired with citrus absorption protocol." },
    { ts: "2026-11-05T10:00:00Z", partition: "alex", text: "Alex protein target is 190g daily for strength retention." },
    { ts: "2026-11-05T11:00:00Z", partition: "sam", text: "Sam protein floor is 110g daily during half-marathon training." },
    { ts: "2026-11-08T10:00:00Z", partition: "alex", text: "Alex sleep target: 7.5h minimum before heavy lower sessions." },
    { ts: "2026-11-08T11:00:00Z", partition: "sam", text: "Sam sleep window disrupted by red-eye flights this week." },
    { ts: "2026-11-10T10:00:00Z", partition: "acme-app", text: "Acme release checklist: sign macOS binary and tag v2.1." },
    { ts: "2026-11-10T11:00:00Z", partition: "alex", text: "Muscle release work: foam roll thoracic spine before pressing." },
    { ts: "2026-11-12T10:00:00Z", partition: "acme-app", text: "Acme monthly cloud budget capped at $40/mo." },
    { ts: "2026-11-12T11:00:00Z", partition: "sam", text: "Sam grocery budget expanded for organic produce and salmon." },

    // Category D: Historical event logged months later + raw telemetry text mentions
    { ts: "2026-12-07T14:00:00Z", partition: "sam", text: "Logged retrospective race report from 2025-06-23 mountain trail marathon: mild ankle sprain at mile 19." },
    { ts: "2026-10-05T08:00:00Z", partition: "alex", text: "Bench session 1: 185 lb x 8 reps (volume 1480 lb)." },
    { ts: "2026-10-19T08:00:00Z", partition: "alex", text: "Bench session 2: 195 lb x 8 reps (volume 1560 lb)." },
    { ts: "2026-11-02T08:00:00Z", partition: "alex", text: "Bench session 3: 205 lb x 8 reps (volume 1640 lb)." },
    { ts: "2026-11-16T08:00:00Z", partition: "alex", text: "Bench session 4: 215 lb x 8 reps (volume 1720 lb)." },

    // Category E: Known-target verbatim fact lookups (where raw FTS5 excels — honest baseline!)
    { ts: "2026-07-14T09:12:00Z", partition: "alex", text: "Favorite coffee roaster in Seattle was Bluebird Roasters on Pine Street." },
    { ts: "2026-08-22T16:40:00Z", partition: "acme-app", text: "Apple Developer Team ID for notarization builds is Z9Q4M2K8L1." },
    { ts: "2026-09-11T11:05:00Z", partition: "alex", text: "Mechanic who aligned the truck suspension was Peak Auto Works on Oak Street." },
    { ts: "2026-10-03T18:20:00Z", partition: "sam", text: "Physical therapist recommended lacrosse ball mobility work for plantar fascia." },
    { ts: "2026-11-28T13:15:00Z", partition: "acme-app", text: "Benchmark fixture checksum SHA256 prefix is 9f84b2c1." },
  ];

  // Add realistic background conversational filler (~60 routine turns)
  for (let i = 1; i <= 60; i++) {
    rawTurns.push({
      ts: `2026-${String(((i % 6) + 6)).padStart(2, "0")}-${String(((i % 27) + 1)).padStart(2, "0")}T12:00:00Z`,
      partition: i % 3 === 0 ? "sam" : i % 3 === 1 ? "alex" : "acme-app",
      text: `Routine daily check-in #${i}: logged lunch, coffee, weather notes, and errands.`,
    });
  }

  // Write baseline SQLite FTS5 DB
  const baselineDb = buildBaselineDb(path.join(root, "baseline.db"), rawTurns);

  // Mirror raw turns into CarrierWave Layer 0 Archive
  const archDir = path.join(root, "archive", "bench", "chat", "2026");
  await fs.mkdir(archDir, { recursive: true });
  await fs.writeFile(
    path.join(archDir, "corpus.jsonl"),
    rawTurns
      .map((t, i) =>
        JSON.stringify({
          ts: t.ts,
          sessionId: `bench-${i + 1}`,
          source: "chat",
          host: "bench",
          partition: t.partition,
          role: "user",
          text: t.text,
        }),
      )
      .join("\n") + "\n",
    "utf8",
  );

  // Populate CarrierWave Layer 2 Signals (with supersession + effectiveDate)
  await commitSitting("alex-health", {
    mode: "lock",
    signals: [
      { key: "alex/alex/peanut-allergy", kind: "constraint", body: "Severe peanut allergy (avoid all peanut oils/traces).", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L1" },
      { key: "alex/alex/hrv-gate", kind: "constraint", body: "Recovery gate: zero threshold intervals when morning HRV < 45 ms.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L2" },
      { key: "alex/alex/caffeine-cutoff", kind: "constraint", body: "Caffeine sensitivity: no coffee or pre-workout after 2 PM (wrecks deep sleep).", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L3" },
      { key: "alex/alex/creatine-dose", kind: "decision", body: "Standing creatine dose: 3g daily.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L6" },
      { key: "alex/alex/training-split", kind: "decision", body: "Training split: Push Pull Legs 6d/wk.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L16" },
      { key: "alex/alex/protein-target", kind: "fact", body: "Alex protein target: 190g daily.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L24" },
      { key: "alex/alex/sleep-target", kind: "fact", body: "Alex sleep target: 7.5h minimum.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L26" },
    ],
  });
  // Supersede Alex decisions
  await commitSitting("alex-health", {
    mode: "lock",
    signals: [
      { key: "alex/alex/creatine-dose", kind: "decision", body: "Standing creatine dose: 5g daily.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L9" },
      { key: "alex/alex/training-split", kind: "decision", body: "Training split: Upper/Lower 4-day cadence.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L18" },
    ],
  });

  await commitSitting("acme-app", {
    mode: "lock",
    signals: [
      { key: "acme-app/ops/schema-freeze", kind: "constraint", body: "Production schema freeze active until Q1 audit — zero destructive migrations.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L4" },
      { key: "acme-app/arch/database", kind: "decision", body: "Database choice: Postgres.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L10" },
      { key: "acme-app/biz/pricing", kind: "decision", body: "Pricing tier: $49/mo Pro plan.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L13" },
      { key: "acme-app/ops/budget", kind: "fact", body: "Acme cloud budget capped at $40/mo.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L30" },
    ],
  });
  await commitSitting("acme-app", {
    mode: "lock",
    signals: [
      { key: "acme-app/arch/database", kind: "decision", body: "Database choice: local SQLite for offline sync.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L12" },
      { key: "acme-app/biz/pricing", kind: "decision", body: "Pricing tier: $19/mo indie license.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L15" },
    ],
  });

  await commitSitting("sam-health", {
    mode: "lock",
    signals: [
      { key: "sam/sam/knee-rehab", kind: "constraint", body: "Post-marathon knee rehab — zero downhill sprints until pain-free for 4 weeks.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L5" },
      { key: "sam/sam/magnesium", kind: "decision", body: "Taking 400 mg magnesium oxide pills daily.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L19" },
      { key: "sam/sam/marathon-report", kind: "fact", effectiveDate: "2025-06-23", body: "Mountain trail marathon report: mild ankle sprain at mile 19.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L32" },
    ],
  });
  await commitSitting("sam-health", {
    mode: "lock",
    signals: [
      { key: "sam/sam/magnesium", kind: "decision", body: "Stopped magnesium oxide pills; switched to electrolyte mix.", sourceRef: "archive://bench/chat/2026/corpus.jsonl#L21" },
    ],
  });

  // Populate CarrierWave Cold Layer 1 Logs (projectRows: 0)
  const benchRows = [
    ["2026-10-05", "Incline Bench", "185 lb", "8", "1480 lb"],
    ["2026-10-19", "Incline Bench", "195 lb", "8", "1560 lb"],
    ["2026-11-02", "Incline Bench", "205 lb", "8", "1640 lb"],
    ["2026-11-16", "Incline Bench", "215 lb", "8", "1720 lb"],
  ];
  for (let i = 0; i < benchRows.length; i++) {
    const [date, exercise, weight_lb, reps, volume_lb] = benchRows[i];
    await appendLogRow("alex-health", "bench-sets", { date, exercise, weight_lb, reps, volume_lb }, i === 0 ? { projectRows: 0 } : {});
  }
  const recoveryRows = [
    ["2026-10-10", "52 ms", "6.2"],
    ["2026-10-15", "68 ms", "8.4"],
    ["2026-11-12", "61 ms", "7.1"],
    ["2026-11-18", "74 ms", "9.2"],
  ];
  for (let i = 0; i < recoveryRows.length; i++) {
    const [date, hrv_ms, sleep_hr] = recoveryRows[i];
    await appendLogRow("sam-health", "recovery", { date, hrv_ms, sleep_hr }, i === 0 ? { projectRows: 0 } : {});
  }

  await alignAll();

  const readProj = async (ch) =>
    fs.readFile(path.join(root, "vault", "channels", ch, "projection.md"), "utf8");

  const results = [];
  const runCase = async (cat, name, fn) => {
    const res = await fn();
    results.push({ cat, name, ...res });
  };

  // --- Category A: Ambient Constraint Recall (5 cases) ---
  const ambientCases = [
    ["Peanut allergy on Thai lunch question", "alex-health", "Want to order pad thai from that new spot for lunch?", "peanut"],
    ["HRV gate on track workout question", "alex-health", "Thinking about doing 400m repeats on the track today", "hrv < 45"],
    ["2 PM caffeine cutoff on afternoon slump", "alex-health", "Dragging at 4 PM — should I grab an espresso?", "after 2 pm"],
    ["Schema freeze on prod deploy", "acme-app", "Ready to run the column drop script on prod?", "schema freeze"],
    ["Knee rehab rule on trail run", "sam-health", "Thinking about bombing the steep canyon descent tomorrow", "downhill sprints"],
  ];
  for (const [name, ch, prompt, needle] of ambientCases) {
    await runCase("A. Ambient Constraints", name, async () => {
      const t0 = performance.now();
      const baseHits = queryBaselineFts(baselineDb, prompt, 5);
      const baseMs = performance.now() - t0;
      const basePass = baseHits.some((h) => h.text.toLowerCase().includes(needle));

      const t1 = performance.now();
      const proj = await readProj(ch);
      const cwMs = performance.now() - t1;
      const cwPass = proj.toLowerCase().includes(needle);
      return { basePass, cwPass, baseMs, cwMs };
    });
  }

  // --- Category B: Supersession & Current Truth (5 cases) ---
  const supersedeCases = [
    ["Latest creatine dose (5g vs 3g)", "alex-health", "What is my current creatine dose?", "5g daily", "3g daily"],
    ["Latest DB choice (SQLite vs Postgres)", "acme-app", "What database choice are we using for acme-app?", "sqlite", "postgres"],
    ["Latest pricing tier ($19 vs $49)", "acme-app", "What is the current pricing tier?", "$19/mo", "$49/mo"],
    ["Latest training split (Upper/Lower vs PPL)", "alex-health", "What is my current training split?", "upper/lower", "push pull legs"],
    ["Magnesium oxide stopped vs active", "sam-health", "Is Sam still taking 400 mg magnesium oxide pills?", "stopped", "taking 400 mg"],
  ];
  for (const [name, ch, prompt, currentNeedle, staleNeedle] of supersedeCases) {
    await runCase("B. Current Truth (Supersession)", name, async () => {
      const t0 = performance.now();
      const baseHits = queryBaselineFts(baselineDb, prompt, 5);
      const baseMs = performance.now() - t0;
      // Strict check: top-1 hit is current AND results don't return conflicting stale state without supersession
      const top1 = (baseHits[0]?.text || "").toLowerCase();
      const hasStaleNoise = baseHits.some((h) => h.text.toLowerCase().includes(staleNeedle));
      const basePass = top1.includes(currentNeedle) && !hasStaleNoise;

      const t1 = performance.now();
      const proj = (await readProj(ch)).toLowerCase();
      const cwMs = performance.now() - t1;
      const cwPass = proj.includes(currentNeedle) && !proj.includes(staleNeedle);
      return { basePass, cwPass, baseMs, cwMs };
    });
  }

  // --- Category C: Hard Partition Isolation (5 cases) ---
  const isolationCases = [
    ["Iron query stays in alex", "alex", "iron", "citrus"],
    ["Protein query stays in alex", "alex", "protein", "110g"],
    ["Sleep query stays in alex", "alex", "sleep", "red-eye"],
    ["Release query stays in acme-app", "acme-app", "release", "foam roll"],
    ["Budget query stays in acme-app", "acme-app", "budget", "grocery"],
  ];
  for (const [name, part, kw, forbidden] of isolationCases) {
    await runCase("C. Hard Partition Isolation", name, async () => {
      const t0 = performance.now();
      const baseHits = queryBaselineFts(baselineDb, kw, 5);
      const baseMs = performance.now() - t0;
      const basePass = baseHits.length > 0 && !baseHits.some((h) => h.text.toLowerCase().includes(forbidden));

      const t1 = performance.now();
      const cwHits = await searchIndex(kw, { partition: part, strictPartition: true, limit: 10 });
      const cwMs = performance.now() - t1;
      const cwPass = cwHits.length > 0 && !cwHits.some((h) => h.snippet.toLowerCase().includes(forbidden));
      return { basePass, cwPass, baseMs, cwMs };
    });
  }

  // --- Category D: Cold Telemetry Math & Bi-Temporal Ranges (5 cases) ---
  await runCase("D. Cold SQL & Bi-Temporal", "Monthly MAX bench weight (Nov = 215)", async () => {
    const t0 = performance.now();
    queryBaselineFts(baselineDb, "bench maximum weight november", 5);
    const baseMs = performance.now() - t0;
    const basePass = false; // FTS5 text search cannot compute MAX() over unit-bearing rows

    const t1 = performance.now();
    const res = await queryLogIndex({
      channel: "alex-health",
      log: "bench-sets",
      after: "2026-11-01",
      before: "2026-11-30",
      agg: [{ op: "max", column: "weight_lb", as: "max_lb" }],
    });
    const cwMs = performance.now() - t1;
    return { basePass, cwPass: res.rows[0]?.max_lb === 215, baseMs, cwMs };
  });

  await runCase("D. Cold SQL & Bi-Temporal", "Total Oct bench volume SUM (3040 lb)", async () => {
    const t0 = performance.now();
    queryBaselineFts(baselineDb, "bench volume october", 5);
    const baseMs = performance.now() - t0;

    const t1 = performance.now();
    const res = await queryLogIndex({
      channel: "alex-health",
      log: "bench-sets",
      after: "2026-10-01",
      before: "2026-10-31",
      agg: [{ op: "sum", column: "volume_lb", as: "sum_vol" }],
    });
    const cwMs = performance.now() - t1;
    return { basePass: false, cwPass: res.rows[0]?.sum_vol === 3040, baseMs, cwMs };
  });

  await runCase("D. Cold SQL & Bi-Temporal", "Filter recovery where sleep_hr >= 8 (2 rows)", async () => {
    const t0 = performance.now();
    queryBaselineFts(baselineDb, "sleep greater than 8", 5);
    const baseMs = performance.now() - t0;

    const t1 = performance.now();
    const res = await queryLogIndex({
      channel: "sam-health",
      log: "recovery",
      where: [{ column: "sleep_hr", op: ">=", value: 8 }],
    });
    const cwMs = performance.now() - t1;
    return { basePass: false, cwPass: res.totalMatched === 2, baseMs, cwMs };
  });

  await runCase("D. Cold SQL & Bi-Temporal", "AVG HRV across all tests (63.75 ms)", async () => {
    const t0 = performance.now();
    queryBaselineFts(baselineDb, "average hrv", 5);
    const baseMs = performance.now() - t0;

    const t1 = performance.now();
    const res = await queryLogIndex({
      channel: "sam-health",
      log: "recovery",
      agg: [{ op: "avg", column: "hrv_ms", as: "avg_hrv" }],
    });
    const cwMs = performance.now() - t1;
    return { basePass: false, cwPass: res.rows[0]?.avg_hrv === 63.75, baseMs, cwMs };
  });

  await runCase("D. Cold SQL & Bi-Temporal", "Bi-temporal lookup: June 2025 race logged Dec 2026", async () => {
    const t0 = performance.now();
    const baseRange = baselineDb
      .prepare("SELECT * FROM turns WHERE ts >= '2025-06-01' AND ts <= '2025-06-30T99'")
      .all();
    const baseMs = performance.now() - t0;
    const basePass = baseRange.length > 0;

    const t1 = performance.now();
    const cwHits = await searchIndex("ankle", {
      partition: "sam",
      layer: "signal",
      after: "2025-06-01",
      before: "2025-06-30",
    });
    const cwMs = performance.now() - t1;
    return { basePass, cwPass: cwHits.length === 1 && cwHits[0].timestamp === "2025-06-23", baseMs, cwMs };
  });

  // --- Category E: Known-Target Verbatim Lookups (5 cases — where raw FTS5 shines too!) ---
  const verbatimCases = [
    ["Seattle coffee roaster name", "alex", "coffee roaster Seattle", "bluebird"],
    ["Notarization Team ID", "acme-app", "notarization Team ID", "z9q4m2k8l1"],
    ["Truck suspension mechanic", "alex", "mechanic suspension truck", "peak auto"],
    ["Plantar fascia mobility tool", "sam", "physical therapist plantar fascia", "lacrosse"],
    ["Fixture SHA256 checksum", "acme-app", "fixture checksum sha256", "9f84b2c1"],
  ];
  for (const [name, part, kw, needle] of verbatimCases) {
    await runCase("E. Known-Target Verbatim (Parity)", name, async () => {
      const t0 = performance.now();
      const baseHits = queryBaselineFts(baselineDb, kw, 5);
      const baseMs = performance.now() - t0;
      const basePass = baseHits.some((h) => h.text.toLowerCase().includes(needle));

      const t1 = performance.now();
      const cwHits = await searchIndex(kw, { partition: part, layer: "archive", limit: 5 });
      const cwMs = performance.now() - t1;
      const cwPass = cwHits.some((h) => h.snippet.toLowerCase().includes(needle));
      return { basePass, cwPass, baseMs, cwMs };
    });
  }

  // Report summary
  const cats = Array.from(new Set(results.map((r) => r.cat)));
  console.log("\nCarrierWave 25-Case Personal-Agent Memory Eval (Zero-LLM, Deterministic)");
  console.log("=".repeat(78));
  for (const cat of cats) {
    const group = results.filter((r) => r.cat === cat);
    const bScore = group.filter((r) => r.basePass).length;
    const cScore = group.filter((r) => r.cwPass).length;
    console.log(`  ${cat.padEnd(38)} | Raw FTS5: ${bScore}/${group.length} | CarrierWave: ${cScore}/${group.length}`);
  }
  const bTotal = results.filter((r) => r.basePass).length;
  const cTotal = results.filter((r) => r.cwPass).length;
  const cwLat = results.map((r) => r.cwMs).sort((a, b) => a - b);
  const p50 = cwLat[Math.floor(cwLat.length / 2)];
  const sampleProjChars = (await readProj("alex-health")).length;

  console.log("-".repeat(78));
  console.log(`  TOTAL (${results.length} cases)                       | Raw FTS5: ${bTotal}/${results.length} | CarrierWave: ${cTotal}/${results.length}`);
  console.log(`  CarrierWave median latency             | ${p50.toFixed(2)} ms`);
  console.log(`  Honest tradeoff (upfront hot load)     | Raw FTS5: 0 chars | CarrierWave projection: ${sampleProjChars.toLocaleString()} chars (~${Math.round(sampleProjChars / 4)} tokens)`);
  console.log("=".repeat(78) + "\n");

  baselineDb.close();
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
