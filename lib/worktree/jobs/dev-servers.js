/**
 * Dev servers by their command line: a server a turn starts for a smoke check (or leaves up for the user to try) runs
 * until someone stops it, so a completed wake that waited for it would wait out the hold's cap. Pure. Only the command
 * line counts here; whether the job also sits idle is the hold's call (lib/watcher/core/holds-jobs-release.js), so a
 * `npm run dev` that is really a long build still holds.
 */

/** Run what follows them: `node <script>`, `npx <tool>`, `python -m <module>`, `ruby <bin>`, `cross-env A=b <tool>`. */
const RUNNERS = new Set(["node", "npx", "npx-cli", "pnpx", "bunx", "deno", "tsx", "ts-node", "python", "python3", "py", "ruby", "cross-env"]);
/** Runners that only start another command, as a package manager does (isLauncherCmd); `node <script>` runs the script. */
const LAUNCH_RUNNERS = new Set(["npx", "npx-cli", "pnpx", "bunx", "cross-env"]);
/** A runner's flags that take the next word (`node -r dotenv/config`, `npx -p wrangler`, `python -X dev`; lower-cased). */
const RUNNER_VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-p", "--package", "-x", "-w"]);
/**
 * Package managers: a script by a dev-server name (`npm run dev`, `pnpm dev`, `yarn serve`). Only those names: `dev:test`
 * may be a test watcher, and a `dev:web` that starts `vite` is known by the `vite` it starts.
 */
const PACKAGE_MANAGERS = new Set(["npm", "npm-cli", "pnpm", "yarn", "bun"]);
const DEV_SCRIPT_RE = /^(?:dev|serve|preview|develop|start:dev)$/;
/** Each package manager's flags that take the next word (`npm -w web run dev`, `pnpm --filter web dev`); pnpm's `-w` takes none. */
const PM_VALUE_FLAGS = {
  npm: new Set(["--workspace", "-w", "--prefix"]),
  pnpm: new Set(["--filter", "-f", "--dir", "-c"]),
  yarn: new Set(["--cwd"]),
  bun: new Set(["--cwd", "--filter"]),
};
/**
 * A tool's flags known to take no value (`flask --debug run`, `wrangler --local dev`, `vite --force build`, any `--no-…`):
 * any other flag without `=` is read as taking the next word (`wrangler --env dev deploy`, `vite --outDir build`).
 */
const TOOL_BOOLEAN_FLAGS = new Set(["--debug", "--local", "--remote", "--turbo", "--turbopack", "--open", "--force", "--verbose", "--watch", "--reload", "--https", "--strictport", "-d"]);

/**
 * A tool that serves: `{}` with any arguments, `{ not }` unless one of those words follows it (`vite build`), `{ sub }`
 * only when its first words are one of those (`wrangler dev`, `wrangler pages dev`, `next start`). docs/reference.md
 * lists them all.
 */
const TOOLS = new Map([
  ["vite", { not: ["build", "optimize"] }],
  ["parcel", { not: ["build", "watch"] }],
  ["webpack-dev-server", {}],
  ["http-server", {}],
  ["serve", {}],
  ["live-server", {}],
  ["start-storybook", {}],
  ["http.server", {}],
  ["wrangler", { sub: ["dev", "pages dev"] }],
  ["next", { sub: ["dev", "start"] }],
  ["nuxt", { sub: ["dev", "preview"] }],
  ["nuxi", { sub: ["dev", "preview"] }],
  ["astro", { sub: ["dev", "preview"] }],
  ["vitepress", { sub: ["dev", "preview"] }],
  ["storybook", { sub: ["dev"] }],
  ["webpack", { sub: ["serve"] }],
  ["rsbuild", { sub: ["dev", "preview"] }],
  ["rspack", { sub: ["serve", "dev"] }],
  ["react-scripts", { sub: ["start"] }],
  ["ng", { sub: ["serve"] }],
  ["gatsby", { sub: ["develop", "serve"] }],
  ["remix", { sub: ["dev"] }],
  ["docusaurus", { sub: ["start", "serve"] }],
  ["vercel", { sub: ["dev"] }],
  ["netlify", { sub: ["dev"] }],
  ["hugo", { sub: ["server", "serve"] }],
  ["jekyll", { sub: ["serve"] }],
  ["mkdocs", { sub: ["serve"] }],
  ["flask", { sub: ["run"] }],
  ["manage.py", { sub: ["runserver"] }],
]);
/** Extensions a tool's own launcher has (`vite.js`, `wrangler.cmd`, `pnpm.cjs`, `hugo.exe`). */
const BIN_EXT_RE = /\.(?:[cm]?js|cmd|bat|exe|ps1)$/;
/** A script file: outside `node_modules`, someone's own (`node serve.mjs` is no `serve`). */
const SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?|py|rb)$/;

/** Words of a command line, quotes taken off: `"C:\Program Files\nodejs\node.exe" "…\npm-cli.js" run dev`. */
const words = (cmd) => (String(cmd ?? "").match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, "").toLowerCase());
const isFlag = (w) => w.startsWith("-");
const takesNone = () => false;
const toolFlagTakes = (w) => !TOOL_BOOLEAN_FLAGS.has(w) && !w.startsWith("--no-");

/**
 * What a word may name. `file`: its file name (no launcher extension, no `@version`), which a runner or package manager
 * is known by wherever it is installed. `tools`: the server tools it may be: the word's last part as it is (`manage.py`,
 * `http.server`); outside `node_modules` its file name unless it is a script (`vite`, `C:\…\hugo.exe`, not `serve.mjs`);
 * inside, the package it is in, and its file name when it is that package's launcher (`…\vite\bin\vite.js`,
 * `…\wrangler\wrangler-dist\cli.js` is `wrangler`; `…\@docusaurus\core\lib\commands\serve.js` is no `serve`).
 */
