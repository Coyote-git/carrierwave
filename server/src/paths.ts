/**
 * Path & URI resolution for CarrierWave (Communications / Signals memory architecture).
 *
 * Vault (lean Obsidian-synced markdown):   CARRIER_VAULT   (default ~/CarrierWave, auto-fallback ~/Documents/CarrierWave & ~/Documents/Tapestry)
 * Archive (immutable raw logs, rsync/NAS): CARRIER_ARCHIVE (default ~/CarrierWaveRaw, fallback ~/TapestryRaw)
 * Derived Index (rebuildable SQLite):      CARRIER_INDEX   (default ~/.carrierwave/index.db)
 */
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CarrierConfig } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..");

function envFirst(...names: string[]): string | undefined {
  for (const n of names) {
    const v = process.env[n]?.trim();
    // Ignore unexpanded MCPB/template placeholders like "${user_config.vault_path}"
    if (v && !/^\$\{[^}]+\}$/.test(v)) return v;
  }
  return undefined;
}

function preferPaths(primary: string, ...fallbacks: string[]): string {
  if (fsSync.existsSync(primary)) return primary;
  for (const candidate of fallbacks) {
    if (fsSync.existsSync(candidate)) return candidate;
  }
  return primary;
}

export interface PathAccessProbe {
  label: string;
  path: string;
  exists: boolean;
  readable: boolean;
  writable: boolean;
  ok: boolean;
  code: "OK" | "MISSING" | "EPERM_TCC" | "EPERM" | "ERROR";
  /** True when the path sits outside macOS TCC-protected folders (~/Documents, ~/Desktop, ~/Downloads). */
  tccSafe: boolean;
  hint?: string;
}

const MAC_TCC_DIRS = ["Documents", "Desktop", "Downloads"] as const;

/**
 * True when `targetPath` sits inside a macOS TCC-protected user folder
 * (~/Documents, ~/Desktop, ~/Downloads). Terminal hosts and adhoc-signed binaries
 * can silently lose access to these folders after updates, causing EPERM errors.
 */
export function isMacProtectedPath(targetPath: string): boolean {
  const resolved = path.resolve(expandHome(targetPath));
  if (process.platform === "darwin") {
    const home = os.homedir();
    const candidates = MAC_TCC_DIRS.map((d) => path.join(home, d));
    for (const base of candidates) {
      if (resolved === base || resolved.startsWith(base + path.sep)) {
        return true;
      }
    }
  }
  return /^\/Users\/[^/]+\/(Documents|Desktop|Downloads)(\/|$)/i.test(resolved);
}

/**
 * Active read + write probe against a directory (or parent dir of a file).
 * Unlike `existsSync`/`statSync` — which can return a false positive under macOS TCC —
 * this actually calls `readdirSync` and creates/unlinks a tiny probe file.
 */
