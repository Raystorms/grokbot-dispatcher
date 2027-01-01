import { codexConfigNotes, trustOnRecord } from "./codex-trust.js";
import { CLIS, findHomes, hooksFile, t3Settings } from "./homes.js";
import { scriptIn } from "./hooks.js";
import { readSettingsFile } from "./settings-file.js";

/** Whether the hooks run in one home: they are in its settings, nothing switches them off, and Codex has the user's trust on record. */
function runsIn({ cli, home }) {
  try {
    const file = hooksFile({ cli, home });
    const { settings } = readSettingsFile(file);
    if (!scriptIn(settings) || settings.disableAllHooks === true) return false;
    return cli !== "codex" || (trustOnRecord(home, file) && !codexConfigNotes(home).some((note) => note.startsWith("hooks are switched off")));
  } catch {
    return false;
  }
}

/**
 * Whether a task for the T3 account `providerInstanceId`, or for any of `driverKind`, runs with the harness's hooks. Every
 * home it could run in must have them.
 */
export function hooksReady({ providerInstanceId, driverKind }, deps = {}) {
  // T3 asks, so it is there, also when it has no settings of the user's yet.
  const homes = findHomes({ settings: t3Settings() ?? {}, ...deps }).homes.filter((h) => (providerInstanceId ? h.accounts.includes(providerInstanceId) : CLIS[h.cli].driver === driverKind));
  return homes.length > 0 && homes.every(runsIn);
}
