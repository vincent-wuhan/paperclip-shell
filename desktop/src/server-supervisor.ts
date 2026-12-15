import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
  type WriteStream,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadProductProfile } from "./product.js";
import { serverEntry, serverRoot, dataHome, logsDir, serverLogFile, serverBundledPluginsRoot, bbvideoResourcesRoot, bbvideoHome } from "./paths.js";
import { resolveUserPath } from "./user-path.js";
import { ENTRY_ENV, SHIM_ENV, writeNodeShim } from "./node-shim.js";

/**
 * Auto-install keys for the first-party vertical plugins bundled with the
 * desktop build. Each key maps to a bundle under
 * <bundled root>/distribution/ declared in catalog.json (staged by
 * scripts/stage-vertical-plugins.mjs); keys and catalog entries must stay
 * in sync.
 */
export const DESKTOP_AUTO_INSTALL_KEYS = [
  "bb-video",
  "bb-audio",
  "beacon",
  "tradewind",
  "tradewind.bilibili",
  "tradewind.channels",
  "tradewind.cockpit",
  "tradewind.douyin",
  "tradewind.intel",
  "tradewind.matrix",
  "tradewind.dispatch",
  "tradewind.wechat",
  "walker",
  "walker.opskeeper",
] as const;

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * The bundled bootstrap that loads the server with a Node-compatible execPath.
 *
 * Inside the asar archive when the server runs under Electron (its Node reads
 * asar natively). A standalone Node cannot open an asar archive, so when the
 * server is launched with one the file has to come from the unpacked copy
 * electron-builder places next to it (see `asarUnpack` in electron-builder.yml).
 */
export function serverBootstrapEntry(standalone: boolean): string {
  const insideArchive = path.join(moduleDir, "server-bootstrap.cjs");
  if (!standalone) return insideArchive;
  // <app>/Contents/Resources/app.asar/dist/… -> …/app.asar.unpacked/dist/…
  const archive = `${path.sep}app.asar${path.sep}`;
  const at = insideArchive.lastIndexOf(archive);
  if (at === -1) return insideArchive; // not in an archive (dev): the file is on disk as is
  const unpacked = `${insideArchive.slice(0, at)}${path.sep}app.asar.unpacked${path.sep}${insideArchive.slice(at + archive.length)}`;
  if (!existsSync(unpacked)) {
    throw new Error(
      `server bootstrap is not available outside the app archive: ${unpacked}. ` +
        "A standalone Node cannot read app.asar; declare dist/server-bootstrap.cjs under asarUnpack.",
    );
  }
  return unpacked;
}

export interface SupervisorOptions {
  /** Fixed port. Default 0 -> let the server pick (detect-port) and report it. */
  port?: number;
  onLog?: (line: string) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
  /** Reported once the shell PATH has been resolved, before the spawn. */
  onEnvResolved?: (info: { pathSource: string; pathEntries: number }) => void;
  /**
   * Reported as soon as the server process exists, long before it is healthy.
   * Hands over the same stop() the resolved supervisor carries, so the caller
   * can end the process if the app quits while startServer() is still waiting
   * for the health check. Without it a quit during that window leaves the
   * server running with no parent, holding the port and the database.
   */
  onSpawned?: (stop: () => Promise<void>) => void;
}

export interface StartedServer {
  port: number;
  baseUrl: string;
  stop: () => Promise<void>;
}

const HEALTH_TIMEOUT_MS = Number(process.env.PAPERCLIP_DESKTOP_HEALTH_TIMEOUT_MS ?? 240_000);
const SHUTDOWN_TIMEOUT_MS = 15_000;
// First-launch toolchain copy: a few seconds on a cold disk. The call is
// synchronous, so a hang here would stall startup with nothing in server.log.
const BOOTSTRAP_TIMEOUT_MS = 60_000;
// 端口按产品隔离：product.json（BB_PROFILE 装配）优先，env 次之，默认 3187。
// 不隔离则多产品共抢 3187，后启动者连不上或互相顶掉（2026-11-22 悦铭/业务台冲突实录）。
const DEFAULT_PORT = Number(process.env.PAPERCLIP_DESKTOP_PORT ?? loadProductProfile().port ?? 3187);