function namesOf(word) {
  const segs = word.replace(/\\/g, "/").split("/").filter(Boolean);
  if (!segs.length) return { file: "", tools: [] };
  const last = segs.at(-1);
  const file = last.replace(BIN_EXT_RE, "").replace(/(.)@[^@]*$/, "$1");
  const nm = segs.lastIndexOf("node_modules");
  if (nm < 0) return { file, tools: SCRIPT_EXT_RE.test(last) ? [last] : [last, file] };
  const pkg = nm + 1 < segs.length - 1 ? (segs[nm + 1].startsWith("@") ? segs[nm + 2] : segs[nm + 1]) : undefined;
  const launcher = file === pkg || segs.at(-2) === "bin" || segs.at(-2) === ".bin";
  return { file, tools: [last, ...(pkg ? [pkg] : []), ...(launcher ? [file] : [])] };
}

/** Indexes of the positional words from `from` on: not flags, and not the value of a flag `takes` one (one without `=`). */
function positional(ws, from, takes) {
  const out = [];
  for (let j = from; j < ws.length; j++) {
    if (isFlag(ws[j]) && !ws[j].includes("=") && takes(ws[j])) j++;
    else if (!isFlag(ws[j])) out.push(j);
  }
  return out;
}

/** The command a runner at word `i` runs: its first positional word past the runner's flags and `A=b` settings, or -1. */
function runnerTarget(ws, i) {
  return positional(ws, i + 1, (f) => RUNNER_VALUE_FLAGS.has(f)).find((j) => !/^[a-z_][a-z0-9_]*=/.test(ws[j])) ?? -1;
}

/**
 * What the package manager `pm` at word `i` runs: true for a script by a dev-server name (`npm run dev`, `pnpm --filter
 * web dev`, `pnpm -w dev`); else the word of the tool it runs (`pnpm vite`, `pnpm exec vite`), or -1 for a script by
 * another name (`npm run vite` runs a package.json script, whatever it holds).
 */
function pmTarget(ws, i, pm) {
  const values = PM_VALUE_FLAGS[pm === "npm-cli" ? "npm" : pm];
  let at = positional(ws, i + 1, (f) => values.has(f));
  if (ws[at[0]] === "workspace") at = at.slice(2);
  const [first, second] = at;
  if (first === undefined) return -1;
  if (["run", "run-script"].includes(ws[first])) return DEV_SCRIPT_RE.test(ws[second] ?? "") || -1;
  if (DEV_SCRIPT_RE.test(ws[first])) return true;
  return ["exec", "dlx", "x"].includes(ws[first]) ? (second ?? -1) : first;
}

/** A tool's rule says it serves with its positional words (toolFlagTakes): `wrangler -c x.toml dev`, `flask --debug run`. */
function toolServes(rule, ws, i) {
  const args = positional(ws, i + 1, toolFlagTakes).map((j) => ws[j]);
  if (rule.not) return !args.some((w) => rule.not.includes(w));
  return !rule.sub || rule.sub.some((s) => `${args.join(" ")} `.startsWith(`${s} `));
}

/** The command's first word and what it names. */
function commandOf(ws) {
  const i = positional(ws, 0, takesNone)[0] ?? -1;
  return i < 0 ? null : { i, names: namesOf(ws[i]) };
}

/**
 * The command line runs a dev server: its command (looked through a runner: `node <script>`, `npx <tool>`, `python -m`,
 * `pnpm exec`) is a server tool with the arguments that make it serve (`vite`, `next dev`, `wrangler dev`,
 * `webpack-dev-server`, `http-server`, `serve`, as its launcher runs it: `node …\node_modules\vite\bin\vite.js`,
 * `node …\wrangler-dist\cli.js dev`), or a package manager runs a script by a dev-server name (`npm run dev`). Only the
 * command counts, not a word further on (`workerd serve` is no `serve`), and `vite build` or `npm run build` is no server.
 */
export function isDevServerCmd(cmd) {
  const ws = words(cmd);
  for (let i = commandOf(ws)?.i ?? -1, hops = 0; i >= 0 && hops < 8; hops++) {
    const names = namesOf(ws[i]);
    if (RUNNERS.has(names.file)) {
      i = runnerTarget(ws, i);
      continue;
    }
    if (PACKAGE_MANAGERS.has(names.file)) {
      const target = pmTarget(ws, i, names.file);
      if (target === true) return true;
      i = target;
      continue;
    }
    const rule = names.tools.map((n) => TOOLS.get(n)).find(Boolean);
    return Boolean(rule) && toolServes(rule, ws, i);
  }
  return false;
}

/**
 * The command line only starts another command: a package manager (`npm run dev:web`, `npm start`, `npm-cli.js …`) or a
 * launching runner (`npx`, `cross-env`), as Node runs them too. A job counts such a process like its shell: what it
 * starts decides (lib/worktree/jobs/index.js isDevServerJob).
 */
export function isLauncherCmd(cmd) {
  const ws = words(cmd);
  let c = commandOf(ws);
  // `node …\npm-cli.js`: Node running a package manager or npx.
  if (c?.names.file === "node") {
    const j = runnerTarget(ws, c.i);
    c = j < 0 ? null : { i: j, names: namesOf(ws[j]) };
  }
  return Boolean(c) && (PACKAGE_MANAGERS.has(c.names.file) || LAUNCH_RUNNERS.has(c.names.file));
}
