#!/usr/bin/env node
// Stage the standalone Node runtime the packaged app runs its server on, into
// desktop/resources/node-runtime, which electron-builder ships as extraResources.
//
// Input : the official Node.js "darwin-arm64" tarball for BUNDLED_NODE_VERSION
// Output: desktop/resources/node-runtime/bin/node  + NODE-LICENSE
// Idempotent; `--out <dir>` overrides the output root.
//
// Why a separate Node at all: the Paperclip agent runtime (ACPX behind the Rust
// supervisor) authenticates the executable it launches the sidecar from. On
// macOS it requires that the path it hands down equals the sidecar's own
// process.execPath. Running the server from Electron's embedded Node goes
// through a shell shim that execs the app binary, so those two paths never
// match and every agent run fails with "Verified runtime executable path is
// invalid". A real Node executable launched from its own path satisfies it.
//
// Integrity: the tarball's SHA-256 is pinned below and checked on every run, so
// a mirror cannot substitute a different build (the checksum file published next
// to the tarball is not trusted on its own; the pinned value was cross-checked
// against three independent mirrors).

import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { desktopRoot, log } from "./lib.mjs";

const STEP = "stage-node-runtime";

export const BUNDLED_NODE_VERSION = "24.15.0";
// sha256 of node-v24.15.0-darwin-arm64.tar.gz
export const BUNDLED_NODE_SHA256 = "372331b969779ab5d15b949884fc6eaf88d5afe87bde8ba881d6400b9100ffc4";
// nodejs.org is unreachable from this network; these mirrors serve the identical file.
const MIRRORS = [
  "https://npmmirror.com/mirrors/node",
  "https://cdn.npmmirror.com/binaries/node",
];
const TARBALL = `node-v${BUNDLED_NODE_VERSION}-darwin-arm64.tar.gz`;

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index !== -1 && process.argv[index + 1] ? path.resolve(process.argv[index + 1]) : null;
}

const fileName = `node-v${BUNDLED_NODE_VERSION}-darwin-arm64`;
const outRoot = arg("out") ?? path.join(desktopRoot, "resources", "node-runtime");
const cacheDir = path.join(os.homedir(), ".cache", "paperclip-shell", "node");
const cacheTarball = path.join(cacheDir, TARBALL);
const outBin = path.join(outRoot, "bin", "node");
const outLicense = path.join(outRoot, "NODE-LICENSE");
const stampFile = path.join(outRoot, "node-runtime.json");

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

async function fetchTarball(destination) {
  let lastError = null;
  for (const mirror of MIRRORS) {
    const url = `${mirror}/v${BUNDLED_NODE_VERSION}/${TARBALL}`;
    log(STEP, `downloading ${url}`);
    try {
      const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(10 * 60 * 1000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      writeFileSync(destination, bytes);
      return;
    } catch (error) {
      lastError = error;
      log(STEP, `mirror failed (${error.message}); trying the next one`);
    }
  }
  throw new Error(`could not download ${TARBALL} from any mirror: ${lastError?.message}`);
}

// --- 1. Obtain the tarball (cache, then download) -------------------------
mkdirSync(cacheDir, { recursive: true });
if (!existsSync(cacheTarball) || sha256(cacheTarball) !== BUNDLED_NODE_SHA256) {
  if (existsSync(cacheTarball)) log(STEP, "cached tarball does not match the pinned hash; downloading again");
  await fetchTarball(cacheTarball);
}
const digest = sha256(cacheTarball);
if (digest !== BUNDLED_NODE_SHA256) {
  rmSync(cacheTarball, { force: true });
  throw new Error(`${TARBALL} sha256 mismatch: expected ${BUNDLED_NODE_SHA256}, received ${digest}`);
}
log(STEP, `tarball sha256 verified: ${digest.slice(0, 16)}…`);

// --- 2. Extract only the executable and its licence -----------------------
const scratch = path.join(cacheDir, `extract-${process.pid}`);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });
const { execFileSync } = await import("node:child_process");
execFileSync("tar", ["-xzf", cacheTarball, "-C", scratch, `${fileName}/bin/node`, `${fileName}/LICENSE`], { stdio: "inherit" });
const extractedNode = path.join(scratch, fileName, "bin", "node");
const extractedLicense = path.join(scratch, fileName, "LICENSE");
if (!existsSync(extractedNode) || !existsSync(extractedLicense)) {
  throw new Error(`tarball did not contain ${fileName}/bin/node and ${fileName}/LICENSE`);
}

// --- 3. Verify the extracted executable is what it claims to be ------------
// It must run on a clean machine with nothing but macOS: every dynamic library
// it links has to come from the system, never from a package manager.
const linked = execFileSync("/usr/bin/otool", ["-L", extractedNode], { encoding: "utf8" })
  .split("\n").slice(1)
  .map((line) => line.trim().split(" ")[0])
  .filter(Boolean);
const nonSystem = linked.filter((lib) => !/^\/(usr\/lib|System)\//.test(lib));
if (nonSystem.length > 0) {
  throw new Error(`bundled Node links non-system libraries and would not run on a clean machine: ${nonSystem.join(", ")}`);
}
const reported = execFileSync(extractedNode, ["-p", "process.versions.node"], { encoding: "utf8" }).trim();
if (reported !== BUNDLED_NODE_VERSION) {
  throw new Error(`bundled Node reports v${reported}, expected v${BUNDLED_NODE_VERSION}`);
}

// --- 4. Install into resources ---------------------------------------------
rmSync(outRoot, { recursive: true, force: true });
mkdirSync(path.join(outRoot, "bin"), { recursive: true });
cpSync(extractedNode, outBin);
chmodSync(outBin, 0o755);
cpSync(extractedLicense, outLicense);
writeFileSync(stampFile, `${JSON.stringify({
  version: BUNDLED_NODE_VERSION,
  tarball: TARBALL,
  tarballSha256: BUNDLED_NODE_SHA256,
  executableSha256: sha256(outBin),
}, null, 2)}\n`);
// Only bin/node is shipped: npm, corepack, headers and docs stay out of the app.
rmSync(scratch, { recursive: true, force: true });

log(STEP, `node v${BUNDLED_NODE_VERSION} (darwin-arm64) -> ${outBin}`);
log(STEP, `system libraries only: ${linked.length} linked, 0 non-system`);
