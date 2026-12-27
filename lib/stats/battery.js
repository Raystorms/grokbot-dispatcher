import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { probe } from "./probe.js";

const LINUX_SUPPLIES = "/sys/class/power_supply";
const LINUX_STATES = { Charging: "charging", Discharging: "discharging", Full: "full", "Not charging": "not charging" };

/**
 * One answer for a machine's batteries `[{ percent, state, powerSource }]`: their mean charge, on battery when any of
 * them drains. Null without a battery. `charging` is null when the state isn't known.
 */
export function combineBatteries(batteries) {
  const known = batteries.filter((b) => Number.isFinite(b.percent));
  if (!known.length) return null;
  const states = known.map((b) => b.state);
  const state = ["discharging", "charging"].find((s) => states.includes(s)) ?? states[0] ?? null;
  const sources = known.map((b) => b.powerSource);
  return {
    percent: Math.round(known.reduce((sum, b) => sum + b.percent, 0) / known.length),
    powerSource: ["battery", "ac"].find((s) => sources.includes(s)) ?? null,
    state,
    charging: state === null ? null : state === "charging",
  };
}

/** `pmset -g batt`: the internal battery's charge and state, or null (a desktop, even one on a UPS). */
export function parsePmset(text) {
  const line = /InternalBattery[^\n]*?\t(\d+)%;([^\n]*)/.exec(text);
  if (!line) return null;
  const rest = line[2];
  // Longest first: "discharging" and "not charging" both contain "charging".
  const state = /discharging/.test(rest) ? "discharging" : /not charging/.test(rest) ? "not charging" : /charging|finishing charge/.test(rest) ? "charging" : /charged/.test(rest) ? "full" : null;
  const drawing = /drawing from '([^']+)'/.exec(text)?.[1];
  const powerSource = drawing === "AC Power" ? "ac" : drawing === "Battery Power" ? "battery" : null;
  return combineBatteries([{ percent: Number(line[1]), state, powerSource }]);
}

async function linuxSupply(dir, read) {
  const value = async (name) => {
    try {
      return String(await read(path.posix.join(dir, name), "utf8")).trim();
    } catch {
      return null;
    }
  };
  // `scope: Device` is a mouse's or headset's battery, not the machine's.
  if ((await value("type")) !== "Battery" || (await value("scope")) === "Device") return null;
  const capacity = await value("capacity");
  const state = LINUX_STATES[await value("status")] ?? null;
  const powerSource = state === null ? null : state === "discharging" ? "battery" : "ac";
  return { percent: capacity === null ? NaN : Number(capacity), state, powerSource };
}

async function readLinuxBattery(deps) {
  const names = await (deps.readdir ?? readdir)(LINUX_SUPPLIES);
  const supplies = await Promise.all(names.map((name) => linuxSupply(path.posix.join(LINUX_SUPPLIES, name), deps.readFile ?? readFile)));
  return combineBatteries(supplies.filter(Boolean));
}

/** `{ percent, powerSource, state, charging }` on macOS and Linux, null without a battery (Windows: lib/stats/windows.js). */
export async function readBattery(deps = {}) {
  const platform = deps.platform ?? process.platform;
  if (platform === "linux") return readLinuxBattery(deps);
  if (platform !== "darwin") return null;
  const pmset = await (deps.probe ?? probe)("/usr/bin/pmset", ["-g", "batt"]);
  return pmset.ok ? parsePmset(pmset.stdout) : null;
}
