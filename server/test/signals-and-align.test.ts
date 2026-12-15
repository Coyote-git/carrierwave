import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createChannel, initVaultScaffold } from "../src/vault.js";
import {
  closeSignal,
  commitSitting,
  confirmProvisional,
  listSignals,
  rejectSignal,
} from "../src/signals.js";
import { appendLogRow } from "../src/logs.js";
import { alignAll } from "../src/align.js";

async function withTempEnv(fn: (root: string) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "carrier-core-"));
  const prevVault = process.env.CARRIER_VAULT;
  const prevArchive = process.env.CARRIER_ARCHIVE;
  const prevIndex = process.env.CARRIER_INDEX;
  const prevHome = process.env.CARRIER_HOME;
  process.env.CARRIER_VAULT = path.join(root, "vault");
  process.env.CARRIER_ARCHIVE = path.join(root, "archive");
  process.env.CARRIER_INDEX = path.join(root, "home", "index.db");
  process.env.CARRIER_HOME = path.join(root, "home");
  try {
    await fn(root);
  } finally {
    if (prevVault === undefined) delete process.env.CARRIER_VAULT;
    else process.env.CARRIER_VAULT = prevVault;
    if (prevArchive === undefined) delete process.env.CARRIER_ARCHIVE;
    else process.env.CARRIER_ARCHIVE = prevArchive;
    if (prevIndex === undefined) delete process.env.CARRIER_INDEX;
    else process.env.CARRIER_INDEX = prevIndex;
    if (prevHome === undefined) delete process.env.CARRIER_HOME;
    else process.env.CARRIER_HOME = prevHome;
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("v3 core loop: init, channel, capture -> Needs Review -> lock -> supersede -> close/reject -> align", async () => {
  await withTempEnv(async (root) => {
    await initVaultScaffold();
    const ch = await createChannel({
      id: "sam-health",
      title: "Sam Health",
      domain: "health",
      partition: "sam",
      summary: "Training recovery, iron baseline, sleep tracking",
      relays: ["general/household"],
    });
    assert.equal(ch.partition, "sam");

    // 1. Auto-capture provisional signal before compaction
    const cap = await commitSitting("sam-health", {
      mode: "capture",
      title: "Baseline check-in",
      summary: "Captured beta-protocol hold pending follow-up test.",
      sourceRef: "chat://msg-2026-11-18",
      signals: [
        {
          key: "sam/sam/beta-protocol",
          kind: "decision",
          body: "Beta-protocol held pending follow-up baseline marker.",
        },
      ],
    });
    assert.equal(cap.signals.length, 1);
    assert.equal(cap.signals[0]!.status, "provisional");

    await alignAll();
    const proj1 = await fs.readFile(
      path.join(root, "vault", "channels", "sam-health", "projection.md"),
      "utf8",
    );
    assert.match(proj1, /## Needs Review/);
    assert.match(proj1, /\*\*\[PROVISIONAL\]\*\*/);
    // Verify no duplicated surface+pack sections
    assert.equal((proj1.match(/Beta-protocol held pending/g) || []).length, 1);

    // 2. Human confirms provisional -> locked
    const confirmed = await confirmProvisional("sam-health", { all: true });
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0]!.status, "locked");

    // 3. Explicit lock supersedes the prior claim automatically by key
    const lock2 = await commitSitting("sam-health", {
      mode: "lock",
      title: "Start beta-protocol",
      sourceRef: "chat://msg-2026-12-02",
      signals: [
        {
          key: "sam/sam/beta-protocol",
          kind: "decision",
          body: "Beta-protocol starts next month, evening routine only, 2 units.",
        },
      ],
    });
    assert.equal(lock2.supersededIds.length, 1);
    assert.equal(lock2.supersededIds[0], confirmed[0]!.id);

    const active = await listSignals("sam-health", { status: "active" });
    assert.equal(active.length, 1);
    assert.equal(active[0]!.id, lock2.signals[0]!.id);

    // 4. Reject restores predecessor cleanly
    const rej = await rejectSignal("sam-health", lock2.signals[0]!.id);
    assert.equal(rej.rejected.status, "rejected");
    assert.equal(rej.restored?.id, confirmed[0]!.id);
    assert.equal(rej.restored?.status, "locked");

    // 5. Close removes from active projection while retaining history
    const closed = await closeSignal("sam-health", confirmed[0]!.id, "chapter complete");
    assert.equal(closed.status, "closed");
    assert.equal((await listSignals("sam-health", { status: "active" })).length, 0);

    // 6. Layer 1 time-series log appends cleanly and projects tail into projection.md
    await appendLogRow("sam-health", "weight", {
      date: "2026-11-29",
      lb: "152.8",
      notes: "good sleep",
    });
    await appendLogRow("sam-health", "weight", {
      date: "2026-11-30",
      lb: "152.4",
      notes: "short sleep",
    });

    const aligned = await alignAll();
    assert.equal(aligned.directory.channelCount, 1);

    const proj2 = await fs.readFile(
      path.join(root, "vault", "channels", "sam-health", "projection.md"),
      "utf8",
    );
    assert.match(proj2, /logs\/weight\.md/);
    assert.match(proj2, /152\.4/);

    const dirMd = await fs.readFile(path.join(root, "vault", "DIRECTORY.md"), "utf8");
    assert.match(dirMd, /`sam-health`/);
    assert.match(dirMd, /`sam`/);
  });
});

