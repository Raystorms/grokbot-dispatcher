// A stand-in for the tray helpers (tray-win.ps1, tray-mac.jxa) in tests: `node tray-fake-helper.mjs <mode>
// <dataDir> <watcherPid> <version>` prints action lines the way a helper does.
import { SESSION_TOKEN } from "./fixtures.js";

const [mode, ...rest] = process.argv.slice(2);
const out = (line) => process.stdout.write(`${line}\n`);
if (mode === "crash") {
  process.stderr.write("boom\n");
  process.exit(3);
}
out("ready");
if (mode === "args") out(`error:args ${JSON.stringify(rest)}`);
if (mode === "stop") out("action:stop");
if (mode === "open") out("action:open-setup");
if (mode === "update") out("action:update");
if (mode === "error") out(`error:could not load icon, Bearer ${SESSION_TOKEN}`);
// Stay up like a tray until killed.
setInterval(() => {}, 1000);
