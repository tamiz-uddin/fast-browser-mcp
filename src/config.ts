import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BRIDGE_HOST = "127.0.0.1";

export function getBridgePort(): number {
  const parsed = Number(process.env.FBM_PORT || "19222");
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 19222;
}

export function getDataDir(): string {
  const dir = process.env.FBM_DATA_DIR || path.join(os.homedir(), ".fast-browser-mcp");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function getMacrosDir(): string {
  const dir = path.join(getDataDir(), "macros");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function getProjectRoot(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "..");
}

export function getOrCreateToken(): string {
  const tokenPath = path.join(getDataDir(), "token");
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, "utf8").trim();
    if (existing.length >= 24) {
      syncExtensionBridgeConfig(existing, getBridgePort());
      return existing;
    }
  }
  const token = crypto.randomBytes(24).toString("hex");
  fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  syncExtensionBridgeConfig(token, getBridgePort());
  return token;
}

export function syncExtensionBridgeConfig(token: string, port: number): void {
  // Never overwrite the real extension config during isolated test runs
  if (process.env.FBM_DATA_DIR || process.env.FBM_SKIP_EXTENSION_SYNC === "1") {
    return;
  }
  try {
    const extDir = path.join(getProjectRoot(), "extension");
    if (!fs.existsSync(extDir)) return;
    const cfgPath = path.join(extDir, "bridge-config.json");
    const payload = JSON.stringify({ host: BRIDGE_HOST, port, token }, null, 2) + "\n";
    if (!fs.existsSync(cfgPath) || fs.readFileSync(cfgPath, "utf8") !== payload) {
      fs.writeFileSync(cfgPath, payload, { mode: 0o600 });
    }
  } catch {
    // Non-fatal if extension folder does not exist yet
  }
}
