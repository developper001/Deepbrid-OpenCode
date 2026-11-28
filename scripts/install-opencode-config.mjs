#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const skipInstall = args.has("--skip-install");
const published = args.has("--published");
const force = args.has("--force");
const skipRestart = args.has("--skip-restart");

const targetDir = path.join(os.homedir(), ".config", "opencode");
const targetPath = path.join(targetDir, "opencode.jsonc");
const examplePath = path.join(root, "opencode.example.jsonc");

function runNpmInstall() {
  console.log("Running npm install...");
  const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(npmCommand, ["install", "--no-fund", "--audit=false"], {
    cwd: root,
    stdio: "inherit",
    shell: false,
  });
  if (result.status !== 0) {
    throw new Error(`npm install failed with exit code ${result.status ?? "unknown"}`);
  }
}

function makeLocalPackageUrl() {
  return pathToFileURL(path.join(root, "src", "index.ts")).href;
}

function replacePackageValue(contents) {
  if (published) {
    return contents.replace(/"package"\s*:\s*"[^"]*"/, '"package": "opencode-deepbrid-provider"');
  }
  const url = makeLocalPackageUrl();
  return contents.replace(/"package"\s*:\s*"[^"]*"/, `"package": "${url}"`);
}

if (!skipInstall) {
  runNpmInstall();
}

if (!fs.existsSync(examplePath)) {
  throw new Error(`Example config not found: ${examplePath}`);
}

fs.mkdirSync(targetDir, { recursive: true });

let contents = fs.readFileSync(examplePath, "utf8");
contents = replacePackageValue(contents);

function isOpenCodeInstalled() {
  const result = spawnSync("opencode", ["--version"], {
    stdio: "ignore",
    shell: true,
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  return result.status === 0;
}

function restartOpenCode() {
  if (!isOpenCodeInstalled()) {
    console.log("");
    console.log("OpenCode CLI was not found on PATH.");
    console.log("Install OpenCode from https://opencode.ai, reopen your terminal, then run:");
    console.log("  opencode service restart");
    console.log("  opencode service status");
    return;
  }

  console.log("Restarting OpenCode service...");
  const result = spawnSync("opencode", ["service", "restart"], {
    stdio: "inherit",
    shell: true,
    timeout: 90000,
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  if (result.status !== 0) {
    console.warn("OpenCode service restart did not complete successfully.");
    console.warn("Run manually: opencode service restart");
  } else {
    console.log("OpenCode service restart requested.");
  }
}
if (fs.existsSync(targetPath) && !force) {
  const backupPath = `${targetPath}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  fs.copyFileSync(targetPath, backupPath);
  console.log(`Existing config backed up to: ${backupPath}`);
}

fs.writeFileSync(targetPath, contents, "utf8");
console.log(`Wrote OpenCode config: ${targetPath}`);
console.log(published ? "Mode: published package" : `Mode: local development (${makeLocalPackageUrl()})`);
if (!skipRestart) restartOpenCode();