/**
 * Run scripts/bootstrap-bbvideo.mjs (userData copy of the bundled toolchain
 * and ffmpeg) before the server starts. Failures are logged only.
 *
 * This always runs under the Electron binary, whatever runtime the server
 * itself uses: without ELECTRON_RUN_AS_NODE the binary starts as a GUI app
 * that never exits, and because this call is synchronous the whole startup
 * stalls behind it with no server log at all.
 */
function bootstrapBbvideo(env: NodeJS.ProcessEnv): void {
  // build.mjs copies scripts/bootstrap-bbvideo.mjs into dist/, so this
  // resolves both in dev (dist bundle) and in the packaged app.
  const script = path.join(moduleDir, "bootstrap-bbvideo.mjs");
  if (!existsSync(script)) return; // layout without the script: skip silently
  try {
    const childEnv: NodeJS.ProcessEnv = { ...env, ELECTRON_RUN_AS_NODE: "1" };
    const result = spawnSync(process.execPath, [script, "--resources", path.dirname(bbvideoResourcesRoot()), "--user-data", path.dirname(bbvideoHome())], {
      encoding: "utf8",
      env: childEnv,
      timeout: BOOTSTRAP_TIMEOUT_MS,
    });
    if (result.error) {
      // A timeout is reported as an error with signal SIGTERM; the copy is
      // best-effort and re-runs on the next launch, so this must not block.
      console.error(`[bbvideo] bootstrap ${result.error.name === "TimeoutError" ? `timed out after ${BOOTSTRAP_TIMEOUT_MS}ms` : `failed (non-fatal)`}: ${result.error.message}`);
      return;
    }
    if (result.status !== 0) {
      console.error(`[bbvideo] bootstrap exited ${result.status}: ${result.stderr ?? ""}`);
    }
  } catch (error) {
    console.error(`[bbvideo] bootstrap failed (non-fatal): ${error}`);
  }
}

function serverEnv(port: number, userPath: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // A Finder-launched app gets a minimal PATH, which hides user-installed
    // agent CLIs (claude, codex, ...) from the server's command resolution.
    // Prepend the shim dir so `node` (and sibling tool shims) always resolve
    // for server-spawned children regardless of the user's shell PATH.
    PATH: `${path.join(dataHome(), "bin")}:${userPath}`,
    // Never inherit a developer's own Paperclip home / instance.
    PAPERCLIP_HOME: dataHome(),
    PAPERCLIP_INSTANCE_ID: "desktop",
    PAPERCLIP_MIGRATION_PROMPT: "never",
    PAPERCLIP_MIGRATION_AUTO_APPLY: "true",
    // Authenticated mode: assistant connections (MCP) require real user
    // accounts; better-auth only initializes outside local_trusted.
    PAPERCLIP_DEPLOYMENT_MODE: "authenticated",
    PAPERCLIP_BIND: "loopback",
    PAPERCLIP_OPEN_ON_LISTEN: "false",
    NODE_ENV: "production",
    PORT: String(port),
    // Assistant connections (public MCP): loopback-only origin derived from the
    // actual listen port so OAuth issuer/resource stay consistent.
    PAPERCLIP_PUBLIC_URL: `http://127.0.0.1:${port}`,
    // Electron's Node exposes electron-specific version keys; the server only
    // cares about process.versions.node, which is Electron's bundled Node.
    ELECTRON_RUN_AS_NODE: undefined as unknown as string,
  };
}

/**
 * Where the bundled standalone Node lives inside the app (staged by
 * scripts/stage-node-runtime.mjs, shipped as extraResources).
 */
export function bundledNodeSource(): string | null {
  const file = path.join(process.resourcesPath, "node-runtime", "bin", "node");
  return existsSync(file) ? file : null;
}

