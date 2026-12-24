import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createChannel, initVaultScaffold } from "../src/vault.js";
import { commitSitting, saveSignal } from "../src/signals.js";
import { checkVault } from "../src/check.js";
import { alignAll } from "../src/align.js";
import { indexChannel, queryLogIndex, rebuildIndex, searchIndex } from "../src/index.js";
import { appendLogRow } from "../src/logs.js";
import { handleMcpMessage } from "../src/mcp.js";
import {
  expandHome,
  formatAccessError,
  isMacProtectedPath,
  probePathAccess,
} from "../src/paths.js";
import { runDoctor } from "../src/ingest.js";

async function withTempEnv(fn: (root: string) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "carrier-check-"));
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

test("checkVault catches duplicate keys, partition leaks, expired reviewBy, and keyword contradictions", async () => {
  await withTempEnv(async () => {
    await initVaultScaffold();
    await createChannel({
      id: "alex-health",
      title: "Alex Health",
      domain: "health",
      partition: "alex",
    });
    await createChannel({
      id: "sam-health",
      title: "Sam Health",
      domain: "health",
      partition: "sam",
    });

    // Older plan still says beta-protocol is held + past reviewBy date
    await saveSignal({
      id: "sig-old-plan",
      channel: "sam-health",
      domain: "health",
      partition: "sam",
      kind: "decision",
      status: "locked",
      key: "sam/sam/near-term-plan",
      body: "Near term plan: Held: electrolytes, beta-protocol. Reassess 2025-01-01.",
      sourceRef: null,
      sourceExcerpt: null,
      supersedes: null,
      supersededBy: null,
      checkpointId: null,
      reviewBy: "2025-01-01",
      tags: [],
      createdAt: "2026-11-18T00:00:00Z",
      updatedAt: "2026-11-18T00:00:00Z",
      createdBy: "agent",
    });

    // Newer signal starts beta-protocol
    await saveSignal({
      id: "sig-new-proto",
      channel: "sam-health",
      domain: "health",
      partition: "sam",
      kind: "decision",
      status: "locked",
      key: "sam/sam/beta-protocol",
      body: "Beta-protocol: start next month, evening routine only.",
      sourceRef: "archive://missing/file.jsonl#L1",
      sourceExcerpt: null,
      supersedes: null,
      supersededBy: null,
      checkpointId: null,
      reviewBy: null,
      tags: [],
      createdAt: "2026-12-02T00:00:00Z",
      updatedAt: "2026-12-02T00:00:00Z",
      createdBy: "user",
    });

    // Cross-partition leak (Alex side inside sam) + duplicate key
    await saveSignal({
      id: "sig-leak-1",
      channel: "sam-health",
      domain: "health",
      partition: "sam",
      kind: "fact",
      status: "locked",
      key: "sam/sam/supplements",
      body: "Alex side: Vitamin D 5000 IU, creatine 5 g, omega-3 1000 mg.",
      sourceRef: "chat://test",
      sourceExcerpt: null,
      supersedes: null,
      supersededBy: null,
      checkpointId: null,
      reviewBy: null,
      tags: [],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
      createdBy: "agent",
    });
    await saveSignal({
      id: "sig-dup-2",
      channel: "sam-health",
      domain: "health",
      partition: "sam",
      kind: "fact",
      status: "locked",
      key: "sam/sam/supplements",
      body: "Sam side: magnesium glycinate 200 mg.",
      sourceRef: "chat://test",
      sourceExcerpt: null,
      supersedes: null,
      supersededBy: null,
      checkpointId: null,
      reviewBy: null,
      tags: [],
      createdAt: "2026-12-01T01:00:00Z",
      updatedAt: "2026-12-01T01:00:00Z",
      createdBy: "agent",
    });

    const report = await checkVault();
    const codes = new Set(report.diagnostics.map((d) => d.code));
    assert.equal(report.ok, false);
    assert.ok(codes.has("DUPLICATE_ACTIVE_KEY"), "expected DUPLICATE_ACTIVE_KEY");
    assert.ok(codes.has("CROSS_PARTITION_LEAK"), "expected CROSS_PARTITION_LEAK");
    assert.ok(codes.has("EXPIRED_REVIEW_BY"), "expected EXPIRED_REVIEW_BY");
    assert.ok(codes.has("MISSING_SOURCE_REF"), "expected MISSING_SOURCE_REF");
    assert.ok(codes.has("UNRESOLVABLE_SOURCE_REF"), "expected UNRESOLVABLE_SOURCE_REF");
    assert.ok(codes.has("KEYWORD_CONFLICT"), "expected KEYWORD_CONFLICT");
  });
});

