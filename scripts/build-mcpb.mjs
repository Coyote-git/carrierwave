#!/usr/bin/env node
/**
 * Builds a reproducible, zero-dependency MCP Bundle (carrierwave.mcpb)
 * for GitHub Releases and the Official MCP Registry (`registryType: "mcpb"`).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const distDir = path.join(repoRoot, "server", "dist");
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const version = pkg.version || "3.1.0";

if (!fs.existsSync(path.join(distDir, "cli.js"))) {
  console.error("Missing server/dist/cli.js — run `npm run build` first.");
  process.exit(1);
}

const outDir = path.join(repoRoot, "dist-mcpb");
const stageDir = path.join(outDir, "stage");
const outFile = path.join(outDir, "carrierwave.mcpb");

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(stageDir, "server", "dist"), { recursive: true });

// Copy compiled JS (zero runtime deps — Node 22 built-in node:sqlite)
fs.cpSync(distDir, path.join(stageDir, "server", "dist"), { recursive: true });
fs.copyFileSync(path.join(repoRoot, "LICENSE"), path.join(stageDir, "LICENSE"));
fs.copyFileSync(path.join(repoRoot, "README.md"), path.join(stageDir, "README.md"));
const iconSrc = path.join(repoRoot, ".claude-plugin", "icon.png");
if (fs.existsSync(iconSrc)) {
  fs.copyFileSync(iconSrc, path.join(stageDir, "icon.png"));
}

// Minimal ESM package.json so Node treats server/dist/*.js as ESM inside the unpacked bundle
fs.writeFileSync(
  path.join(stageDir, "package.json"),
  JSON.stringify({ name: "carrierwave", version, type: "module", license: "MIT" }, null, 2) + "\n",
);

// MCPB manifest.json (schema 0.3)
const manifest = {
  manifest_version: "0.3",
  name: "carrierwave",
  display_name: "CarrierWave",
  version,
  description:
    "Files-first agent memory: per-channel Markdown projections, lossless logs & Node 22 SQLite MCP",
  long_description:
    "CarrierWave compiles lean, token-budgeted Markdown projections by domain and channel (DIRECTORY.md -> projection.md) so active constraints and current decisions stay in working memory without prompt bloat or cross-topic bleed, backed by raw lossless append-only logs and immutable transcript archives indexed in zero-dependency Node 22 SQLite (FTS5 + typed log_rows SQL).",
  author: {
    name: "Coyote-git",
    url: "https://github.com/Coyote-git",
  },
  homepage: "https://carrierwave.coyotes.cloud",
  repository: {
    type: "git",
    url: "https://github.com/Coyote-git/carrierwave",
  },
  license: "MIT",
  icon: "icon.png",
  keywords: ["memory", "obsidian", "markdown", "sqlite", "fts5", "mcp", "projections"],
  compatibility: {
    platforms: ["darwin", "linux", "win32"],
    runtimes: {
      node: ">=22.0.0",
    },
  },
  server: {
    type: "node",
    entry_point: "server/dist/cli.js",
    mcp_config: {
      command: "node",
      args: ["--no-warnings", "${__dirname}/server/dist/cli.js", "mcp"],
      env: {
        CARRIER_VAULT: "${user_config.vault_path}",
      },
    },
  },
  user_config: {
    vault_path: {
      type: "directory",
      title: "CarrierWave Vault Directory",
      description:
        "Local Obsidian-compatible Markdown folder (default: ~/CarrierWave on macOS/Linux, C:\\Users\\<You>\\CarrierWave on Windows; avoid macOS ~/Documents TCC folders or Windows OneDrive Files On-Demand folders)",
      default: "${HOME}/CarrierWave",
      required: false,
    },
  },
};

fs.writeFileSync(path.join(stageDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

// Zip stage directory into carrierwave.mcpb
execFileSync("zip", ["-rq", outFile, "."], { cwd: stageDir, stdio: "inherit" });

const sha256 = crypto.createHash("sha256").update(fs.readFileSync(outFile)).digest("hex");
const sizeKb = (fs.statSync(outFile).size / 1024).toFixed(1);

console.log(JSON.stringify({ file: outFile, version, sizeKb: Number(sizeKb), sha256 }, null, 2));