export function probePathAccess(
  label: string,
  targetPath: string,
  mode: "dir" | "file" = "dir",
): PathAccessProbe {
  const resolved = path.resolve(expandHome(targetPath));
  const dirToProbe = mode === "file" ? path.dirname(resolved) : resolved;
  const tccProtected = isMacProtectedPath(resolved);
  const tccSafe = !tccProtected;
  const exists = fsSync.existsSync(dirToProbe);

  if (!exists) {
    return {
      label,
      path: resolved,
      exists: false,
      readable: false,
      writable: false,
      ok: true,
      code: "MISSING",
      tccSafe,
      hint: tccProtected
        ? `Path is inside a macOS TCC-protected folder (${dirToProbe}). Prefer ~/CarrierWave so terminal/host updates never revoke access.`
        : undefined,
    };
  }

  let readable = false;
  let writable = false;
  let errCode = "";
  let errMsg = "";

  try {
    fsSync.readdirSync(dirToProbe);
    readable = true;
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    errCode = e.code || "ERR";
    errMsg = e.message || String(err);
  }

  if (readable) {
    const probeFile = path.join(
      dirToProbe,
      `.carrierwave-probe-${process.pid}-${Date.now()}.tmp`,
    );
    try {
      fsSync.writeFileSync(probeFile, "ok", { flag: "wx" });
      fsSync.unlinkSync(probeFile);
      writable = true;
    } catch (err) {
      try {
        if (fsSync.existsSync(probeFile)) fsSync.unlinkSync(probeFile);
      } catch {
        /* ignore cleanup error */
      }
      const e = err as NodeJS.ErrnoException;
      errCode = e.code || "ERR";
      errMsg = e.message || String(err);
    }
  }

  if (readable && writable) {
    return {
      label,
      path: resolved,
      exists: true,
      readable: true,
      writable: true,
      ok: true,
      code: "OK",
      tccSafe,
      hint:
        process.platform === "darwin" && tccProtected
          ? `Advisory: ${label} sits inside a macOS TCC-protected folder (~/Documents, ~/Desktop, or ~/Downloads). Move it to ~/CarrierWave to avoid EPERM lockouts after terminal or agent host updates.`
          : undefined,
    };
  }

  const isPerm = errCode === "EPERM" || errCode === "EACCES";
  const code = isPerm ? (tccProtected ? "EPERM_TCC" : "EPERM") : "ERROR";
  const hint =
    code === "EPERM_TCC"
      ? `ACCESS_BLOCKED (macOS TCC ${errCode}) on "${resolved}". macOS silently revokes ~/Documents, ~/Desktop, and ~/Downloads access when adhoc-signed terminal hosts (e.g. herdr/Moshi) update. Permanent fix: move your vault outside ~/Documents (recommended: ~/CarrierWave) and set CARRIER_VAULT=~/CarrierWave (or vaultPath in ~/.carrierwave/config.json). Temporary fix: remove & re-add your terminal host in System Settings -> Privacy & Security -> Full Disk Access, then fully restart it.`
      : isPerm
        ? `ACCESS_BLOCKED (${errCode}) on "${resolved}": ${errMsg}. Check directory permissions or host sandbox settings.`
        : `Access probe failed on "${resolved}": ${errMsg}`;

  return {
    label,
    path: resolved,
    exists: true,
    readable,
    writable,
    ok: false,
    code,
    tccSafe,
    hint,
  };
}

/**
 * Turns raw EPERM / EACCES filesystem errors into an actionable, fail-loud diagnostic
 * so agents and users immediately see macOS TCC blocks instead of silent memory drift.
 */
export function formatAccessError(err: unknown, fallbackPath?: string): string {
  const e = err as NodeJS.ErrnoException | undefined;
  const rawMsg = err instanceof Error ? err.message : String(err);
  const code = e?.code || (/\bEPERM\b/.test(rawMsg) ? "EPERM" : /\bEACCES\b/.test(rawMsg) ? "EACCES" : "");
  if (code !== "EPERM" && code !== "EACCES") {
    return rawMsg;
  }
  const errPath =
    (typeof e?.path === "string" && e.path) ||
    rawMsg.match(/['"]([^'"]+)['"]/)?.[1] ||
    fallbackPath ||
    "";
  const tcc = errPath ? isMacProtectedPath(errPath) : false;
  if (tcc) {
    return (
      `ACCESS_BLOCKED (macOS TCC ${code} on ${errPath}): This shell/host process cannot read or write inside ~/Documents, ~/Desktop, or ~/Downloads. ` +
      `Tell the user immediately. Permanent fix: move the vault outside ~/Documents (recommended: ~/CarrierWave) and set CARRIER_VAULT=~/CarrierWave (or vaultPath in ~/.carrierwave/config.json). ` +
      `Or re-grant Full Disk Access to the host binary (e.g. herdr/Terminal) and fully restart it.`
    );
  }
  return `ACCESS_BLOCKED (${code}${errPath ? ` on ${errPath}` : ""}): ${rawMsg}. Check filesystem permissions or run \`carrier doctor\`.`;
}

export function expandHome(p: string): string {
  if (p === "~" || p === "${HOME}" || p === "%USERPROFILE%") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  if (p.startsWith("${HOME}/") || p.startsWith("${HOME}\\")) {
    return path.join(os.homedir(), p.slice("${HOME}/".length));
  }
  if (p.startsWith("%USERPROFILE%/") || p.startsWith("%USERPROFILE%\\")) {
    return path.join(os.homedir(), p.slice("%USERPROFILE%/".length));
  }
  return p;
}

export function defaultHostId(): string {
  const hostEnv = envFirst("CARRIER_HOST", "TAPESTRY_HOST");
  if (hostEnv) {
    return slugify(hostEnv);
  }
  const h = os.hostname().toLowerCase();
  if (h.includes("mini")) return "mini";
  if (h.includes("macbook")) return "mbp";
  return slugify(h.replace(/\.local$/, "")) || "local";
}

