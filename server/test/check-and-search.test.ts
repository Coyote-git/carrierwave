import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createChannel, initVaultScaffold } from "../src/vault.js";
import { commitSitting, saveSignal } from "../src/signals.js";
import { checkVault } from "../src/check.js";
import { alignAll } from "../src/align.js";
import { searchIndex } from "../src/index.js";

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
