/**
 * Pure-markdown vault I/O for CarrierWave.
 * Zero JSON metadata dependency: channels, domains, rules, and checkpoints all live as
 * Obsidian-native markdown files with typed YAML frontmatter.
 */
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import {
  attachmentsDir,
  channelDir,
  channelFile,
  channelsRoot,
  checkpointFile,
  checkpointsDir,
  domainFile,
  domainsDir,
  generalDir,
  logsDir,
  rulesDir,
  signalsDir,
  slugify,
  vaultFile,
} from "./paths.js";
import {
  asNullableString,
  asString,
  asStringList,
  parseFrontmatter,
  serializeFrontmatter,
} from "./frontmatter.js";
import type {
  Channel,
  ChannelStatus,
  Checkpoint,
  DomainDoc,
  RuleAtom,
} from "./types.js";

function stamp(): string {
  return new Date().toISOString();
}

export async function initVaultScaffold(): Promise<{ vaultRoot: string; created: string[] }> {
  const created: string[] = [];
  const dirs = [generalDir(), rulesDir(), domainsDir(), channelsRoot()];
  for (const d of dirs) {
    await fs.mkdir(d, { recursive: true });
  }

  const profilePath = path.join(generalDir(), "profile.md");
  if (!fsSync.existsSync(profilePath)) {
    await fs.writeFile(
      profilePath,
      serializeFrontmatter(
        {
          type: "carrier-profile",
          scope: "general",
          updated: stamp().slice(0, 10),
        },
        `# General Profile\n\n_Always-on life facts loaded into DIRECTORY.md. Keep concise and domain-neutral._\n\n- Add high-level family, machine, and active project pointers here.\n`,
      ),
      "utf8",
    );
    created.push("general/profile.md");
  }

  const householdPath = path.join(generalDir(), "household.md");
  if (!fsSync.existsSync(householdPath)) {
    await fs.writeFile(
      householdPath,
      serializeFrontmatter(
        {
          type: "carrier-shared",
          scope: "household",
          partition: "household",
          updated: stamp().slice(0, 10),
        },
        `# Household Shared Context\n\n_Shared family/home facts that multiple partitions can safely reference via relays._\n`,
      ),
      "utf8",
    );
    created.push("general/household.md");
  }

  const defaultRules: RuleAtom[] = [
    {
      id: "partition-isolation",
      title: "Never cross partitions",
      description: "Keep signals, projections, logs, and search results strictly inside one partition unless explicitly relayed.",
      scopes: ["global"],
      body: "A partition is a hard isolation boundary. Never blend signals or protocols from one person/project partition into another channel's projection or answer unless an explicit relay declares it.",
    },
    {
      id: "archive-cold-default",
      title: "Archive transcripts are cold by default",
      description: "Prefer compiled projection.md and locked signals; use Archive search on demand.",
      scopes: ["global"],
      body: "Start from `DIRECTORY.md` and the active channel's `projection.md`. Query Layer 0 Archive transcripts via `carrier search` when you need raw detail or provenance verification.",
    },
    {
      id: "lock-vs-provisional",
      title: "Provisional auto-capture, explicit lock",
      description: "Auto-capture durable updates as provisional; flip to locked when the human confirms.",
      scopes: ["global"],
      body: "When the human says `lock` (or confirms pending items in chat), land signals as `status: locked`. Before compaction or on session close without explicit confirmation, capture durable updates as `status: provisional` so nothing is lost and review happens naturally in the next relevant chat.",
    },
  ];

  for (const r of defaultRules) {
    const p = path.join(rulesDir(), `${r.id}.md`);
    if (!fsSync.existsSync(p)) {
      await saveRuleAtom(r);
      created.push(`general/rules/${r.id}.md`);
    }
  }

  const agentsPath = vaultFile("AGENTS.md");
  if (!fsSync.existsSync(agentsPath)) {
    await fs.writeFile(
      agentsPath,
      serializeFrontmatter(
        { type: "carrier-agents", version: "3.0" },
        `# CarrierWave — Agent Entry Contract

Vault markdown is the human-readable truth; Layer 0 Archive holds immutable raw transcripts.

## Loop (any harness: Hermes, Claude Code, AGY, CLI, MCP)

1. **Orient (Tier 0):** Run \`carrier directory\` (or read \`DIRECTORY.md\`).
2. **Open (+1 layer) & expand on demand:** Infer the relevant channel and run \`carrier open <channel>\` (or read \`channels/<id>/projection.md\`). Never cross partitions. Expand relevant \`→ signals/<id>.md\` or \`→ expand: checkpoints/...\` files before advising.
3. **Review in chat:** If \`projection.md\` has a **Needs Review** section (\`provisional\` signals or expired \`reviewBy\` dates), briefly ask the user in chat to confirm or tweak, then run \`carrier lock\`.
4. **Drill down on demand:** Run \`carrier search "<query>" --partition <p>\` to search across Signals, Logs, and Layer 0 Archive.
5. **Write:**
   - Cross-day numeric/event trends (workouts, weight, vitals, doses, events) → \`carrier log <channel> <logName> --row '{...}'\`
   - Explicit user confirmation ("lock it") → \`carrier lock <channel> ...\`
   - Before compaction / end of sitting without confirmation → \`carrier capture <channel> ...\` (lands as \`provisional\`)
6. **Verify & Align:** Never hand-edit \`projection.md\` or \`DIRECTORY.md\`. Run \`carrier align\` and \`carrier check\`.
7. **Subagents:** Read-only on CarrierWave; return findings to the parent session.
`,
      ),
      "utf8",
    );
    created.push("AGENTS.md");
  }

  return { vaultRoot: vaultFile(), created };
}

