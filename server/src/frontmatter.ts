/**
 * Clean, dependency-free YAML frontmatter parser & serializer for Obsidian-native markdown.
 * Handles scalars, inline arrays, YAML block lists (`- item`), inline JSON objects, and quoted strings.
 */

export type FmScalar = string | number | boolean | null;
export type FmValue = FmScalar | FmScalar[] | Record<string, unknown>;

export interface ParsedMarkdown {
  frontmatter: Record<string, FmValue>;
  body: string;
}

function unquote(s: string): string {
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    if (s.startsWith('"')) {
      try {
        return JSON.parse(s) as string;
      } catch {
        return s.slice(1, -1);
      }
    }
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseScalar(raw: string): FmValue {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    return unquote(s);
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed as FmScalar[];
    } catch {
      const inner = s.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(",").map((part) => {
        const p = part.trim();
        const v = parseScalar(p);
        return (typeof v === "object" && v !== null ? p : v) as FmScalar;
      });
    }
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    try {
      return JSON.parse(s) as Record<string, unknown>;
    } catch {
      return s;
    }
  }
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

export function parseFrontmatter(text: string): ParsedMarkdown {
  const clean = (text || "").replace(/^\uFEFF/, "");
  if (!clean.startsWith("---\n") && !clean.startsWith("---\r\n")) {
    return { frontmatter: {}, body: clean };
  }
  const match = clean.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { frontmatter: {}, body: clean };
  }
  const rawFm = match[1] || "";
  const body = clean.slice(match[0].length);
  const frontmatter: Record<string, FmValue> = {};
  const lines = rawFm.split(/\r?\n/);

  let currentListKey: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trim().startsWith("#")) continue;

    // Block list item under previous key
    const listMatch = line.match(/^\s+-\s+(.*)$/);
    if (listMatch && currentListKey) {
      const arr = frontmatter[currentListKey];
      const item = parseScalar(listMatch[1]!);
      if (Array.isArray(arr)) {
        arr.push(item as FmScalar);
      } else {
        frontmatter[currentListKey] = [item as FmScalar];
      }
      continue;
    }

    currentListKey = null;
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1]!;
    const rawVal = kv[2]!.trim();

    if (rawVal === "") {
      // Peek ahead to see if this is a YAML block list
      const next = lines[i + 1];
      if (next && /^\s+-\s+/.test(next)) {
        frontmatter[key] = [];
        currentListKey = key;
      } else {
        frontmatter[key] = null;
      }
    } else {
      frontmatter[key] = parseScalar(rawVal);
    }
  }

  return { frontmatter, body };
}

function formatScalar(v: FmScalar): string {
  if (v === null) return "null";
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  const s = String(v);
  const needsQuote =
    s === "" ||
    s === "null" ||
    s === "true" ||
    s === "false" ||
    s === "~" ||
    /[:#\[\]{}&*!|>'"%@`\n\r]/.test(s) ||
    s.startsWith(" ") ||
    s.endsWith(" ") ||
    s.startsWith("- ") ||
    /^-?\d+(\.\d+)?$/.test(s);
  return needsQuote ? JSON.stringify(s) : s;
}

export function serializeFrontmatter(
  fm: Record<string, FmValue | undefined>,
  body: string,
): string {
  const lines: string[] = ["---"];
  for (const [k, v] of Object.entries(fm)) {
    if (v === undefined) continue;
    if (v === null) {
      lines.push(`${k}: null`);
    } else if (Array.isArray(v)) {
      if (v.length === 0) {
        lines.push(`${k}: []`);
      } else {
        lines.push(`${k}:`);
        for (const item of v) {
          lines.push(`  - ${formatScalar(item)}`);
        }
      }
    } else if (typeof v === "object") {
      lines.push(`${k}: ${JSON.stringify(v)}`);
    } else {
      lines.push(`${k}: ${formatScalar(v)}`);
    }
  }
  lines.push("---");
  lines.push("");
  const normalizedBody = body.startsWith("\n") ? body.slice(1) : body;
  const out = lines.join("\n") + normalizedBody;
  return out.endsWith("\n") ? out : out + "\n";
}

export function asStringList(v: FmValue | undefined): string[] {
  if (v == null) return [];
  if (Array.isArray(v)) {
    return v.map((x) => String(x ?? "").trim()).filter(Boolean);
  }
  if (typeof v === "string") {
    const s = v.trim();
    if (!s) return [];
    // Space-separated obsidian hashtags or comma-separated list
    if (s.includes("#")) {
      return s
        .split(/\s+/)
        .map((t) => t.replace(/^#/, "").trim())
        .filter(Boolean);
    }
    return s
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
  }
  return [];
}

export function asString(v: FmValue | undefined, fallback = ""): string {
  if (v == null) return fallback;
  return String(v).trim();
}

export function asNullableString(v: FmValue | undefined): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s : null;
}
