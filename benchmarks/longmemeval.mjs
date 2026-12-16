#!/usr/bin/env node
/**
 * CarrierWave Official LongMemEval_S Retrieval Benchmark Runner.
 *
 * Evaluates CarrierWave's real Layer 0 Archive + SQLite FTS5 `searchIndex()`
 * against the official public LongMemEval_S dataset (xiaowu0162/longmemeval-cleaned).
 *
 * Usage:
 *   node --no-warnings benchmarks/longmemeval.mjs [--limit 50] [--dataset path] [--verbose]
 *
 * Metrics reported per official question_type:
 *   - Hit@5 / Hit@10 / Hit@20: at least 1 ground-truth answer session retrieved in top-K unique sessions
 *   - FullRecall@10 / @20:     ALL ground-truth answer sessions retrieved (strict multi-session metric)
 *   - MRR:                     Mean Reciprocal Rank of first ground-truth answer session
 *
 * Zero cherry-picking: stratified deterministic sampling across all 6 official categories.
 */
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, "../server/dist");
if (!fsSync.existsSync(path.join(distDir, "index.js"))) {
  console.error("Build output missing. Run `npm run build` first.");
  process.exit(1);
}

const { rebuildIndex, searchIndex } = await import("../server/dist/index.js");

const args = process.argv.slice(2);
function getFlag(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const LIMIT = Number(getFlag("limit", "50"));
const VERBOSE = args.includes("--verbose");
const DATASET_PATH = getFlag(
  "dataset",
  path.join(os.homedir(), ".carrierwave", "benchmarks", "longmemeval_s_cleaned.json"),
);

if (!fsSync.existsSync(DATASET_PATH)) {
  console.error(`Dataset not found at ${DATASET_PATH}`);
  console.error(
    'Download it first:\n  mkdir -p ~/.carrierwave/benchmarks && curl -fsSL -o ~/.carrierwave/benchmarks/longmemeval_s_cleaned.json "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json"',
  );
  process.exit(1);
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "can", "could",
  "should", "would", "what", "when", "where", "which", "who", "whom", "whose", "how", "why",
  "about", "into", "have", "has", "had", "did", "does", "do", "doing", "done", "any", "all",
  "our", "your", "you", "my", "me", "i", "a", "an", "to", "of", "in", "on", "is", "it", "or",
  "be", "been", "being", "we", "at", "by", "if", "as", "so", "than", "then", "there", "their",
  "them", "they", "some", "many", "much", "more", "most", "last", "first", "before", "after",
  "ago", "recently", "previously", "earlier", "mentioned", "told", "said", "talked", "asked",
  "remember", "recall", "know", "think", "get", "got", "going", "went", "make", "made", "take",
  "took", "give", "gave", "put", "set", "use", "used", "using", "like", "just", "also", "very",
  "really", "still", "already", "since", "during", "between", "over", "under", "through", "out",
  "up", "down", "off", "back", "again", "once", "two", "one", "time", "times", "day", "days",
  "week", "weeks", "month", "months", "year", "years", "today", "yesterday", "tomorrow", "now",
  "currently", "usually", "often", "always", "never", "please", "help", "suggest", "recommend",
  "give", "tell", "list", "name", "type", "kind", "sort", "total", "long", "far", "old", "new",
]);

