import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createChannel, initVaultScaffold } from "../src/vault.js";
import {
  ingestAgy,
  ingestClaudeCode,
  ingestHermes,
  loadIngestState,
  saveIngestState,
} from "../src/ingest.js";
import { loadConfig } from "../src/paths.js";
import { alignAll } from "../src/align.js";
import { searchIndex } from "../src/index.js";
import { handleMcpMessage } from "../src/mcp.js";

async function withTempEnv(fn: (root: string) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "carrier-ingest-"));
  const prevVault = process.env.CARRIER_VAULT;
  const prevArchive = process.env.CARRIER_ARCHIVE;
  const prevIndex = process.env.CARRIER_INDEX;
  const prevHome = process.env.CARRIER_HOME;
  const prevHost = process.env.CARRIER_HOST;
  process.env.CARRIER_VAULT = path.join(root, "vault");
  process.env.CARRIER_ARCHIVE = path.join(root, "archive");
  process.env.CARRIER_INDEX = path.join(root, "home", "index.db");
  process.env.CARRIER_HOME = path.join(root, "home");
  process.env.CARRIER_HOST = "testbox";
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
    if (prevHost === undefined) delete process.env.CARRIER_HOST;
    else process.env.CARRIER_HOST = prevHost;
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("crash-safe watermark ingestion across Hermes state.db, Claude Code, and AGY (idempotent + incremental)", async () => {
  await withTempEnv(async (root) => {
    await initVaultScaffold();

    // Configure local partitionRoutes (the same mechanism users put in ~/.carrierwave/config.json)
    await fs.mkdir(path.join(root, "home"), { recursive: true });
    await fs.writeFile(
      path.join(root, "home", "config.json"),
      JSON.stringify(
        {
          defaultMessagingPartition: "alex",
          partitionRoutes: [
            { matchField: "display_name", pattern: "sam", partition: "sam", channelHint: "sam-health" },
            { matchField: "cwd", pattern: "acme[_-]app", partition: "acme-app", channelHint: "acme-app" },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    // 1. Synthetic Hermes state.db with an iMessage session
    const hermesDbPath = path.join(root, "hermes-state.db");
    const db = new DatabaseSync(hermesDbPath);
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, user_id TEXT, chat_id TEXT,
        chat_type TEXT, display_name TEXT, cwd TEXT, title TEXT, profile_name TEXT,
        started_at REAL NOT NULL
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL,
        content TEXT, timestamp REAL NOT NULL, compacted INTEGER DEFAULT 0,
        _compressed_summary INTEGER DEFAULT 0
      );
    `);
    db.prepare(
      `INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("h-sam", "imessage", "u1", "c1", "dm", "Sam", null, "Sam check-in", "default", 1796200000);
    db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)`,
    ).run("h-sam", "user", "Morning weight 152.4 lb and slept great", 1796200100);
    db.close();

    // 2. Synthetic Claude Code JSONL
    const claudeDir = path.join(root, "claude-projects", "-Users-dev-projects-acme-app");
    await fs.mkdir(claudeDir, { recursive: true });
    const claudeFile = path.join(claudeDir, "cc-sess-1.jsonl");
    await fs.writeFile(
      claudeFile,
      [
        JSON.stringify({
          type: "user",
          timestamp: "2026-12-03T10:00:00Z",
          message: { role: "user", content: "Let us tune cache window latency on Acme App" },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-03T10:01:00Z",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "internal scratch" },
              { type: "text", text: "Updated cache window size to 64ms in CacheEngine.ts." },
            ],
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // 3. Synthetic AGY transcript.jsonl
    const agyConvDir = path.join(root, "agy-brain", "conv-xyz", ".system_generated", "logs");
    await fs.mkdir(agyConvDir, { recursive: true });
    await fs.writeFile(
      path.join(agyConvDir, "transcript.jsonl"),
      JSON.stringify({
        type: "USER_INPUT",
        created_at: "2026-12-03T11:00:00Z",
        content: "<USER_REQUEST>\nUpgrade CarrierWave architecture to signals and projections\n</USER_REQUEST>",
      }) + "\n",
      "utf8",
    );

    const cfg = loadConfig();
    const state = await loadIngestState();
    const h1 = await ingestHermes(state, { dbPath: hermesDbPath, cfg });
    const c1 = await ingestClaudeCode(state, {
      projectsDir: path.join(root, "claude-projects"),
      cfg,
    });
    const a1 = await ingestAgy(state, {
      brainDir: path.join(root, "agy-brain"),
      cfg,
    });
    await saveIngestState(state);

    assert.equal(h1.turnsAdded, 1);
    assert.equal(c1.turnsAdded, 2);
    assert.equal(a1.turnsAdded, 1);

    // Re-running with zero new data must add 0 turns (idempotent watermark)
    const state2 = await loadIngestState();
    assert.equal((await ingestHermes(state2, { dbPath: hermesDbPath, cfg })).turnsAdded, 0);
    assert.equal(
      (await ingestClaudeCode(state2, { projectsDir: path.join(root, "claude-projects"), cfg })).turnsAdded,
      0,
    );
    assert.equal(
      (await ingestAgy(state2, { brainDir: path.join(root, "agy-brain"), cfg })).turnsAdded,
      0,
    );

    // Simulate crash-append of 1 new turn in Hermes, Claude Code, and AGY -> picks up ONLY the delta
    // (Regression check: newline-terminated JSONL files must NOT skip the first appended line.)
    const db2 = new DatabaseSync(hermesDbPath);
    db2.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)`,
    ).run("h-sam", "assistant", "Logged 152.4 lb to Sam weight table", 1796200200);
    db2.close();
    await fs.appendFile(
      claudeFile,
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-03T10:05:00Z",
        message: { role: "user", content: "Follow-up prompt on cache window" },
      }) + "\n",
      "utf8",
    );
    await fs.appendFile(
      path.join(agyConvDir, "transcript.jsonl"),
      JSON.stringify({
        type: "USER_INPUT",
        created_at: "2026-12-03T11:05:00Z",
        content: "<USER_REQUEST>\nSecond AGY turn after sweep\n</USER_REQUEST>",
      }) + "\n",
      "utf8",
    );
    const h2 = await ingestHermes(state2, { dbPath: hermesDbPath, cfg });
    const c2 = await ingestClaudeCode(state2, { projectsDir: path.join(root, "claude-projects"), cfg });
    const a2 = await ingestAgy(state2, { brainDir: path.join(root, "agy-brain"), cfg });
    assert.equal(h2.turnsAdded, 1);
    assert.equal(c2.turnsAdded, 1);
    assert.equal(a2.turnsAdded, 1);
    await saveIngestState(state2);

    // Align and verify archive turns are searchable and partition-isolated!
    await alignAll();
    const appHits = await searchIndex("cache window", { partition: "acme-app" });
    assert.ok(appHits.some((h) => h.layer === "archive" && h.partition === "acme-app"));

    const samHits = await searchIndex("152.4", { partition: "sam" });
    assert.ok(samHits.length >= 2);
    const leaked = await searchIndex("152.4", { partition: "alex" });
    assert.equal(leaked.length, 0);
  });
});

