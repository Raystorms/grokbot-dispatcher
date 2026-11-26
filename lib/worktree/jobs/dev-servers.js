/**
 * Dev servers by their command line: a server a turn starts for a smoke check (or leaves up for the user to try) runs
 * until someone stops it, so a completed wake that waited for it would wait out the hold's cap. Pure. Only the command
 * line counts here; whether the job also sits idle is the hold's call (lib/watcher/core/holds-jobs-release.js), so a
 * `npm run dev` that is really a long build still holds.
 */

/** Run what follows them: `node <script>`, `npx <tool>`, `python -m <module>`, `ruby <bin>`, `cross-env A=b <tool>`. */
const RUNNERS = new Set(["node", "npx", "npx-cli", "pnpx", "bunx", "deno", "tsx", "ts-node", "python", "python3", "py", "ruby", "cross-env"]);
/** A runner's flags that take the next word (`node -r dotenv/config`, `npx -p wrangler`, `python -X dev`; lower-cased). */
const RUNNER_VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-p", "--package", "-x", "-w"]);
/**
 * Package managers: a script by a dev-server name (`npm run dev`, `pnpm dev`, `yarn serve`). Only those names: `dev:test`
 * may be a test watcher, and a `dev:web` that starts `vite` is known by the `vite` it starts.
 */
const PACKAGE_MANAGERS = new Set(["npm", "npm-cli", "pnpm", "yarn", "bun"]);
const DEV_SCRIPT_RE = /^(?:dev|serve|preview|develop|start:dev)$/;
/** A package manager's flags that may take the next word (`pnpm --filter web dev`, `npm -w web run dev`; pnpm's `-w` takes none). */
const PM_VALUE_FLAGS = new Set(["--filter", "-f", "--workspace", "-w", "--dir", "-c", "--prefix", "--cwd"]);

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
/** A flag that may take the next word as its value: one without `=`, of `flags` (any such flag when `flags` is null). */
const takesValue = (w, flags) => isFlag(w) && !w.includes("=") && (flags === null || flags.has(w));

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

/** Indexes of the positional words from `from` on: not flags, and not the value of a flag that takes one (takesValue). */
function positional(ws, from, flags) {
  const out = [];
  for (let j = from; j < ws.length; j++) {
    if (takesValue(ws[j], flags)) j++;
    else if (!isFlag(ws[j])) out.push(j);
  }
  return out;
}

/** The command a runner at word `i` runs: its first positional word past the runner's flags and `A=b` settings, or -1. */
function runnerTarget(ws, i) {
  return positional(ws, i + 1, RUNNER_VALUE_FLAGS).find((j) => !/^[a-z_][a-z0-9_]*=/.test(ws[j])) ?? -1;
}

/**
 * What the package manager at word `i` runs: true for a script by a dev-server name, read with or without a flag taking
 * a value (`pnpm --filter web dev`, `pnpm -w dev`); else the word of the tool it runs (`pnpm vite`, `pnpm exec vite`), or
 * -1 for a script by another name (`npm run vite` runs a package.json script, whatever it holds).
 */
function pmTarget(ws, i) {
  const readings = [PM_VALUE_FLAGS, new Set()].map((flags) => {
    const at = positional(ws, i + 1, flags);
    return at[0] !== undefined && ws[at[0]] === "workspace" ? at.slice(2) : at;
  });
  const script = (at) => (["run", "run-script"].includes(ws[at[0]]) ? at[1] : at[0]);
  if (readings.some((at) => DEV_SCRIPT_RE.test(ws[script(at)] ?? ""))) return true;
  const [first, second] = readings[0];
  if (first === undefined || ["run", "run-script"].includes(ws[first])) return -1;
  return ["exec", "dlx", "x"].includes(ws[first]) ? (second ?? -1) : first;
}

/** A tool's rule says it serves with the words after it: its sub-command read with or without a flag taking a value (`wrangler -c x.toml dev`, `flask --debug run`). */
function toolServes(rule, ws, i) {
  const argsOf = (flags) => positional(ws, i + 1, flags).map((j) => ws[j]);
  if (rule.not) return !argsOf(null).some((w) => rule.not.includes(w));
  if (!rule.sub) return true;
  return [argsOf(null), argsOf(new Set())].some((args) => rule.sub.some((s) => `${args.join(" ")} `.startsWith(`${s} `)));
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
  for (let i = positional(ws, 0, new Set())[0] ?? -1, hops = 0; i >= 0 && hops < 8; hops++) {
    const names = namesOf(ws[i]);
    if (RUNNERS.has(names.file)) {
      i = runnerTarget(ws, i);
      continue;
    }
    if (PACKAGE_MANAGERS.has(names.file)) {
      const target = pmTarget(ws, i);
      if (target === true) return true;
      i = target;
      continue;
    }
    const rule = names.tools.map((n) => TOOLS.get(n)).find(Boolean);
    return Boolean(rule) && toolServes(rule, ws, i);
  }
  return false;
}