function extractAgentKeywords(question) {
  return (question || "")
    .toLowerCase()
    .replace(/[^a-z0-9'\s-]+/g, " ")
    .replace(/'s\b/g, "")
    .replace(/'/g, "")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w))
    .slice(0, 6);
}

function parseHaystackDate(raw) {
  // LongMemEval dates look like "2023/05/20 (Sat) 02:21"
  const m = String(raw || "").match(/(\d{4})\/(\d{2})\/(\d{2})(?:.*?(\d{2}:\d{2}))?/);
  if (!m) return "2023-01-01T00:00:00Z";
  return `${m[1]}-${m[2]}-${m[3]}T${m[4] || "00:00"}:00Z`;
}

function stratifiedSample(items, limit) {
  // Exclude abstention questions (which have no ground-truth answer session) from retrieval recall
  const answerable = items.filter(
    (d) => !String(d.question_id || "").endsWith("_abs") && Array.isArray(d.answer_session_ids) && d.answer_session_ids.length > 0,
  );
  if (limit >= answerable.length) return answerable;

  const byType = new Map();
  for (const item of answerable) {
    const arr = byType.get(item.question_type) || [];
    arr.push(item);
    byType.set(item.question_type, arr);
  }
  const types = Array.from(byType.keys()).sort();
  const selected = [];
  const total = answerable.length;

  // Allocate proportionally, min 1 per category, deterministic even-stride selection
  let remaining = limit;
  const quotas = new Map();
  for (const t of types) {
    const arr = byType.get(t);
    const q = Math.max(1, Math.round((arr.length / total) * limit));
    quotas.set(t, Math.min(q, arr.length));
    remaining -= quotas.get(t);
  }
  // Adjust rounding difference on largest categories
  const sortedBySize = [...types].sort((a, b) => byType.get(b).length - byType.get(a).length);
  let idx = 0;
  while (remaining !== 0) {
    const t = sortedBySize[idx % sortedBySize.length];
    const cur = quotas.get(t);
    if (remaining > 0 && cur < byType.get(t).length) {
      quotas.set(t, cur + 1);
      remaining--;
    } else if (remaining < 0 && cur > 1) {
      quotas.set(t, cur - 1);
      remaining++;
    }
    idx++;
  }

  for (const t of types) {
    const arr = byType.get(t);
    const q = quotas.get(t);
    const stride = arr.length / q;
    for (let i = 0; i < q; i++) {
      selected.push(arr[Math.floor(i * stride)]);
    }
  }
  return selected;
}

const raw = JSON.parse(await fs.readFile(DATASET_PATH, "utf8"));
const sample = stratifiedSample(raw, LIMIT);

console.log(`Loaded LongMemEval_S (${raw.length} total) -> evaluating ${sample.length} stratified answerable questions`);

const root = await fs.mkdtemp(path.join(os.tmpdir(), "carrierwave-lme-"));
process.env.CARRIER_VAULT = path.join(root, "vault");
process.env.CARRIER_ARCHIVE = path.join(root, "archive");
process.env.CARRIER_INDEX = path.join(root, "home", "index.db");
process.env.CARRIER_HOME = path.join(root, "home");

await fs.mkdir(path.join(root, "vault", "channels"), { recursive: true });
await fs.mkdir(path.join(root, "vault", "general"), { recursive: true });
await fs.mkdir(path.join(root, "home"), { recursive: true });

const stats = [];
const misses = [];
const tStart = performance.now();

try {
  for (let qi = 0; qi < sample.length; qi++) {
    const item = sample[qi];
    const archDir = path.join(root, "archive", "lme", "chat");
    await fs.rm(path.join(root, "archive"), { recursive: true, force: true });
    await fs.mkdir(archDir, { recursive: true });

    // Write this problem's haystack sessions into Layer 0 Archive JSONL
    const lines = [];
    for (let si = 0; si < item.haystack_sessions.length; si++) {
      const sessId = item.haystack_session_ids[si];
      const ts = parseHaystackDate(item.haystack_dates[si]);
      const turns = item.haystack_sessions[si] || [];
      for (const turn of turns) {
        if (!turn.content || !turn.content.trim()) continue;
        lines.push(
          JSON.stringify({
            ts,
            sessionId: sessId,
            source: "chat",
            host: "lme",
            partition: "eval",
            role: turn.role || "user",
            text: turn.content,
          }),
        );
      }
    }
    await fs.writeFile(path.join(archDir, `${item.question_id}.jsonl`), lines.join("\n") + "\n", "utf8");
    await rebuildIndex();

    const answerSet = new Set(item.answer_session_ids);

    // Strategy A: Raw question passed directly to searchIndex()
    const rawHits = await searchIndex(item.question, { partition: "eval", layer: "archive", limit: 60 });
    const rawSessions = [];
    for (const h of rawHits) {
      const sid = h.id.split("#L")[0];
      if (!rawSessions.includes(sid)) rawSessions.push(sid);
    }

    // Strategy B: Keyword-cleaned query (simulating an agent stripping stopwords)
    const kws = extractAgentKeywords(item.question);
    const kwHits = kws.length
      ? await searchIndex(kws.join(" "), { partition: "eval", layer: "archive", limit: 60 })
      : [];
    const kwSessions = [];
    for (const h of kwHits) {
      const sid = h.id.split("#L")[0];
      if (!kwSessions.includes(sid)) kwSessions.push(sid);
    }

    const scoreSessions = (sessions) => {
      let firstRank = 0;
      for (let i = 0; i < sessions.length; i++) {
        if (answerSet.has(sessions[i])) {
          firstRank = i + 1;
          break;
        }
      }
      const top5 = new Set(sessions.slice(0, 5));
      const top10 = new Set(sessions.slice(0, 10));
      const top20 = new Set(sessions.slice(0, 20));
      const allIn10 = [...answerSet].every((id) => top10.has(id));
      const allIn20 = [...answerSet].every((id) => top20.has(id));
      return {
        hit5: firstRank > 0 && firstRank <= 5,
        hit10: firstRank > 0 && firstRank <= 10,
        hit20: firstRank > 0 && firstRank <= 20,
        allIn10,
        allIn20,
        mrr: firstRank > 0 ? 1 / firstRank : 0,
        firstRank,
        totalReturned: sessions.length,
      };
    };

    const sRaw = scoreSessions(rawSessions);
    const sKw = scoreSessions(kwSessions);
    stats.push({ type: item.question_type, id: item.question_id, sRaw, sKw });

    if (!sKw.allIn10) {
      misses.push({
        id: item.question_id,
        type: item.question_type,
        question: item.question,
        kws,
        answerSessions: item.answer_session_ids.length,
        kwReturned: kwSessions.length,
        kwFirstRank: sKw.firstRank,
        rawReturned: rawSessions.length,
        rawFirstRank: sRaw.firstRank,
      });
    }
    if (VERBOSE) {
      console.log(
        `[${qi + 1}/${sample.length}] ${item.question_type} | rawRank=${sRaw.firstRank} kwRank=${sKw.firstRank} (ret=${kwSessions.length}) | ${item.question.slice(0, 65)}`,
      );
    }
  }

  const elapsed = ((performance.now() - tStart) / 1000).toFixed(1);
  const pct = (n, d) => `${((n / Math.max(d, 1)) * 100).toFixed(1)}%`;

  console.log(`\nLongMemEval_S Retrieval Recall Benchmark (${sample.length}q, zero-LLM, ${elapsed}s)`);
  console.log("=".repeat(92));
  console.log("  Category                    |  N | Raw Hit@5 | Raw Hit@10 | Raw Hit@20 | All@10 | All@20 | MRR");
  console.log("-".repeat(92));

  const types = Array.from(new Set(stats.map((s) => s.type))).sort();
  for (const t of types) {
    const g = stats.filter((s) => s.type === t);
    const h5 = g.filter((x) => x.sRaw.hit5).length;
    const h10 = g.filter((x) => x.sRaw.hit10).length;
    const h20 = g.filter((x) => x.sRaw.hit20).length;
    const a10 = g.filter((x) => x.sRaw.allIn10).length;
    const a20 = g.filter((x) => x.sRaw.allIn20).length;
    const mrr = g.reduce((a, x) => a + x.sRaw.mrr, 0) / g.length;
    console.log(
      `  ${t.padEnd(27)} | ${String(g.length).padStart(2)} | ${pct(h5, g.length).padStart(9)} | ${pct(h10, g.length).padStart(10)} | ${pct(h20, g.length).padStart(10)} | ${pct(a10, g.length).padStart(6)} | ${pct(a20, g.length).padStart(6)} | ${mrr.toFixed(2)}`,
    );
  }

  const h5 = stats.filter((x) => x.sRaw.hit5).length;
  const h10 = stats.filter((x) => x.sRaw.hit10).length;
  const h20 = stats.filter((x) => x.sRaw.hit20).length;
  const a10 = stats.filter((x) => x.sRaw.allIn10).length;
  const a20 = stats.filter((x) => x.sRaw.allIn20).length;
  const zeroRet = stats.filter((x) => x.sRaw.totalReturned === 0).length;
  const mrr = stats.reduce((a, x) => a + x.sRaw.mrr, 0) / stats.length;

  console.log("-".repeat(92));
  console.log(
    `  OVERALL (Raw-Q, unmodified) | ${String(stats.length).padStart(3)} | ${pct(h5, stats.length).padStart(9)} | ${pct(h10, stats.length).padStart(10)} | ${pct(h20, stats.length).padStart(10)} | ${pct(a10, stats.length).padStart(6)} | ${pct(a20, stats.length).padStart(6)} | ${mrr.toFixed(2)}`,
  );
  console.log(`  Zero-hit queries: ${zeroRet}/${stats.length}`);
  console.log("=".repeat(92));

  console.log(`\nTop failure samples (${misses.length} misses on All@10):`);
  for (const m of misses.slice(0, 12)) {
    console.log(
      `  - [${m.type}] rank=${m.kwFirstRank} ret=${m.kwReturned} (need ${m.answerSessions} sess) kws=[${m.kws.join(", ")}] :: ${m.question}`,
    );
  }
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
