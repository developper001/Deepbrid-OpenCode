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

const targetDir = path.join(os.homedir(), ".config", "opencode");
const targetPath = path.join(targetDir, "opencode.jsonc");
const examplePath = path.join(root, "opencode.example.jsonc");

function runNpmInstall() {
  console.log("Running npm install...");
  const result = spawnSync("npm", ["install"], {
    cwd: root,
    stdio: "inherit",
    shell: true,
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

if (fs.existsSync(targetPath) && !force) {
  const backupPath = `${targetPath}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  fs.copyFileSync(targetPath, backupPath);
  console.log(`Existing config backed up to: ${backupPath}`);
}

fs.writeFileSync(targetPath, contents, "utf8");
console.log(`Wrote OpenCode config: ${targetPath}`);
console.log(published ? "Mode: published package" : `Mode: local development (${makeLocalPackageUrl()})`);
console.log("Restart OpenCode or run: opencode service restart");