/**
 * Make the bundled standalone Node runnable and return its path.
 *
 * The server must run from a real Node executable, not from Electron's
 * embedded one: the agent runtime authenticates the executable it launches
 * its sidecar from, and on macOS requires that the path it hands down equals
 * the sidecar's own process.execPath. Electron's runtime reaches the server
 * through a shell shim that execs the app binary, so those paths never match
 * and every agent run fails with "Verified runtime executable path is
 * invalid".
 *
 * The executable is copied into <userData>/paperclip/bin rather than run in
 * place. The agent supervisor materializes a private, read-only copy of it
 * next to itself, which needs a writable directory of the user's own; inside
 * the signed bundle that is not available (and fails outright on a read-only
 * mount). The copy is refreshed when the bundled binary's digest changes.
 *
 * The returned path is realpath-resolved because the supervisor compares the
 * path it passes down against process.execPath character for character, and a
 * symlinked directory (e.g. /var or /tmp on macOS) would make them differ.
 */
export function materializeBundledNode(): string | null {
  const source = bundledNodeSource();
  if (!source) return null;
  const binDir = path.join(dataHome(), "bin");
  const target = path.join(binDir, "node");
  try {
    mkdirSync(binDir, { recursive: true });
    const digest = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");
    const wanted = digest(source);
    let current = "";
    try { current = digest(target); } catch { current = ""; }
    if (current !== wanted) {
      // Copy beside the target, then rename: a half-written executable is never
      // the one a concurrent launch would pick up.
      const staging = path.join(binDir, `.node-${process.pid}.tmp`);
      copyFileSync(source, staging);
      chmodSync(staging, 0o755);
      renameSync(staging, target);
    }
    return realpathSync(target);
  } catch (error) {
    console.error(`[desktop] bundled Node could not be materialized, falling back to Electron's runtime: ${error}`);
    return null;
  }
}