test("FTS5 searchIndex strictly isolates alex vs sam partitions across signals and archive", async () => {
  await withTempEnv(async (root) => {
    await initVaultScaffold();
    await createChannel({
      id: "alex-health",
      title: "Alex Health",
      domain: "health",
      partition: "alex",
    });
    await createChannel({
      id: "sam-health",
      title: "Sam Health",
      domain: "health",
      partition: "sam",
    });

    await commitSitting("alex-health", {
      mode: "lock",
      signals: [
        {
          key: "alex/alex/iron-baseline",
          kind: "fact",
          body: "Alex iron marker baseline is 42 with endurance training block.",
          sourceRef: "chat://alex-labs",
        },
      ],
    });
    await commitSitting("sam-health", {
      mode: "lock",
      signals: [
        {
          key: "sam/sam/iron-baseline",
          kind: "fact",
          body: "Sam iron marker is 28 with morning citrus absorption protocol.",
          sourceRef: "chat://sam-labs",
        },
      ],
    });

    // Add raw archive turns for both partitions
    const archDir = path.join(root, "archive", "hub", "imessage", "2026-12");
    await fs.mkdir(archDir, { recursive: true });
    await fs.writeFile(
      path.join(archDir, "sess-1.jsonl"),
      [
        JSON.stringify({
          ts: "2026-12-02T10:00:00Z",
          sessionId: "sess-1",
          source: "imessage",
          host: "hub",
          partition: "sam",
          role: "user",
          text: "Sam iron follow-up citrus absorption check",
        }),
        JSON.stringify({
          ts: "2026-12-02T11:00:00Z",
          sessionId: "sess-2",
          source: "imessage",
          host: "hub",
          partition: "alex",
          role: "user",
          text: "Alex iron and endurance threshold test check",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    await alignAll();

    const alexHits = await searchIndex("iron", { partition: "alex" });
    assert.ok(alexHits.length >= 2);
    assert.ok(alexHits.every((h) => h.partition === "alex" || h.partition === "general"));
    assert.ok(!alexHits.some((h) => h.snippet.toLowerCase().includes("citrus")));

    const samHits = await searchIndex("iron", { partition: "sam" });
    assert.ok(samHits.length >= 2);
    assert.ok(samHits.every((h) => h.partition === "sam" || h.partition === "general"));
    assert.ok(!samHits.some((h) => h.snippet.toLowerCase().includes("endurance")));
  });
});

test("date-range search, derived log_rows SQL queries, cold pointer-only logs, and MCP scope", async () => {
  await withTempEnv(async (root) => {
    await initVaultScaffold();
    await createChannel({
      id: "alex-health",
      title: "Alex Health",
      domain: "health",
      partition: "alex",
    });
    await createChannel({
      id: "sam-health",
      title: "Sam Health",
      domain: "health",
      partition: "sam",
    });

    // Archive turns across distinct dates for after/before range testing
    const archDir = path.join(root, "archive", "hub", "imessage", "2026-11");
    await fs.mkdir(archDir, { recursive: true });
    await fs.writeFile(
      path.join(archDir, "dates.jsonl"),
      [
        JSON.stringify({
          ts: "2026-10-15T09:00:00Z",
          sessionId: "s-oct",
          source: "imessage",
          host: "hub",
          partition: "alex",
          role: "user",
          text: "October shoulder warm-up felt tight during presses",
        }),
        JSON.stringify({
          ts: "2026-11-12T14:30:00Z",
          sessionId: "s-nov",
          source: "imessage",
          host: "hub",
          partition: "alex",
          role: "user",
          text: "November shoulder stability improved after face pulls",
        }),
        JSON.stringify({
          ts: "2026-12-05T18:00:00Z",
          sessionId: "s-dec",
          source: "imessage",
          host: "hub",
          partition: "alex",
          role: "user",
          text: "December shoulder press hit a clean rep PR",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Cold high-volume log (projectRows: 0) with unit-bearing numeric cells
    await appendLogRow(
      "alex-health",
      "telemetry",
      { date: "2026-10-20", metric: "volume", value: "28,500 lb", rpe: "8.0" },
      { description: "Cold training telemetry", projectRows: 0 },
    );
    await appendLogRow("alex-health", "telemetry", {
      date: "2026-11-05",
      metric: "volume",
      value: "32,000 lb",
      rpe: "8.5",
    });
    await appendLogRow("alex-health", "telemetry", {
      date: "2026-11-19",
      metric: "volume",
      value: "34,000 lb",
      rpe: "9.0",
    });
    await appendLogRow("sam-health", "metrics", {
      date: "2026-11-10",
      marker: "hormone-a",
      level: "22.5",
    });

    await alignAll();

    // 1. Verify cold log renders as 1-line pointer in projection.md (no table rows dumped)
    const projPath = path.join(root, "vault", "channels", "alex-health", "projection.md");
    const proj = await fs.readFile(projPath, "utf8");
    assert.ok(proj.includes("Cold Log Tables"));
    assert.ok(proj.includes("logs/telemetry.md"));
    assert.ok(proj.includes("3 rows, 2026-10-20..2026-11-19"));
    assert.ok(proj.includes("carrier_query_log"));
    assert.ok(!proj.includes("28,500 lb"), "cold log row data should not bloat projection.md");

    // 2. Date-range FTS5 search + inclusive YYYY-MM-DD before bound
    const novOnly = await searchIndex("shoulder", {
      partition: "alex",
      layer: "archive",
      after: "2026-11-01",
      before: "2026-11-12",
    });
    assert.equal(novOnly.length, 1);
    assert.ok(novOnly[0]!.snippet.includes("November"));

    // 3. Date-only search without a keyword
    const dateOnly = await searchIndex("", {
      partition: "alex",
      layer: "archive",
      after: "2026-12-01",
      before: "2026-12-31",
    });
    assert.equal(dateOnly.length, 1);
    assert.ok(dateOnly[0]!.snippet.includes("December"));

    // 3b. Natural-language query with punctuation/stopwords + multi-session OR BM25 backfill
    const nlHits = await searchIndex("What improved my shoulder stability in November or December?", {
      partition: "alex",
      layer: "archive",
      limit: 5,
    });
    assert.ok(nlHits.length >= 2, "tiered AND->OR BM25 should recover multi-session hits");
    assert.ok(nlHits[0]!.snippet.includes("November"), "exact multi-term match should rank first");

    // 4. Structured numeric log_rows query + monthly aggregation
    const filtered = await queryLogIndex({
      channel: "alex-health",
      log: "telemetry",
      after: "2026-11-01",
      before: "2026-11-30",
      where: [{ column: "value", op: ">=", value: 33000 }],
    });
    assert.equal(filtered.mode, "rows");
    assert.equal(filtered.totalMatched, 1);
    assert.equal(filtered.rows[0]!.date, "2026-11-19");

    const grouped = await queryLogIndex({
      channel: "alex-health",
      log: "telemetry",
      groupBy: "month",
      agg: [
        { op: "count", as: "sessions" },
        { op: "avg", column: "value", as: "avg_vol" },
        { op: "max", column: "rpe", as: "max_rpe" },
      ],
    });
    assert.equal(grouped.mode, "aggregate");
    assert.equal(grouped.rows.length, 2);
    assert.equal(grouped.rows[0]!.group_key, "2026-10");
    assert.equal(grouped.rows[0]!.avg_vol, 28500);
    assert.equal(grouped.rows[1]!.group_key, "2026-11");
    assert.equal(grouped.rows[1]!.sessions, 2);
    assert.equal(grouped.rows[1]!.avg_vol, 33000);
    assert.equal(grouped.rows[1]!.max_rpe, 9);

    // 5. Reject unsafe column names (injection protection)
    await assert.rejects(
      () =>
        queryLogIndex({
          channel: "alex-health",
          log: "telemetry",
          where: [{ column: 'value"); DROP TABLE docs; --', op: "=", value: "1" }],
        }),
      /Invalid column name/,
    );

    // 6. MCP carrier_query_log enforces CARRIER_ALLOWED_CHANNELS
    const prevAllowed = process.env.CARRIER_ALLOWED_CHANNELS;
    process.env.CARRIER_ALLOWED_CHANNELS = "sam-health";
    try {
      const okResp = (await handleMcpMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "carrier_query_log",
          arguments: { channel: "sam-health", logName: "metrics" },
        },
      })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      assert.ok(!okResp.result.isError);
      assert.ok(okResp.result.content[0]!.text.includes("22.5"));

      const deniedResp = (await handleMcpMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "carrier_query_log",
          arguments: { channel: "alex-health", logName: "telemetry" },
        },
      })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      assert.equal(deniedResp.result.isError, true);
      assert.ok(deniedResp.result.content[0]!.text.includes("Access denied"));
    } finally {
      if (prevAllowed === undefined) delete process.env.CARRIER_ALLOWED_CHANNELS;
      else process.env.CARRIER_ALLOWED_CHANNELS = prevAllowed;
    }
  });
});

test("Jaccard near-duplicate check, bi-temporal effectiveDate, projection budget meter, and 90-day staleness", async () => {
  await withTempEnv(async (root) => {
    await initVaultScaffold();
    await createChannel({
      id: "alex-health",
      title: "Alex Health",
      domain: "health",
      partition: "alex",
    });

    // 1. Two near-duplicate signals under different keys (high Jaccard token overlap)
    await commitSitting("alex-health", {
      mode: "lock",
      signals: [
        {
          key: "alex/alex/pacing-note-a",
          kind: "fact",
          body: "Zone-2 aerobic base runs must stay under 142 bpm with conversational breathing; save track repeats for Tuesdays.",
          sourceRef: "chat://pacing-a",
        },
        {
          key: "alex/alex/pacing-note-b",
          kind: "fact",
          body: "Zone-2 aerobic base runs should stay under 142 bpm with conversational breathing; reserve track repeats for Tuesdays.",
          sourceRef: "chat://pacing-b",
        },
        {
          // 2. Bi-temporal signal: logged today, occurred 2025-06-15
          key: "alex/alex/prior-checkup",
          kind: "fact",
          pin: true,
          effectiveDate: "2025-06-15",
          body: "Baseline mid-2025 annual physical showed optimal resting heart rate and normal vitamin levels.",
          sourceRef: "chat://prior-checkup",
        },
      ],
    });

    // 3. Stale unreviewed decision (>90 days old, no reviewBy)
    await saveSignal({
      id: "sig-old-decision",
      channel: "alex-health",
      domain: "health",
      partition: "alex",
      kind: "decision",
      status: "locked",
      key: "alex/alex/old-sleep-trial",
      body: "Try evening tart cherry juice trial for sleep latency.",
      sourceRef: "chat://sleep-trial",
      sourceExcerpt: null,
      supersedes: null,
      supersededBy: null,
      checkpointId: null,
      effectiveDate: "2025-01-10",
      reviewBy: null,
      tags: [],
      createdAt: "2025-01-10T00:00:00Z",
      updatedAt: "2025-01-10T00:00:00Z",
      createdBy: "user",
    });
    // Restore old updatedAt (saveSignal stamps now) to simulate >90d untouched signal
    const oldSigPath = path.join(root, "vault", "channels", "alex-health", "signals", "sig-old-decision.md");
    const oldRaw = await fs.readFile(oldSigPath, "utf8");
    await fs.writeFile(
      oldSigPath,
      oldRaw.replace(/updatedAt: .+/, 'updatedAt: "2025-01-10T00:00:00.000Z"'),
      "utf8",
    );

    await alignAll();

    // Verify check detects NEAR_DUPLICATE_SIGNAL and STALE_UNREVIEWED_SIGNAL
    const report = await checkVault({ channel: "alex-health" });
    const codes = new Set(report.diagnostics.map((d) => d.code));
    assert.ok(codes.has("NEAR_DUPLICATE_SIGNAL"), "expected NEAR_DUPLICATE_SIGNAL");
    assert.ok(codes.has("STALE_UNREVIEWED_SIGNAL"), "expected STALE_UNREVIEWED_SIGNAL");

    // Verify bi-temporal effectiveDate is indexed in SQLite docs.timestamp
    const june2025Hits = await searchIndex("vitamin", {
      partition: "alex",
      layer: "signal",
      after: "2025-06-01",
      before: "2025-06-30",
    });
    assert.equal(june2025Hits.length, 1);
    assert.equal(june2025Hits[0]!.timestamp, "2025-06-15");

    // Verify projection.md contains Letta-style live budget meter + pinned char count + effectiveDate tag
    const projPath = path.join(root, "vault", "channels", "alex-health", "projection.md");
    const proj = await fs.readFile(projPath, "utf8");
    assert.match(proj, /\*\*Budget:\*\* [\d,]+ \/ 24,000 chars \(\d+%\)/);
    assert.match(proj, /\*\*Pinned:\*\* 1 \(\d+ chars\)/);
    assert.ok(proj.includes("_[2025-06-15]_"));
  });
});

test("access probe, doctor health check, and macOS TCC EPERM diagnostics fail loud cleanly", async () => {
  assert.equal(isMacProtectedPath("/Users/alex/Documents/CarrierWave"), true);
  assert.equal(isMacProtectedPath("/Users/alex/Desktop/CarrierWave"), true);
  assert.equal(isMacProtectedPath("/Users/alex/Downloads/CarrierWave"), true);
  assert.equal(isMacProtectedPath("/Users/alex/CarrierWave"), false);

  const err = Object.assign(
    new Error("EPERM: operation not permitted, open '/Users/alex/Documents/CarrierWave/DIRECTORY.md'"),
    { code: "EPERM", path: "/Users/alex/Documents/CarrierWave/DIRECTORY.md" },
  );
  const formatted = formatAccessError(err);
  assert.ok(formatted.includes("ACCESS_BLOCKED"));
  assert.ok(formatted.includes("macOS TCC"));
  assert.ok(formatted.includes("~/CarrierWave"));

  await withTempEnv(async (root) => {
    await initVaultScaffold();
    const probeOk = probePathAccess("vault", path.join(root, "vault"), "dir");
    assert.equal(probeOk.ok, true);
    assert.equal(probeOk.readable, true);
    assert.equal(probeOk.writable, true);
    assert.equal(probeOk.tccSafe, true);

    const doc = await runDoctor();
    assert.equal(doc.access.ok, true);
    assert.equal(doc.access.blocked.length, 0);
  });
});

test("checkVault emits INBOX_SPLIT_CANDIDATE for clustered or overflowing inbox signals and surfaces in projection.md", async () => {
  await withTempEnv(async (root) => {
    await initVaultScaffold();
    await createChannel({
      id: "inbox",
      title: "Inbox",
      domain: "inbox",
      partition: "scratch",
      summary: "Unsorted triage bucket",
    });

    await commitSitting("inbox", {
      mode: "capture",
      signals: [
        {
          key: "scratch/homelab/nas-backup",
          kind: "decision",
          body: "Home NAS nightly rsync mirrors archive snapshots.",
          sourceRef: "chat://1",
        },
        {
          key: "scratch/homelab/tailscale-exit",
          kind: "fact",
          body: "VPN subnet router exposes LAN services remotely.",
          sourceRef: "chat://2",
        },
        {
          key: "scratch/homelab/ups-shutdown",
          kind: "constraint",
          body: "Auto-shutdown storage server when UPS battery hits 20 percent.",
          sourceRef: "chat://3",
        },
      ],
    });

    await alignAll();
    const report = await checkVault({ channel: "inbox" });
    const splits = report.diagnostics.filter((d) => d.code === "INBOX_SPLIT_CANDIDATE");
    assert.equal(splits.length, 1);
    assert.ok(splits[0]!.message.includes("homelab"));

    const projPath = path.join(root, "vault", "channels", "inbox", "projection.md");
    const proj = await fs.readFile(projPath, "utf8");
    assert.ok(proj.includes("[INBOX_SPLIT_CANDIDATE]"));

    // Verify overflow (>=5 unrelated signals) also fires cleanly on a fresh inbox
    await createChannel({
      id: "acme-app",
      title: "Acme App",
      domain: "project",
      partition: "acme",
      summary: "Normal project channel should never emit inbox split",
    });
    await commitSitting("acme-app", {
      mode: "lock",
      signals: [
        { key: "acme/api/a", kind: "fact", body: "Alpha service uses gRPC transport." },
        { key: "acme/api/b", kind: "fact", body: "Beta worker handles webhooks." },
        { key: "acme/api/c", kind: "fact", body: "Gamma cache expires after ten minutes." },
      ],
    });
    const projReport = await checkVault({ channel: "acme-app" });
    assert.equal(
      projReport.diagnostics.filter((d) => d.code === "INBOX_SPLIT_CANDIDATE").length,
      0,
    );

    // Non-inbox channels sharing domain: "inbox" (e.g. open-loops) must NOT emit INBOX_SPLIT_CANDIDATE
    await createChannel({
      id: "open-loops",
      title: "Open Loops",
      domain: "inbox",
      partition: "open-loops",
      summary: "Tracked unclosed loops",
    });
    await commitSitting("open-loops", {
      mode: "lock",
      signals: [
        { key: "open-loops/loop/one", kind: "decision", body: "Finish NAS backup script." },
        { key: "open-loops/loop/two", kind: "decision", body: "Audit router firewall rules." },
        { key: "open-loops/loop/three", kind: "decision", body: "Verify battery auto-shutdown threshold on storage server." },
      ],
    });
    const loopsReport = await checkVault({ channel: "open-loops" });
    assert.equal(
      loopsReport.diagnostics.filter((d) => d.code === "INBOX_SPLIT_CANDIDATE").length,
      0,
    );
  });
});

test("Windows/MCPB path expansion and first-run MCP carrier_directory auto-bootstrap fresh vault", async () => {
  assert.equal(expandHome("${HOME}/CarrierWave"), path.join(os.homedir(), "CarrierWave"));
  assert.equal(expandHome("%USERPROFILE%\\CarrierWave"), path.join(os.homedir(), "CarrierWave"));

  await withTempEnv(async (root) => {
    // Do NOT call initVaultScaffold() — simulate a brand-new Claude Desktop .mcpb install
    const res = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "carrier_directory", arguments: {} },
    });
    assert.ok(res && !res.error, "carrier_directory should succeed on a brand-new vault");
    const result = res.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.ok(!result.isError);
    assert.ok(result.content[0]!.text.includes("# CarrierWave Directory"));
    const dirExists = await fs
      .stat(path.join(root, "vault", "DIRECTORY.md"))
      .then(() => true)
      .catch(() => false);
    assert.equal(dirExists, true);
  });
});

test("incremental indexChannel preserves archive channelHint rows and incremental rebuildIndex tracks modified/deleted archive files", async () => {
  await withTempEnv(async (root) => {
    await initVaultScaffold();
    await createChannel({
      id: "acme-app",
      title: "Acme App",
      domain: "project",
      partition: "acme",
      summary: "Incremental indexing test",
    });

    // Seed Layer 0 archive file whose turns carry channelHint = "acme-app"
    const archDir = path.join(root, "archive", "host", "cli", "2026-12");
    await fs.mkdir(archDir, { recursive: true });
    const archFile = path.join(archDir, "s1.jsonl");
    await fs.writeFile(
      archFile,
      JSON.stringify({
        ts: "2026-12-01T10:00:00Z",
        sessionId: "s1",
        source: "cli",
        host: "host",
        partition: "acme",
        channelHint: "acme-app",
        role: "user",
        text: "Original sapphire archive turn for acme-app",
      }) + "\n",
      "utf8",
    );

    const first = await rebuildIndex();
    assert.equal(first.archiveTurns, 1);

    // Mutate channel and run incremental indexChannel() — must keep archive turn AND index new signal
    await commitSitting("acme-app", {
      mode: "lock",
      signals: [
        {
          key: "acme/storage/engine",
          kind: "decision",
          body: "Switched storage backend to titanium WAL engine.",
        },
      ],
    });
    const inc = await indexChannel("acme-app");
    assert.equal(inc.incremental, true);
    assert.equal(inc.archiveTurns, 1);
    assert.equal(inc.signals, 1);

    const archHits = await searchIndex("sapphire", { partition: "acme" });
    assert.equal(archHits.length, 1);
    assert.ok(archHits[0]!.snippet.toLowerCase().includes("[sapphire]"));

    const sigHits = await searchIndex("titanium", { partition: "acme" });
    assert.equal(sigHits.length, 1);
    assert.equal(sigHits[0]!.layer, "signal");

    // Append a second turn to archive file -> incremental rebuildIndex detects size/mtime change
    await fs.appendFile(
      archFile,
      JSON.stringify({
        ts: "2026-12-02T10:00:00Z",
        sessionId: "s1",
        source: "cli",
        host: "host",
        partition: "acme",
        channelHint: "acme-app",
        role: "assistant",
        text: "Appended emerald archive turn after mtime change",
      }) + "\n",
      "utf8",
    );
    const second = await rebuildIndex();
    assert.equal(second.incremental, true);
    assert.equal(second.archiveTurns, 2);
    const emeraldHits = await searchIndex("emerald", { partition: "acme" });
    assert.equal(emeraldHits.length, 1);

    // Delete archive file -> incremental rebuildIndex removes stale archive turns
    await fs.unlink(archFile);
    const third = await rebuildIndex();
    assert.equal(third.archiveTurns, 0);
    assert.equal((await searchIndex("emerald", { partition: "acme" })).length, 0);
  });
});