test("click-to-expand signals (with pin override) and zero-loss logarithmic checkpoint eras", async () => {
  await withTempEnv(async (root) => {
    const { saveCheckpoint, listCheckpoints } = await import("../src/vault.js");
    await initVaultScaffold();
    await createChannel({
      id: "alex-health",
      title: "Alex Health",
      domain: "health",
      partition: "alex",
      summary: "Health test",
    });

    const longBody =
      "Detailed 2026-11-25 annual checkup analysis covering multiple metabolic markers and historical comparisons. " +
      "Additional deep mechanism notes on recovery metrics, resting heart rate, sleep efficiency, and training volume that should stay whole on disk but collapse in projection.md to keep tool output compact and under harness truncation thresholds.";

    const pinnedBody =
      "Standing training schedule: Upper/Lower 4-day split, Monday/Thursday upper focus, Tuesday/Friday lower focus, 3x30m zone-2 cardio weekly. " +
      "Always render this full pinned body verbatim in projection.md so core standing rules are never collapsed behind an expand link.";

    const locked = await commitSitting("alex-health", {
      mode: "lock",
      title: "Compact projection test",
      sourceRef: "chat://test",
      signals: [
        {
          key: "alex/alex/checkup-detail",
          kind: "fact",
          body: longBody,
        },
        {
          key: "alex/alex/training-schedule",
          kind: "decision",
          body: pinnedBody,
          pin: true,
        },
      ],
    });

    // Add 7 dated checkpoints across 5 months to exercise logarithmic era rollups
    const dates = [
      "2026-07-10",
      "2026-08-15",
      "2026-09-20",
      "2026-10-12",
      "2026-11-05",
      "2026-11-28",
      "2026-12-03",
    ];
    for (let i = 0; i < dates.length; i++) {
      await saveCheckpoint({
        id: `chk-${dates[i]}T12-00-00-000Z`,
        channel: "alex-health",
        partition: "alex",
        title: `Milestone ${i + 1}`,
        timestamp: `${dates[i]}T12:00:00.000Z`,
        sourceRef: null,
        signalIds: [],
        summary: `Summary for milestone ${i + 1} on ${dates[i]}.`,
      });
    }

    await alignAll();
    const proj = await fs.readFile(
      path.join(root, "vault", "channels", "alex-health", "projection.md"),
      "utf8",
    );

    // Long unpinned signal collapses with exact expand pointer; full file remains whole on disk
    const longId = locked.signals[0]!.id;
    assert.match(proj, new RegExp(`→ \`signals/${longId}\\.md\``));
    const fullDisk = await fs.readFile(
      path.join(root, "vault", "channels", "alex-health", "signals", `${longId}.md`),
      "utf8",
    );
    assert.ok(fullDisk.includes("harness truncation thresholds"));

    // Pinned signal renders verbatim with no expand collapse
    const pinnedId = locked.signals[1]!.id;
    assert.ok(proj.includes("core standing rules are never collapsed behind an expand link"));
    assert.doesNotMatch(proj, new RegExp(`→ \`signals/${pinnedId}\\.md\``));

    // Logarithmic era rollup shows older months rolled up + latest 4 individually, and 0 checkpoints lost
    assert.match(proj, /## Timeline \(8 checkpoints — full files intact in `checkpoints\/`\)/);
    assert.match(proj, /2026-07\.\.2026-08 \(2 checkpoints\)/);
    assert.match(proj, /→ expand: `checkpoints\//);
    assert.equal((await listCheckpoints("alex-health")).length, 8);
  });
});
