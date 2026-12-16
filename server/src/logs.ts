/**
 * Layer 1 Logs — append-only structured time-series markdown tables per channel.
 * Workouts, daily weights, lab draws, vitals, dose logs, and event timelines live here
 * instead of polluting active Signals.
 */
import fs from "node:fs/promises";
import fsSync from "node:fs";
import { logFile, logsDir, slugify } from "./paths.js";
import {
  asString,
  asStringList,
  parseFrontmatter,
  serializeFrontmatter,
} from "./frontmatter.js";
import { loadChannel } from "./vault.js";
import type { LogTable } from "./types.js";

function escapeCell(v: unknown): string {
  return String(v ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  // Handle escaped pipes \|
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (trimmed[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += trimmed[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

export function parseLogMarkdown(
  channelId: string,
  name: string,
  raw: string,
): LogTable {
  const { frontmatter, body } = parseFrontmatter(raw);
  const lines = body.split(/\r?\n/);

  const description = asString(frontmatter.description, "");
  const descLine = description ? `_${description}_` : "";
  let columns = asStringList(frontmatter.columns);
  const rows: Array<Record<string, string>> = [];
  const noteLines: string[] = [];

  let inTable = false;
  let sawSeparator = false;
  let tableColumns: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
      const cells = splitTableRow(trimmed);
      if (!inTable) {
        inTable = true;
        sawSeparator = false;
        tableColumns = cells.map((c) => c.trim());
        if (columns.length === 0) columns = tableColumns;
        continue;
      }
      if (!sawSeparator && cells.every((c) => /^:?-+:?$/.test(c))) {
        sawSeparator = true;
        continue;
      }
      const row: Record<string, string> = {};
      const cols = tableColumns.length ? tableColumns : columns;
      for (let i = 0; i < cols.length; i++) {
        row[cols[i]!] = cells[i] ?? "";
      }
      rows.push(row);
    } else {
      if (inTable && trimmed === "") {
        inTable = false;
      } else if (!inTable && !trimmed.startsWith("# ") && !(descLine && trimmed === descLine)) {
        noteLines.push(line);
      }
    }
  }

  let projectRows: number | undefined;
  if (typeof frontmatter.projectRows === "number" && Number.isFinite(frontmatter.projectRows)) {
    projectRows = Math.max(0, Math.floor(frontmatter.projectRows));
  } else if (frontmatter.cold === true) {
    projectRows = 0;
  }

  return {
    name,
    channel: asString(frontmatter.channel, channelId),
    partition: asString(frontmatter.partition, ""),
    description,
    columns: columns.length ? columns : tableColumns,
    rows,
    notes: noteLines.join("\n").trim(),
    projectRows,
  };
}

export function serializeLogTable(table: LogTable): string {
  const cols = table.columns.length
    ? table.columns
    : Array.from(new Set(table.rows.flatMap((r) => Object.keys(r))));

  const header = `| ${cols.map(escapeCell).join(" | ")} |`;
  const sep = `| ${cols.map(() => "---").join(" | ")} |`;
  const rowLines = table.rows.map(
    (r) => `| ${cols.map((c) => escapeCell(r[c] ?? "")).join(" | ")} |`,
  );

  const bodyParts = [
    `# Log — ${table.name}`,
    "",
    ...(table.description ? [`_${table.description}_`, ""] : []),
    header,
    sep,
    ...rowLines,
    ...(table.notes ? ["", table.notes] : []),
    "",
  ];

  return serializeFrontmatter(
    {
      type: "carrier-log",
      name: table.name,
      channel: table.channel,
      partition: table.partition,
      description: table.description || undefined,
      projectRows: typeof table.projectRows === "number" ? table.projectRows : undefined,
      columns: cols,
      updatedAt: new Date().toISOString(),
    },
    bodyParts.join("\n"),
  );
}

export async function listLogs(channelId: string): Promise<LogTable[]> {
  let names: string[];
  try {
    names = await fs.readdir(logsDir(channelId));
  } catch {
    return [];
  }
  const out: LogTable[] = [];
  for (const name of names) {
    if (!name.endsWith(".md") || name.startsWith(".")) continue;
    const logName = name.slice(0, -3);
    try {
      const raw = await fs.readFile(logFile(channelId, logName), "utf8");
      out.push(parseLogMarkdown(channelId, logName, raw));
    } catch {
      /* skip */
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export async function loadLog(
  channelId: string,
  logName: string,
): Promise<LogTable | null> {
  const p = logFile(channelId, logName);
  if (!fsSync.existsSync(p)) return null;
  const raw = await fs.readFile(p, "utf8");
  return parseLogMarkdown(channelId, slugify(logName), raw);
}

export async function appendLogRow(
  channelId: string,
  logName: string,
  row: Record<string, unknown>,
  opts: { description?: string; sourceRef?: string | null; columns?: string[]; projectRows?: number } = {},
): Promise<{ path: string; rowCount: number; table: LogTable }> {
  const ch = await loadChannel(channelId);
  const cleanName = slugify(logName);
  if (!cleanName) throw new Error("log name required");

  await fs.mkdir(logsDir(channelId), { recursive: true });
  const existing = await loadLog(channelId, cleanName);

  const normalizedRow: Record<string, string> = {};
  if (!("date" in row) && !("Date" in row) && !("timestamp" in row)) {
    normalizedRow.date = new Date().toISOString().slice(0, 10);
  }
  for (const [k, v] of Object.entries(row)) {
    normalizedRow[k] = escapeCell(v);
  }
  if (opts.sourceRef && !normalizedRow.sourceRef && !normalizedRow.source) {
    normalizedRow.sourceRef = opts.sourceRef;
  }

  const columns = existing?.columns.length
    ? Array.from(new Set([...existing.columns, ...Object.keys(normalizedRow)]))
    : opts.columns?.length
      ? Array.from(new Set([...opts.columns, ...Object.keys(normalizedRow)]))
      : Object.keys(normalizedRow);

  const projectRows =
    typeof opts.projectRows === "number" && Number.isFinite(opts.projectRows)
      ? Math.max(0, Math.floor(opts.projectRows))
      : existing?.projectRows;

  const table: LogTable = {
    name: cleanName,
    channel: ch.id,
    partition: ch.partition,
    description: existing?.description || opts.description || "",
    columns,
    rows: [...(existing?.rows || []), normalizedRow],
    notes: existing?.notes || "",
    projectRows,
  };

  const p = logFile(channelId, cleanName);
  await fs.writeFile(p, serializeLogTable(table), "utf8");
  return { path: p, rowCount: table.rows.length, table };
}
