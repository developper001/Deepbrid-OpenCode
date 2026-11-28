#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

process.env.NODE_NO_WARNINGS = "1";
function runCommand(command, args, options = {}) {
  if (process.platform === "win32") {
    return spawnSync("cmd.exe", ["/d", "/s", "/c", command, ...args], {
      ...options,
      shell: false,
    });
  }
  return spawnSync(command, args, { ...options, shell: false });
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const skipInstall = args.has("--skip-install");
const published = args.has("--published");
const force = args.has("--force");
const skipRestart = args.has("--skip-restart");
const skipVsCode = args.has("--skip-vscode");

const targetDir = path.join(os.homedir(), ".config", "opencode");
const targetPath = path.join(targetDir, "opencode.jsonc");
const examplePath = path.join(root, "opencode.example.jsonc");

function runNpmInstall() {
  console.log("Running npm install...");
  const result = runCommand("npm", ["install", "--no-fund", "--audit=false"], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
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

function isOpenCodeInstalled() {
  const result = runCommand("opencode", ["--version"], {
    stdio: "ignore",
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  return result.status === 0;
}

function installOpenCodeIfMissing() {
  if (isOpenCodeInstalled()) return true;

  console.log("");
  console.log("OpenCode CLI not found. Installing @opencode/cli globally...");
  const result = runCommand("npm", ["install", "-g", "@opencode/cli", "--no-fund", "--audit=false"], {
    stdio: "inherit",
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  if (result.status !== 0) {
    console.warn("OpenCode CLI installation did not complete successfully.");
    console.warn("Run manually: npm install -g @opencode/cli");
    return false;
  }
  if (!isOpenCodeInstalled()) {
    console.warn("OpenCode CLI is still not available on PATH.");
    console.warn("Reopen your terminal, then run: npm install -g @opencode/cli");
    return false;
  }
  console.log("OpenCode CLI installed.");
  return true;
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
  const result = runCommand("opencode", ["service", "restart"], {
    stdio: "inherit",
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

function findVsix() {
  const visixDir = path.join(root, "visix");
  if (fs.existsSync(visixDir)) {
    const match = fs
      .readdirSync(visixDir)
      .find((name) => name.toLowerCase().endsWith(".vsix"));
    if (match) return path.join(visixDir, match);
  }
  const rootMatch = fs
    .readdirSync(root)
    .find((name) => name.toLowerCase().endsWith(".vsix"));
  return rootMatch ? path.join(root, rootMatch) : null;
}

function isVsCodeInstalled() {
  const result = runCommand("code", ["--version"], {
    stdio: "ignore",
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  return result.status === 0;
}

function isExtensionInstalled(extensionId) {
  const result = runCommand("code", ["--list-extensions"], {
    encoding: "utf8",
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  if (result.status !== 0 || typeof result.stdout !== "string") return false;
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .includes(extensionId.toLowerCase());
}

function installVsCodeExtension() {
  const vsixPath = findVsix();
  const extensionId = "sr-web-studio.opencode-unofficial";

  if (!isVsCodeInstalled()) {
    console.log("");
    console.log("VS Code CLI was not found on PATH.");
    if (vsixPath) console.log(`VSIX available at: ${vsixPath}`);
    console.log("Install VS Code, then run: code --install-extension <path-to-vsix>");
    return;
  }

  if (isExtensionInstalled(extensionId)) {
    console.log(`VS Code extension already installed: ${extensionId}`);
    return;
  }

  if (!vsixPath) {
    console.log("");
    console.log(`VS Code extension not installed: ${extensionId}`);
    console.log("No .vsix file was found in the repository.");
    return;
  }

  console.log(`Installing VS Code extension from: ${vsixPath}`);
  const result = runCommand("code", ["--install-extension", vsixPath, "--force"], {
    stdio: "inherit",
    timeout: 120000,
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  if (result.status !== 0) {
    console.warn("VS Code extension installation did not complete successfully.");
    console.warn(`Run manually: code --install-extension "${vsixPath}"`);
  } else {
    console.log("VS Code extension installation requested. Reload or restart VS Code if needed.");
  }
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

if (!skipVsCode) installVsCodeExtension();
const openCodeReady = skipRestart ? isOpenCodeInstalled() : installOpenCodeIfMissing();
if (openCodeReady && !skipRestart) restartOpenCode();