export async function startServer(options: SupervisorOptions = {}): Promise<StartedServer> {
  const port = options.port ?? DEFAULT_PORT;
  mkdirSync(logsDir(), { recursive: true });
  const logStream: WriteStream = createWriteStream(serverLogFile(), { flags: "a" });

  // An operator-supplied runtime wins; otherwise the bundled standalone Node;
  // Electron's embedded runtime is the last resort (dev builds without a
  // staged runtime, or a failed copy). Agents cannot start under the fallback.
  const standaloneNode =
    process.env.PAPERCLIP_DESKTOP_NODE_BIN?.trim() ||
    materializeBundledNode() ||
    undefined;
  const command = standaloneNode || process.execPath;
  const userPath = resolveUserPath();
  options.onEnvResolved?.({
    pathSource: userPath.source,
    pathEntries: userPath.value.split(":").filter(Boolean).length,
  });
  const env = serverEnv(port, userPath.value);
  // Authenticated mode requires BETTER_AUTH_SECRET; persist one per instance
  // (dataHome survives restarts) instead of baking a secret into the repo.
  const secretPath = path.join(dataHome(), "auth-secret.key");
  if (!existsSync(secretPath)) {
    mkdirSync(path.dirname(secretPath), { recursive: true });
    writeFileSync(secretPath, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
  }
  env.BETTER_AUTH_SECRET = readFileSync(secretPath, "utf8").trim();
  if (standaloneNode) delete env.ELECTRON_RUN_AS_NODE;
  else env.ELECTRON_RUN_AS_NODE = "1";

  // The server spawns its own children with `process.execPath`, and the agent
  // directory probe does so with an EMPTY environment. Under Electron that
  // drops ELECTRON_RUN_AS_NODE and the child dies with "Unable to find
  // Electron app at ...". The bootstrap points the server's process.execPath at
  // a shim that re-exports the runtime as Node regardless of the environment.
  const entry = serverEntry();
  env[ENTRY_ENV] = entry;

  // First-party vertical plugins: point the server at the bundled root and
  // extend the self-hosted auto-install list. The server refuses to start on
  // auto-install keys that resolve to no bundle, so only inject when the
  // staged distribution catalog is actually present (dev builds without a
  // plugin stage keep the stock kubernetes-only behavior).
  const bundledRoot = serverBundledPluginsRoot();
  const catalogFile = path.join(bundledRoot, "distribution", "catalog.json");
  if (existsSync(catalogFile)) {
    env.PAPERCLIP_BUNDLED_PLUGIN_ROOT = bundledRoot;
    // Profile builds bundle only a subset (BB_PROFILE in
    // stage-vertical-plugins.mjs): the server refuses to start on auto-install
    // keys with no bundle, so intersect the key list with the actual catalog.
    let catalogKeys: readonly string[] = [];
    try {
      const catalog = JSON.parse(readFileSync(catalogFile, "utf8"));
      catalogKeys = Array.isArray(catalog.plugins) ? catalog.plugins.map((entry: { key?: string }) => entry.key).filter(Boolean) : [];
    } catch {
      catalogKeys = [];
    }
    const keys = catalogKeys.length > 0
      ? DESKTOP_AUTO_INSTALL_KEYS.filter((key) => catalogKeys.includes(key))
      : [...DESKTOP_AUTO_INSTALL_KEYS];
    if (keys.length > 0) env.PAPERCLIP_DESKTOP_AUTO_INSTALL_KEYS = keys.join(",");
  }
  if (!standaloneNode) {
    const shim = writeNodeShim(
      path.join(dataHome(), "bin", "paperclip-node"),
      process.execPath,
    );
    env[SHIM_ENV] = shim;
  }

  // Self-contained bb-video environment: bootstrap the userData copy of the
  // bundled toolchain/ffmpeg BEFORE the server spawns (synchronous; a failure
  // is logged and must not block startup), then expose the stable paths and
  // prepend the bin dir so bare `ffmpeg` resolves to the bundled binary.
  bootstrapBbvideo(env);
  const bbBin = path.join(bbvideoHome(), "bin");
  env.BB_VIDEO_HOME = path.join(bbvideoHome(), "toolchain");
  env.BB_VIDEO_PYTHON ??= "python3";
  env.PATH = [bbBin, env.PATH].filter(Boolean).join(":");

  const child: ChildProcess = spawn(command, [serverBootstrapEntry(Boolean(standaloneNode))], {
    cwd: serverRoot(),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let resolvedPort = port;
  let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;

  const forward = (chunk: Buffer) => {
    const text = chunk.toString();
    logStream.write(text);
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      options.onLog?.(line);
      const match = line.match(/https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)/);
      if (match) resolvedPort = Number(match[1]);
    }
  };
  child.stdout?.on("data", forward);
  child.stderr?.on("data", forward);
  child.on("exit", (code, signal) => {
    exited = { code, signal };
    logStream.end();
    options.onExit?.({ code, signal });
  });

  const stop = async (): Promise<void> => {
    if (exited || child.killed) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, SHUTDOWN_TIMEOUT_MS);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill("SIGTERM");
    });
  };
  options.onSpawned?.(stop);

  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    if (exited) {
      await stop();
      throw new Error(
        `Paperclip server exited before becoming healthy (code=${exited.code} signal=${exited.signal}). ` +
          `See ${serverLogFile()}`,
      );
    }
    try {
      const response = await fetch(`http://127.0.0.1:${resolvedPort}/api/health`, {
        signal: AbortSignal.timeout(2000),
      });
      if (response.ok) {
        return { port: resolvedPort, baseUrl: `http://127.0.0.1:${resolvedPort}`, stop };
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  await stop();
  throw new Error(
    `Paperclip server did not become healthy within ${HEALTH_TIMEOUT_MS}ms` +
      `${lastError ? ` (${(lastError as Error).message})` : ""}. See ${serverLogFile()}`,
  );
}