export function configDir(): string {
  const homeEnv = envFirst("CARRIER_HOME", "TAPESTRY_HOME");
  if (homeEnv) {
    return path.resolve(expandHome(homeEnv));
  }
  return preferPaths(
    path.join(os.homedir(), ".carrierwave"),
    path.join(os.homedir(), ".tapestry"),
  );
}

export function configPath(): string {
  return path.join(configDir(), "config.json");
}

export function loadConfig(): CarrierConfig {
  let fileCfg: Partial<CarrierConfig> = {};
  try {
    const raw = fsSync.readFileSync(configPath(), "utf8");
    fileCfg = JSON.parse(raw) as Partial<CarrierConfig>;
  } catch {
    /* optional config file */
  }

  const vaultPath = path.resolve(
    expandHome(
      envFirst("CARRIER_VAULT", "TAPESTRY_VAULT") ||
        fileCfg.vaultPath ||
        preferPaths(
          path.join(os.homedir(), "CarrierWave"),
          path.join(os.homedir(), "Documents", "CarrierWave"),
          path.join(os.homedir(), "Documents", "Tapestry"),
        ),
    ),
  );

  const archivePath = path.resolve(
    expandHome(
      envFirst("CARRIER_ARCHIVE", "TAPESTRY_ARCHIVE") ||
        fileCfg.archivePath ||
        preferPaths(
          path.join(os.homedir(), "CarrierWaveRaw"),
          path.join(os.homedir(), "TapestryRaw"),
        ),
    ),
  );

  const indexPath = path.resolve(
    expandHome(
      envFirst("CARRIER_INDEX", "TAPESTRY_INDEX") ||
        fileCfg.indexPath ||
        path.join(configDir(), "index.db"),
    ),
  );

  const personalEnv = envFirst("CARRIER_PERSONAL_VAULT", "TAPESTRY_PERSONAL_VAULT");
  const personalVaultPath = personalEnv
    ? path.resolve(expandHome(personalEnv))
    : fileCfg.personalVaultPath
      ? path.resolve(expandHome(fileCfg.personalVaultPath))
      : undefined;

  return {
    host: fileCfg.host || defaultHostId(),
    vaultPath,
    archivePath,
    indexPath,
    personalVaultPath,
    sharedSoulPath: fileCfg.sharedSoulPath ? path.resolve(expandHome(fileCfg.sharedSoulPath)) : undefined,
    nasArchivePath: envFirst("CARRIER_NAS_ARCHIVE", "TAPESTRY_NAS_ARCHIVE") || fileCfg.nasArchivePath,
    miniSyncTarget: envFirst("CARRIER_MINI_SYNC", "TAPESTRY_MINI_SYNC") || fileCfg.miniSyncTarget,
    personPartitions: fileCfg.personPartitions,
    defaultMessagingPartition: fileCfg.defaultMessagingPartition,
    partitionRoutes: fileCfg.partitionRoutes || [],
  };
}

export function getVaultRoot(): string {
  return loadConfig().vaultPath;
}

export function getArchiveRoot(): string {
  return loadConfig().archivePath;
}

export function getIndexPath(): string {
  return loadConfig().indexPath;
}

