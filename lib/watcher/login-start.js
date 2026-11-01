import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DATA_DIR_ENV } from "../paths.js";

/**
 * Starting the watcher when the user logs in (`watch --login on|off`; `watch --status` says how it stands, as
 * `loginStart`). Per user and without admin rights, in the user's own login items only:
 * - Windows: the value `grokbot-dispatcher` in the user's Run key (HKCU\Software\Microsoft\Windows\CurrentVersion\Run),
 *   which runs `watch` through a hidden PowerShell window, as the tray's helper is started (lib/tray/index.js);
 * - macOS: a LaunchAgent, `~/Library/LaunchAgents/com.grokbot-dispatcher.watch.plist`, that runs `watch` once at login.
 * `watch` starts the watcher (which starts its tray) and exits. The entry names this install's node and
 * `bin/grokbot-dispatcher.mjs` by full path, with the data folder (GROKBOT_DISPATCHER_HOME) when one is set; on macOS
 * also the PATH of the shell that turned it on (a LaunchAgent's own is only the system's, without the folders `git`,
 * `gh`, `claude` or `codex` are in). Turn it on again after moving the install or node. Other platforms: code
 * `login-start-unsupported`. Nothing here starts or stops the watcher itself.
 */

export const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
export const RUN_VALUE = "grokbot-dispatcher";
export const AGENT_LABEL = "com.grokbot-dispatcher.watch";
const BIN_PATH = fileURLToPath(new URL("../../bin/grokbot-dispatcher.mjs", import.meta.url));

function loginError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** `execFile` as a promise of `{ code, stdout, stderr }`; never rejects for a non-zero exit. */
function runFile(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 15_000, encoding: "utf8" }, (e, stdout, stderr) => {
      resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? e?.message ?? "") });
    });
  });
}

/** What the entry runs and where: `{ platform, execPath, binPath, env, home, run, valueName }` with this process's defaults. */
function setupOf(deps = {}) {
  return {
    platform: deps.platform ?? process.platform,
    execPath: deps.execPath ?? process.execPath,
    binPath: deps.binPath ?? BIN_PATH,
    env: deps.env ?? process.env,
    home: deps.home ?? homedir(),
    run: deps.run ?? runFile,
    valueName: deps.valueName ?? RUN_VALUE,
  };
}

/** A PowerShell single-quoted string. */
const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * The Run value on Windows: PowerShell, hidden, running `watch`. No double quotes, so it goes through `reg add`
 * unchanged; PowerShell joins what follows `-Command` back into one command.
 */
export function windowsCommand({ execPath, binPath, env }) {
  const dataDir = env?.[DATA_DIR_ENV];
  const setHome = dataDir ? `$env:${DATA_DIR_ENV}=${psQuote(dataDir)}; ` : "";
  return `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command ${setHome}& ${psQuote(execPath)} ${psQuote(binPath)} watch`;
}

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The LaunchAgent on macOS. */
export function launchAgentPlist({ execPath, binPath, env, home }) {
  const vars = { ...(env?.PATH ? { PATH: env.PATH } : {}), ...(env?.[DATA_DIR_ENV] ? { [DATA_DIR_ENV]: env[DATA_DIR_ENV] } : {}) };
  const entries = Object.entries(vars).map(([k, v]) => `\t\t<key>${xml(k)}</key>\n\t\t<string>${xml(v)}</string>\n`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${AGENT_LABEL}</string>
\t<key>ProgramArguments</key>
\t<array>
\t\t<string>${xml(execPath)}</string>
\t\t<string>${xml(binPath)}</string>
\t\t<string>watch</string>
\t</array>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>AbandonProcessGroup</key>
\t<true/>
\t<key>WorkingDirectory</key>
\t<string>${xml(home)}</string>
${entries ? `\t<key>EnvironmentVariables</key>\n\t<dict>\n${entries}\t</dict>\n` : ""}</dict>
</plist>
`;
}

/** Where the LaunchAgent goes. */
export const launchAgentPath = (home = homedir()) => path.join(home, "Library", "LaunchAgents", `${AGENT_LABEL}.plist`);

/** The Run value's data in `reg query` output, or null. */
export function parseRegQuery(stdout, valueName = RUN_VALUE) {
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const m = /^\s+(.+?)\s{2,}REG_(?:EXPAND_)?SZ\s{2,}(.*)$/.exec(line);
    if (m && m[1].toLowerCase() === valueName.toLowerCase()) return m[2].trim();
  }
  return null;
}

/**
 * Whether the watcher starts at login: `{ on, current?, where, platform }`. `current`: the entry runs this install
 * with this node (false: turn it on again to point it here). Unsupported platforms say `supported: false`.
 */
export async function loginStartStatus(deps = {}) {
  const s = setupOf(deps);
  if (s.platform === "win32") {
    const where = `${RUN_KEY}\\${s.valueName}`;
    const r = await s.run("reg", ["query", RUN_KEY, "/v", s.valueName]);
    const value = r.code === 0 ? parseRegQuery(r.stdout, s.valueName) : null;
    return value === null ? { on: false, where, platform: s.platform } : { on: true, current: value === windowsCommand(s), where, platform: s.platform };
  }
  if (s.platform === "darwin") {
    const where = launchAgentPath(s.home);
    if (!existsSync(where)) return { on: false, where, platform: s.platform };
    let text = "";
    try {
      text = readFileSync(where, "utf8");
    } catch {
      /* unreadable: on, not current */
    }
    return { on: true, current: text === launchAgentPlist(s), where, platform: s.platform };
  }
  return { on: false, supported: false, platform: s.platform };
}

/**
 * Turn the login start on (written, or rewritten to this install) or off (removed; nothing there is fine).
 * Throws `login-start-unsupported` on a platform without one, `login-start-failed` when the entry can't be written
 * or removed. Returns loginStartStatus's answer afterwards.
 */
export async function setLoginStart(on, deps = {}) {
  const s = setupOf(deps);
  if (s.platform === "win32") {
    const args = on
      ? ["add", RUN_KEY, "/v", s.valueName, "/t", "REG_SZ", "/d", windowsCommand(s), "/f"]
      : ["delete", RUN_KEY, "/v", s.valueName, "/f"];
    const r = await s.run("reg", args);
    if (r.code !== 0 && (on || (await loginStartStatus(deps)).on)) {
      throw loginError("login-start-failed", `Could not ${on ? "add" : "remove"} ${RUN_KEY}\\${s.valueName}: ${String(r.stderr).trim().slice(0, 300) || `reg exited ${r.code}`}`);
    }
    return loginStartStatus(deps);
  }
  if (s.platform === "darwin") {
    const file = launchAgentPath(s.home);
    try {
      if (on) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, launchAgentPlist(s));
      } else if (existsSync(file)) {
        unlinkSync(file);
      }
    } catch (e) {
      throw loginError("login-start-failed", `Could not ${on ? "write" : "remove"} ${file}: ${e?.message ?? e}`);
    }
    return loginStartStatus(deps);
  }
  throw loginError("login-start-unsupported", `Starting the watcher at login is set up on Windows and macOS only (this is ${s.platform}); start it with your system's own login items: grokbot-dispatcher watch`);
}
