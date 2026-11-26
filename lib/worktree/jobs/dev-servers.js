/**
 * Dev servers by their command line: a server a turn starts for a smoke check (or leaves up for the user to try) runs
 * until someone stops it, so a completed wake that waited for it would wait out the hold's cap. Pure. Only the command
 * line counts here; whether the job also sits idle is the hold's call (lib/watcher/core/holds-jobs-release.js), so a
 * `npm run dev` that is really a long build still holds.
 */

/** Run what follows them: `node <script>`, `npx <tool>`, `python -m <module>`. */
const RUNNERS = new Set(["node", "npx", "npx-cli", "pnpx", "bunx", "deno", "tsx", "ts-node", "python", "python3", "py"]);
/**
 * Package managers: a script by a dev-server name (`npm run dev`, `pnpm dev`, `yarn serve`). Only those names: `dev:test`
 * may be a test watcher, and a `dev:web` that starts `vite` is known by the `vite` it starts.
 */
const PACKAGE_MANAGERS = new Set(["npm", "npm-cli", "pnpm", "yarn", "bun"]);
const DEV_SCRIPT_RE = /^(?:dev|serve|preview|develop|start:dev)$/;
/** A package manager's words before the script: `run`, and what runs a tool instead (`pnpm exec vite`, `npm exec`). */
const PM_RUN_WORDS = new Set(["run", "run-script", "exec", "dlx", "x"]);
/** Its flags that take the next word as their value (`pnpm --filter web dev`, `npm -w web run dev`). */
const PM_VALUE_FLAGS = new Set(["--filter", "-f", "--workspace", "-w", "--dir", "-c", "--prefix", "--cwd"]);

/**
 * A tool that serves: `{}` with any arguments, `{ not }` unless one of those words follows it (`vite build`), `{ sub }`
 * only when its first words are one of those (`wrangler dev`, `wrangler pages dev`, `next start`).
 */
const TOOLS = new Map([
  ["vite", { not: ["build", "optimize"] }],
  ["parcel", { not: ["build"] }],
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
/** Extensions a tool's own launcher has (`vite.js`, `wrangler.cmd`, `pnpm.cjs`). */
const BIN_EXT_RE = /\.(?:[cm]?js|cmd|bat|exe|ps1)$/;

/** Words of a command line, quotes taken off: `"C:\Program Files\nodejs\node.exe" "…\npm-cli.js" run dev`. */
const words = (cmd) => (String(cmd ?? "").match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, "").toLowerCase());
const isFlag = (w) => w.startsWith("-");

/**
 * What a word may name: `file`, its file name (no launcher extension, no `@version`), which a runner or package manager
 * is known by wherever it is installed; and `tools`, the server tools it may be: that file name when the word is bare
 * (`vite`, `manage.py`) or inside `node_modules`, and the package it is in there (`…\node_modules\wrangler\wrangler-dist\cli.js`).
 * A repo's own `scripts/serve.mjs` is no `serve`.
 */
function namesOf(word) {
  const segs = word.replace(/\\/g, "/").split("/").filter(Boolean);
  if (!segs.length) return { file: "", tools: [] };
  const file = segs.at(-1).replace(BIN_EXT_RE, "").replace(/(.)@[^@]*$/, "$1");
  const nm = segs.lastIndexOf("node_modules");
  if (segs.length === 1) return { file, tools: [file] };
  if (nm < 0) return { file, tools: [] };
  const pkg = nm + 1 < segs.length - 1 ? (segs[nm + 1].startsWith("@") ? segs[nm + 2] : segs[nm + 1]) : undefined;
  return { file, tools: pkg ? [file, pkg] : [file] };
}

/** The first word from `i` on that is not a flag (or, after a package manager, a flag's value or `run`); -1 if none. */
function nextWord(ws, i, pm = false) {
  for (let j = i; j < ws.length; j++) {
    // A flag's value (`--filter web`) or a workspace's name (`yarn workspace web dev`) is no script.
    if (pm && (PM_VALUE_FLAGS.has(ws[j]) || ws[j] === "workspace")) j++;
    else if (!isFlag(ws[j]) && !(pm && PM_RUN_WORDS.has(ws[j]))) return j;
  }
  return -1;
}

/** A tool's rule says it serves with the words after it: its positional ones, not a flag or its value (`--outDir build`, `-c x.toml`). */
function toolServes(rule, ws, i) {
  const after = ws.slice(i + 1);
  const args = after.filter((w, j) => !isFlag(w) && !(j > 0 && isFlag(after[j - 1]) && !after[j - 1].includes("=")));
  if (rule.not) return !args.some((w) => rule.not.includes(w));
  const said = `${args.join(" ")} `;
  return !rule.sub || rule.sub.some((s) => said.startsWith(`${s} `));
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
  for (let i = nextWord(ws, 0), hops = 0; i >= 0 && hops < 8; hops++) {
    const names = namesOf(ws[i]);
    if (RUNNERS.has(names.file)) {
      i = nextWord(ws, i + 1);
      continue;
    }
    if (PACKAGE_MANAGERS.has(names.file)) {
      // A script (`npm run dev`), or a tool it runs (`pnpm vite`, `pnpm exec vite`): looked at as the command.
      i = nextWord(ws, i + 1, true);
      if (i >= 0 && DEV_SCRIPT_RE.test(ws[i])) return true;
      continue;
    }
    const rule = names.tools.map((n) => TOOLS.get(n)).find(Boolean);
    return Boolean(rule) && toolServes(rule, ws, i);
  }
  return false;
}