export function slugify(input: string, maxLen = 64): string {
  return (input || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
}

// Vault directory helpers
export function vaultFile(...parts: string[]): string {
  return path.join(getVaultRoot(), ...parts);
}

export function generalDir(): string {
  return vaultFile("general");
}

export function rulesDir(): string {
  return vaultFile("general", "rules");
}

export function domainsDir(): string {
  return vaultFile("domains");
}

export function domainFile(domainId: string): string {
  return path.join(domainsDir(), `${domainId}.md`);
}

export function channelsRoot(): string {
  return vaultFile("channels");
}

export function channelDir(channelId: string): string {
  return path.join(channelsRoot(), channelId);
}

export function channelFile(channelId: string, ...parts: string[]): string {
  return path.join(channelDir(channelId), ...parts);
}

export function signalsDir(channelId: string): string {
  return channelFile(channelId, "signals");
}

export function signalFile(channelId: string, signalId: string): string {
  return path.join(signalsDir(channelId), `${signalId}.md`);
}

export function logsDir(channelId: string): string {
  return channelFile(channelId, "logs");
}

export function logFile(channelId: string, logName: string): string {
  const clean = logName.endsWith(".md") ? logName : `${logName}.md`;
  return path.join(logsDir(channelId), clean);
}

export function checkpointsDir(channelId: string): string {
  return channelFile(channelId, "checkpoints");
}

export function checkpointFile(channelId: string, checkpointId: string): string {
  return path.join(checkpointsDir(channelId), `${checkpointId}.md`);
}

export function attachmentsDir(channelId: string): string {
  return channelFile(channelId, "attachments");
}

export function directoryFile(): string {
  return vaultFile("DIRECTORY.md");
}

/**
 * Resolve a logical CarrierWave sourceRef URI to a local filesystem path when applicable.
 * Supported schemes:
 *   archive://<relPath>[#L123]
 *   vault://<relPath>            (optional personal Obsidian vault configured via CARRIER_PERSONAL_VAULT)
 *   carrier://<relPath>          (CarrierWave vault itself; legacy tapestry:// accepted)
 *   log://<channel>/<logName>[#row]
 *   attachment://<channel>/<file>
 *   chat://<desc>                (non-file reference; returns null path, marked non-file)
 */
export function resolveSourceRef(
  uri: string | null | undefined,
  cfg?: CarrierConfig,
): {
  scheme: string;
  filePath: string | null;
  fragment: string | null;
  checkable: boolean;
} {
  if (!uri || !uri.trim()) {
    return { scheme: "none", filePath: null, fragment: null, checkable: false };
  }
  const trimmed = uri.trim();
  const [withoutFrag, frag] = trimmed.split("#");
  const fragment = frag ?? null;
  const c = cfg || loadConfig();

  if (withoutFrag.startsWith("archive://")) {
    const rel = withoutFrag.slice("archive://".length);
    return {
      scheme: "archive",
      filePath: path.join(c.archivePath, rel),
      fragment,
      checkable: true,
    };
  }
  if (withoutFrag.startsWith("carrier://")) {
    const rel = withoutFrag.slice("carrier://".length);
    return {
      scheme: "carrier",
      filePath: path.join(c.vaultPath, rel),
      fragment,
      checkable: true,
    };
  }
  if (withoutFrag.startsWith("tapestry://")) {
    const rel = withoutFrag.slice("tapestry://".length);
    return {
      scheme: "tapestry",
      filePath: path.join(c.vaultPath, rel),
      fragment,
      checkable: true,
    };
  }
  if (withoutFrag.startsWith("vault://")) {
    const rel = withoutFrag.slice("vault://".length);
    const base = c.personalVaultPath;
    if (!base) {
      return { scheme: "vault", filePath: null, fragment, checkable: false };
    }
    return {
      scheme: "vault",
      filePath: path.join(base, rel),
      fragment,
      checkable: true,
    };
  }
  if (withoutFrag.startsWith("log://")) {
    const rel = withoutFrag.slice("log://".length);
    const [ch, logName] = rel.split("/");
    if (ch && logName) {
      const clean = logName.endsWith(".md") ? logName : `${logName}.md`;
      return {
        scheme: "log",
        filePath: path.join(c.vaultPath, "channels", ch, "logs", clean),
        fragment,
        checkable: true,
      };
    }
    return { scheme: "log", filePath: null, fragment, checkable: true };
  }
  if (withoutFrag.startsWith("attachment://")) {
    const rel = withoutFrag.slice("attachment://".length);
    const slash = rel.indexOf("/");
    if (slash > 0) {
      const ch = rel.slice(0, slash);
      const rest = rel.slice(slash + 1);
      return {
        scheme: "attachment",
        filePath: path.join(c.vaultPath, "channels", ch, "attachments", rest),
        fragment,
        checkable: true,
      };
    }
    return { scheme: "attachment", filePath: null, fragment, checkable: true };
  }
  if (withoutFrag.startsWith("chat://") || withoutFrag.startsWith("http://") || withoutFrag.startsWith("https://")) {
    return { scheme: withoutFrag.split("://")[0]!, filePath: null, fragment, checkable: false };
  }
  // Bare absolute path (POSIX or Windows drive)
  if (withoutFrag.startsWith("/") || /^[A-Za-z]:[\\/]/.test(withoutFrag)) {
    return { scheme: "file", filePath: withoutFrag, fragment, checkable: true };
  }
  return { scheme: "freeform", filePath: null, fragment, checkable: false };
}