// ---------------------------------------------------------------------------
// Rules (Atomic Behavioral Rules)
// ---------------------------------------------------------------------------

export async function listRuleAtoms(): Promise<RuleAtom[]> {
  let names: string[];
  try {
    names = await fs.readdir(rulesDir());
  } catch {
    return [];
  }
  const out: RuleAtom[] = [];
  for (const name of names) {
    if (!name.endsWith(".md") || name.startsWith(".") || name.startsWith("_")) continue;
    const id = name.slice(0, -3);
    try {
      const raw = await fs.readFile(path.join(rulesDir(), name), "utf8");
      const { frontmatter, body } = parseFrontmatter(raw);
      out.push({
        id: asString(frontmatter.id, id),
        title: asString(frontmatter.title, id),
        description: asString(frontmatter.description, ""),
        scopes: asStringList(frontmatter.scopes),
        body: body.trim(),
      });
    } catch {
      /* skip malformed */
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export async function saveRuleAtom(rule: RuleAtom): Promise<string> {
  await fs.mkdir(rulesDir(), { recursive: true });
  const p = path.join(rulesDir(), `${rule.id}.md`);
  const md = serializeFrontmatter(
    {
      type: "carrier-rule",
      id: rule.id,
      title: rule.title,
      description: rule.description,
      scopes: rule.scopes,
    },
    `# ${rule.title}\n\n${rule.body.trim()}\n`,
  );
  await fs.writeFile(p, md, "utf8");
  return p;
}

// ---------------------------------------------------------------------------
// Domains (Flat Domain Lens Docs — NOT nested folders)
// ---------------------------------------------------------------------------

export async function listDomains(): Promise<DomainDoc[]> {
  let names: string[];
  try {
    names = await fs.readdir(domainsDir());
  } catch {
    return [];
  }
  const out: DomainDoc[] = [];
  for (const name of names) {
    if (!name.endsWith(".md") || name.startsWith(".") || name.startsWith("_")) continue;
    const id = name.slice(0, -3);
    const d = await loadDomain(id);
    if (d) out.push(d);
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export async function loadDomain(domainId: string): Promise<DomainDoc | null> {
  try {
    const raw = await fs.readFile(domainFile(domainId), "utf8");
    const { frontmatter, body } = parseFrontmatter(raw);
    return {
      id: asString(frontmatter.id, domainId),
      title: asString(frontmatter.title, domainId),
      summary: asString(frontmatter.summary, ""),
      rules: asStringList(frontmatter.rules),
      body: body.trim(),
    };
  } catch {
    return null;
  }
}

export async function saveDomain(doc: DomainDoc): Promise<string> {
  await fs.mkdir(domainsDir(), { recursive: true });
  const p = domainFile(doc.id);
  const md = serializeFrontmatter(
    {
      type: "carrier-domain",
      id: doc.id,
      title: doc.title,
      summary: doc.summary,
      rules: doc.rules,
    },
    doc.body.trim() + "\n",
  );
  await fs.writeFile(p, md, "utf8");
  return p;
}

// ---------------------------------------------------------------------------
// Channels (Flat 1-level topic workspaces under channels/<id>/)
// ---------------------------------------------------------------------------

export async function listChannels(opts: {
  includeArchived?: boolean;
  domain?: string;
  partition?: string;
} = {}): Promise<Channel[]> {
  let names: string[];
  try {
    names = await fs.readdir(channelsRoot());
  } catch {
    return [];
  }
  const out: Channel[] = [];
  for (const name of names) {
    if (name.startsWith(".") || name.startsWith("_")) continue;
    const p = channelFile(name, "channel.md");
    if (!fsSync.existsSync(p)) continue;
    try {
      const ch = await loadChannel(name);
      if (ch.status === "archived" && !opts.includeArchived) continue;
      if (opts.domain && ch.domain !== opts.domain) continue;
      if (opts.partition && ch.partition !== opts.partition) continue;
      out.push(ch);
    } catch {
      /* skip */
    }
  }
  return out.sort((a, b) => {
    const d = a.domain.localeCompare(b.domain);
    return d !== 0 ? d : a.id.localeCompare(b.id);
  });
}

export async function loadChannel(channelId: string): Promise<Channel> {
  const raw = await fs.readFile(channelFile(channelId, "channel.md"), "utf8");
  const { frontmatter, body } = parseFrontmatter(raw);
  return {
    id: asString(frontmatter.id, channelId),
    title: asString(frontmatter.title, channelId),
    domain: asString(frontmatter.domain, "general"),
    partition: asString(frontmatter.partition, channelId),
    status: (asString(frontmatter.status, "active") as ChannelStatus) || "active",
    summary: asString(frontmatter.summary, ""),
    relays: asStringList(frontmatter.relays),
    rules: asStringList(frontmatter.rules),
    cwd: asNullableString(frontmatter.cwd),
    body: body.trim(),
    createdAt: asString(frontmatter.createdAt, stamp()),
    updatedAt: asString(frontmatter.updatedAt, stamp()),
  };
}

export async function saveChannel(channel: Channel): Promise<string> {
  const dir = channelDir(channel.id);
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(signalsDir(channel.id), { recursive: true });
  await fs.mkdir(logsDir(channel.id), { recursive: true });
  await fs.mkdir(checkpointsDir(channel.id), { recursive: true });
  await fs.mkdir(attachmentsDir(channel.id), { recursive: true });

  channel.updatedAt = stamp();
  const md = serializeFrontmatter(
    {
      type: "carrier-channel",
      id: channel.id,
      title: channel.title,
      domain: channel.domain,
      partition: channel.partition,
      status: channel.status,
      summary: channel.summary,
      relays: channel.relays,
      rules: channel.rules,
      cwd: channel.cwd,
      createdAt: channel.createdAt,
      updatedAt: channel.updatedAt,
    },
    (channel.body.trim() || `# ${channel.title}\n`) + "\n",
  );
  const p = channelFile(channel.id, "channel.md");
  await fs.writeFile(p, md, "utf8");
  return p;
}

export async function createChannel(input: {
  id?: string;
  title: string;
  domain: string;
  partition?: string;
  summary?: string;
  relays?: string[];
  rules?: string[];
  cwd?: string | null;
  body?: string;
}): Promise<Channel> {
  const id = slugify(input.id || input.title);
  if (!id) throw new Error("channel id or title required");
  const now = stamp();
  const ch: Channel = {
    id,
    title: input.title.trim(),
    domain: slugify(input.domain) || "general",
    partition: slugify(input.partition || id) || id,
    status: "active",
    summary: (input.summary || input.title).trim(),
    relays: input.relays || [],
    rules: input.rules || [],
    cwd: input.cwd ?? null,
    body:
      input.body?.trim() ||
      `# ${input.title.trim()}\n\n## Goals\n\n- (define standing goals and constraints here)\n`,
    createdAt: now,
    updatedAt: now,
  };
  await saveChannel(ch);
  return ch;
}

// ---------------------------------------------------------------------------
// Checkpoints (Lightweight Sitting Summaries -> Layer 0 Archive)
// ---------------------------------------------------------------------------

export async function listCheckpoints(
  channelId: string,
  limit?: number,
): Promise<Checkpoint[]> {
  let names: string[];
  try {
    names = await fs.readdir(checkpointsDir(channelId));
  } catch {
    return [];
  }
  const out: Checkpoint[] = [];
  for (const name of names) {
    if (!name.endsWith(".md") || name.startsWith(".") || name.startsWith("_")) continue;
    const id = name.slice(0, -3);
    try {
      const raw = await fs.readFile(checkpointFile(channelId, id), "utf8");
      const { frontmatter, body } = parseFrontmatter(raw);
      out.push({
        id: asString(frontmatter.id, id),
        channel: asString(frontmatter.channel, channelId),
        partition: asString(frontmatter.partition, ""),
        title: asString(frontmatter.title, id),
        timestamp: asString(frontmatter.timestamp, ""),
        sourceRef: asNullableString(frontmatter.sourceRef),
        signalIds: asStringList(frontmatter.signalIds),
        summary: body.trim(),
      });
    } catch {
      /* skip */
    }
  }
  out.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return limit ? out.slice(0, limit) : out;
}

export async function saveCheckpoint(cp: Checkpoint): Promise<string> {
  await fs.mkdir(checkpointsDir(cp.channel), { recursive: true });
  const p = checkpointFile(cp.channel, cp.id);
  const md = serializeFrontmatter(
    {
      type: "carrier-checkpoint",
      id: cp.id,
      channel: cp.channel,
      partition: cp.partition,
      title: cp.title,
      timestamp: cp.timestamp,
      sourceRef: cp.sourceRef,
      signalIds: cp.signalIds,
    },
    cp.summary.trim() + "\n",
  );
  await fs.writeFile(p, md, "utf8");
  return p;
}

export async function readGeneralDoc(name: string): Promise<string> {
  try {
    const raw = await fs.readFile(path.join(generalDir(), name), "utf8");
    return parseFrontmatter(raw).body.trim();
  } catch {
    return "";
  }
}
