import { codexConfigNotes, codexTrust, trustOnRecord } from "./codex-trust.js";
import { CLIS, findHomes, hooksFile, t3Settings } from "./homes.js";
import { hooksFor, runIn } from "./hooks.js";
import { installState } from "./merge.js";
import { readSettingsFile } from "./settings-file.js";

/** Whether the hooks run in one home: they are in its settings, nothing switches them off, and Codex has the user's trust on record. */
async function runsIn({ cli, home }, { platform = process.platform, checkTrust = codexTrust }) {
  try {
    const file = hooksFile({ cli, home });
    const { settings } = readSettingsFile(file);
    const where = runIn(settings);
    if (!where || settings.disableAllHooks === true) return false;
    if (cli !== "codex") return true;
    if (!trustOnRecord(home, file) || codexConfigNotes(home).some((note) => note.startsWith("hooks are switched off"))) return false;
    if (platform !== "win32") return true;
    // Both the broken PowerShell line and its replacement can have the same trust key.
    // Ask Codex about the current hash, leaving time for cleanup inside the hook's four seconds.
    if (installState(settings, hooksFor(cli, { ...where, platform })) !== "installed") return false;
    return (await checkTrust(home, { timeoutMs: 2000 })) === "trusted";
  } catch {
    return false;
  }
}

/**
 * Whether a task for the T3 account `providerInstanceId`, or for any of `driverKind`, runs with the harness's hooks. Every
 * home it could run in must have them.
 */
export async function hooksReady({ providerInstanceId, driverKind }, deps = {}) {
  // T3 asks, so it is there, also when it has no settings of the user's yet.
  const homes = findHomes({ settings: t3Settings() ?? {}, ...deps }).homes.filter((h) => (providerInstanceId ? h.accounts.includes(providerInstanceId) : CLIS[h.cli].driver === driverKind));
  return homes.length > 0 && (await Promise.all(homes.map((target) => runsIn(target, deps)))).every(Boolean);
}
