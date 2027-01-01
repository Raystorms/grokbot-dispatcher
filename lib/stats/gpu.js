import path from "node:path";
import { probe } from "./probe.js";

const ARGS = ["--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"];

/** nvidia-smi prints `[N/A]` or `[Not Supported]` for what a card doesn't report. */
const number = (text) => (/^-?\d+(\.\d+)?$/.test(text) ? Number(text) : null);

/** One GPU per CSV line of the query above; lines of another shape (a driver error) are skipped. */
export function parseNvidiaSmi(text) {
  const gpus = [];
  for (const line of text.split(/\r?\n/)) {
    const fields = line.split(",").map((f) => f.trim());
    if (fields.length < 5) continue;
    const [utilizationPercent, memoryUsedMB, memoryTotalMB, temperatureC] = fields.slice(-4).map(number);
    gpus.push({ name: fields.slice(0, -4).join(", "), utilizationPercent, memoryUsedMB, memoryTotalMB, temperatureC });
  }
  return gpus;
}

/** Where nvidia-smi is looked for. On Windows by full path only, so one planted in the current folder is never run. */
function candidates(platform, env) {
  if (platform !== "win32") return ["nvidia-smi"];
  return [
    path.win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "nvidia-smi.exe"),
    path.win32.join(env.ProgramFiles ?? "C:\\Program Files", "NVIDIA Corporation", "NVSMI", "nvidia-smi.exe"),
  ];
}

/** The NVIDIA GPUs, or null when there is no nvidia-smi or it can't ask the driver. */
export async function readGpu(deps = {}) {
  for (const file of candidates(deps.platform ?? process.platform, deps.env ?? process.env)) {
    const result = await (deps.probe ?? probe)(file, ARGS);
    // The next place only when it isn't at this one: a hung or broken nvidia-smi is not asked twice.
    if (result.missing) continue;
    const gpus = result.ok ? parseNvidiaSmi(result.stdout) : [];
    return gpus.length ? gpus : null;
  }
  return null;
}
