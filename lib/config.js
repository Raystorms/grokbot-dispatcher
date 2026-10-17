import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { t3UserdataDir } from "./paths.js";

export const ORCHESTRATION_PROTOCOL = "2";
export const ORCHESTRATION_HEADER = "x-t3-orchestration-protocol";

export const RUNTIME_MODES = new Set([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);

export function readJsonFile(filePath) {
  const raw = readFileSync(filePath, "utf8");
  return JSON.parse(raw);
}

export function readServerRuntime() {
  const file = path.join(t3UserdataDir(), "server-runtime.json");
  if (!existsSync(file)) {
    throw new Error(`Missing T3 server runtime at ${file} (is T3 Code running?)`);
  }
  const data = readJsonFile(file);
  const port = data.port ?? 3773;
  return { port, baseUrl: `http://127.0.0.1:${port}` };
}

export function readModelManifest() {
  const file = path.join(t3UserdataDir(), "model-manifest.json");
  if (!existsSync(file)) {
    throw new Error(`Missing model manifest at ${file}`);
  }
  const raw = readJsonFile(file);
  if (raw && typeof raw === "object" && raw.manifest && typeof raw.manifest === "object") {
    return raw.manifest;
  }
  return raw;
}

export function readSettings() {
  const file = path.join(t3UserdataDir(), "settings.json");
  if (!existsSync(file)) return {};
  try {
    return readJsonFile(file);
  } catch {
    return {};
  }
}