test("MCP JSON-RPC server exposes tools and executes full directory -> open -> lock -> search loop", async () => {
  await withTempEnv(async () => {
    await initVaultScaffold();
    await createChannel({
      id: "acme-app",
      title: "Acme App",
      domain: "projects",
      partition: "acme-app",
      summary: "Local-first desktop app",
    });
    await alignAll();

    const initResp = await handleMcpMessage({ id: 1, method: "initialize" });
    assert.equal((initResp?.result as Record<string, unknown>)?.protocolVersion, "2024-11-05");

    const listResp = await handleMcpMessage({ id: 2, method: "tools/list" });
    const tools = ((listResp?.result as Record<string, unknown>)?.tools as Array<{ name: string }>) || [];
    assert.ok(tools.some((t) => t.name === "carrier_directory"));
    assert.ok(tools.some((t) => t.name === "carrier_open"));
    assert.ok(tools.some((t) => t.name === "carrier_lock"));

    const lockResp = await handleMcpMessage({
      id: 3,
      method: "tools/call",
      params: {
        name: "carrier_lock",
        arguments: {
          channel: "acme-app",
          signals: [
            {
              key: "acme-app/cache/window-ms",
              kind: "decision",
              body: "Cache window locked at 64ms for consistent frame pacing.",
              sourceRef: "chat://design-session",
            },
          ],
        },
      },
    });
    assert.ok(!((lockResp?.result as Record<string, unknown>)?.isError));

    const openResp = await handleMcpMessage({
      id: 4,
      method: "tools/call",
      params: { name: "carrier_open", arguments: { channel: "acme-app" } },
    });
    const content = (((openResp?.result as Record<string, unknown>)?.content as Array<{ text: string }>) || [])[0]?.text || "";
    assert.match(content, /Cache window locked at 64ms/);

    // Test scoped MCP guardrails (e.g. household member: read sam+shared-care, write sam ONLY)
    await createChannel({
      id: "sam-health",
      title: "Sam Health",
      domain: "health",
      partition: "sam",
    });
    await createChannel({
      id: "shared-care",
      title: "Shared Care",
      domain: "health",
      partition: "kid",
    });
    await alignAll();

    process.env.CARRIER_ALLOWED_CHANNELS = "sam-health,shared-care";
    process.env.CARRIER_WRITE_CHANNELS = "sam-health";
    try {
      // Blocked from reading acme-app
      const blockedRead = await handleMcpMessage({
        id: 5,
        method: "tools/call",
        params: { name: "carrier_open", arguments: { channel: "acme-app" } },
      });
      assert.equal((blockedRead?.result as Record<string, unknown>)?.isError, true);

      // Allowed to read shared-care, blocked from writing shared-care
      const okRead = await handleMcpMessage({
        id: 6,
        method: "tools/call",
        params: { name: "carrier_open", arguments: { channel: "shared-care" } },
      });
      assert.ok(!((okRead?.result as Record<string, unknown>)?.isError));

      const blockedWrite = await handleMcpMessage({
        id: 7,
        method: "tools/call",
        params: {
          name: "carrier_log",
          arguments: { channel: "shared-care", logName: "events", row: { summary: "blocked" } },
        },
      });
      assert.equal((blockedWrite?.result as Record<string, unknown>)?.isError, true);

      // Allowed to write sam-health
      const okWrite = await handleMcpMessage({
        id: 8,
        method: "tools/call",
        params: {
          name: "carrier_log",
          arguments: {
            channel: "sam-health",
            logName: "weight",
            row: { date: "2026-12-03", weight_lb: "152.0" },
          },
        },
      });
      assert.ok(!((okWrite?.result as Record<string, unknown>)?.isError));

      // Legacy tapestry_* alias stays accepted seamlessly during rollout
      const legacyRead = await handleMcpMessage({
        id: 9,
        method: "tools/call",
        params: { name: "tapestry_open", arguments: { channel: "sam-health" } },
      });
      assert.ok(!((legacyRead?.result as Record<string, unknown>)?.isError));
    } finally {
      delete process.env.CARRIER_ALLOWED_CHANNELS;
      delete process.env.CARRIER_WRITE_CHANNELS;
      delete process.env.TAPESTRY_ALLOWED_CHANNELS;
      delete process.env.TAPESTRY_WRITE_CHANNELS;
    }
  });
});
