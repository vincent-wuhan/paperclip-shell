import { app } from "electron";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

export interface ProductProfile {
  /** Stable userData directory name under ~/Library/Application Support. */
  userDataName?: string;
  /** Local server port (PAPERCLIP_PUBLIC_URL host port). */
  port?: number;
}

/**
 * Per-product identity staged at build time by scripts/stage-product-profile.mjs
 * (BB_PROFILE-driven). Packaged: <app>/Contents/Resources/product.json; dev:
 * desktop/resources/product.json. Missing file = legacy single-product build
 * (userData stays Electron default, port stays env/3187).
 */
export function loadProductProfile(): ProductProfile {
  const file = app.isPackaged
    ? path.join(process.resourcesPath, "product.json")
    : path.resolve(moduleDir, "..", "resources", "product.json");
  try {
    if (!existsSync(file)) return {};
    return JSON.parse(readFileSync(file, "utf8")) as ProductProfile;
  } catch {
    return {};
  }
}
