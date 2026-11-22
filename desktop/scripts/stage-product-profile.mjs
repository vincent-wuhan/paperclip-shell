#!/usr/bin/env node
// stage-product-profile.mjs — 按 BB_PROFILE 写 desktop/resources/product.json，
// 让多产品（Benyue Console / 悦铭视频工坊）各自隔离 userData 与本地端口。
// full: 兼容存量生产数据（userData 保持 Electron 默认 @paperclipai/desktop，端口 3187）
// video: userData=xin.yueming.videoforge，端口 3188
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const profileName = process.env.BB_PROFILE?.trim() || "full";

const PROFILES = {
  full: { userDataName: null, port: 3187 }, // null = 不写 userDataName，保持默认（兼容存量生产数据）
  video: { userDataName: "xin.yueming.videoforge", port: 3188 },
};

const profile = PROFILES[profileName];
if (!profile) {
  console.error(`${path.basename(import.meta.url)}: unknown BB_PROFILE "${profileName}"`);
  process.exit(1);
}

const resources = path.join(desktopRoot, "resources");
mkdirSync(resources, { recursive: true });
const product = profile.userDataName ? { userDataName: profile.userDataName, port: profile.port } : { port: profile.port };
writeFileSync(path.join(resources, "product.json"), JSON.stringify(product, null, 2) + "\n");
console.log(`${path.basename(import.meta.url)}: staged product.json for BB_PROFILE=${profileName} →`, JSON.stringify(product));
