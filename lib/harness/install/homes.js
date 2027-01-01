import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { expandHome, t3UserdataDir } from "../../paths.js";
import { normalizePathNative, pathsEqual } from "../../fs-paths.js";
import { readJsonSafe } from "../../json-store.js";
import { codedError } from "../../coded-error.js";

/**
 * The config folders of Claude Code and Codex on this device, where their hooks go: one for each account T3 Code runs
 * (its `providerInstances`; several can share a folder), else the CLI's own. An account switched off in T3 is left out
 * and named, as nothing runs on it.
 */

export const CLIS = {
  claude: { driver: "claudeAgent", folder: ".claude", env: "CLAUDE_CONFIG_DIR", file: "settings.json" },
  codex: { driver: "codex", folder: ".codex", env: "CODEX_HOME", file: "hooks.json" },
};

const isFolder = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** The file in `home` the CLI reads its hooks from. */
export const hooksFile = ({ cli, home }) => path.join(home, CLIS[cli].file);

/**
 * `{ homes: [{ cli, home, accounts }], skipped: [{ cli, home, accounts, reason }] }`. `accounts`: T3's instance ids.
 * @param {{ env?: object, userHome?: string, settings?: object | null }} [deps] `settings`: T3's settings.json (tests)
 */
export function findHomes({ env = process.env, userHome = homedir(), settings = readJsonSafe(path.join(t3UserdataDir(), "settings.json")) } = {}) {
  const found = [];
  const add = (cli, dir, account, off = false) => {
    const home = normalizePathNative(path.resolve(userHome, expandHome(dir)));
    let entry = found.find((f) => f.cli === cli && pathsEqual(f.home, home));
    if (!entry) found.push((entry = { cli, home, accounts: [], on: false }));
    if (account) entry.accounts.push(account);
    entry.on ||= !off;
  };
  for (const [cli, { driver, folder, env: name }] of Object.entries(CLIS)) {
    const own = path.join(userHome, folder);
    for (const [id, instance] of Object.entries(settings?.providerInstances ?? {})) {
      if (instance?.driver === driver) add(cli, instance.config?.homePath?.trim() || own, id, instance.enabled === false);
    }
    if (env[name]?.trim()) add(cli, env[name].trim());
    // With no account of T3's: the folder the CLI makes for itself, when it is there.
    if (!found.some((f) => f.cli === cli) && isFolder(own)) add(cli, own);
  }
  const why = (f) => (!f.on ? "switched off in T3 Code" : !isFolder(f.home) ? "no such folder" : null);
  const plain = ({ cli, home, accounts }) => ({ cli, home, accounts });
  return {
    homes: found.filter((f) => !why(f)).map(plain),
    skipped: found.filter(why).map((f) => ({ ...plain(f), reason: why(f) })),
  };
}

/** The one home `--home` names: one that was found, else a folder whose name says whose it is. */
export function homeAt(dir, { homes, skipped }) {
  const home = normalizePathNative(path.resolve(expandHome(dir)));
  const known = [...homes, ...skipped].find((h) => pathsEqual(h.home, home));
  const cli = known?.cli ?? Object.keys(CLIS).find((name) => path.basename(home).toLowerCase().includes(name));
  if (!cli || !isFolder(home)) throw codedError(`--home ${home} is not a config folder of Claude Code or Codex`, "harness-home-unknown", { hint: "Name a folder like ~/.claude or ~/.codex; `harness status` lists the ones found." });
  return { cli, home, accounts: known?.accounts ?? [] };
}
