/**
 * Which kind of heavy job (lib/compute/kinds.js) a command is, from its words alone. Pure: no lookups, no I/O. It knows
 * the common tools by name; a repo's own script says nothing about what it starts, so that one is `other` unless the
 * caller names the kind (`compute run --kind`, a check's `kind` in the repo's policy).
 */

/** Words before the command itself: environment assignments and programs that only run another. */
const RUNNERS = new Set(["npx", "bunx", "corepack", "env", "time", "nice", "nohup", "sudo", "caffeinate", "xvfb-run"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "cmd", "powershell", "pwsh"]);
const SHELL_COMMAND_FLAG = /^(?:-[a-z]*c|\/[ck]|-command)$/i;

/** The heaviest first: a shell line that builds and then tests is a build. */
const WEIGHT = ["benchmark", "unity-build", "unity", "render", "docker", "build", "gpu", "tests", "install", "other"];

const has = (args, re) => args.some((a) => re.test(a));
/** Options whose next word is their value, not the tool's command (`npm --prefix web test`). */
const TAKES_VALUE = /^(?:--prefix|--filter|-F|-C|--dir|--cwd|-w|--workspace|--manifest-path|--project|--directory)$/;
const firstWord = (args) => args.find((a, i) => !a.startsWith("-") && !TAKES_VALUE.test(args[i - 1] ?? "")) ?? "";

const PACKAGE_INSTALL = /^(?:install|i|ci|add|update|up|dedupe)$/;
const PACKAGE_TEST = /^(?:test|t|tst|test:.+|vitest|jest|playwright)$/;
const PACKAGE_BUILD = /^(?:build|build:.+)$/;
const packageManager = (args) => {
  const word = firstWord(args);
  const script = /^(?:run|run-script|exec|dlx|x)$/.test(word) ? firstWord(args.slice(args.indexOf(word) + 1)) : word;
  if (script === word && PACKAGE_INSTALL.test(word)) return "install";
  // Bare `yarn` installs.
  if (!word) return "install";
  return PACKAGE_TEST.test(script) ? "tests" : PACKAGE_BUILD.test(script) ? "build" : null;
};

const pythonTool = (args) => {
  const word = firstWord(args);
  if (/^(?:install|sync|add|lock)$/.test(word)) return "install";
  if (word === "run" || word === "-m") return classifyWords(args.slice(args.indexOf(word) + 1));
  return null;
};

/** Program name (lower case, without its folder and `.exe`/`.cmd`) -> what it is doing, from its arguments. */
const PROGRAMS = {
  unity: (args) => (has(args, /^-(?:build\w*player|buildtarget|standalonebuildsubtarget|activebuildprofile)$/i) && !has(args, /^-runtests$/i) ? "unity-build" : "unity"),
  blender: (args) => (has(args, /^(?:-b|--background)$/) ? "render" : "gpu"),
  docker: (args) => (/^(?:build|buildx|compose|run|bake)$/.test(firstWord(args)) ? "docker" : null),
  "docker-compose": () => "docker",
  act: () => "docker",
  cargo: (args) => ({ test: "tests", nextest: "tests", bench: "benchmark", fetch: "install" })[firstWord(args)] ?? (/^(?:b|build|check|clippy|run|install|rustc)$/.test(firstWord(args)) ? "build" : null),
  go: (args) => ({ test: "tests", build: "build", install: "build" })[firstWord(args)] ?? null,
  dotnet: (args) => ({ test: "tests", build: "build", publish: "build", restore: "install" })[firstWord(args)] ?? null,
  swift: (args) => ({ test: "tests", build: "build" })[firstWord(args)] ?? null,
  xcodebuild: (args) => (has(args, /^test/) ? "tests" : "build"),
  cmake: (args) => (has(args, /^--build$/) ? "build" : null),
  gradle: (args) => (has(args, /test/i) ? "tests" : "build"),
  gradlew: (args) => PROGRAMS.gradle(args),
  msbuild: () => "build",
  make: () => "build",
  ninja: () => "build",
  tsc: () => "build",
  npm: packageManager,
  pnpm: packageManager,
  yarn: packageManager,
  bun: packageManager,
  pip: pythonTool,
  pip3: pythonTool,
  uv: pythonTool,
  poetry: pythonTool,
  python: (args) => (args[0] === "-m" ? classifyWords(args.slice(1)) : null),
  python3: (args) => PROGRAMS.python(args),
  node: (args) => (args.includes("--test") ? "tests" : null),
  pytest: () => "tests",
  jest: () => "tests",
  vitest: () => "tests",
  playwright: (args) => (firstWord(args) === "install" ? "install" : "tests"),
  bundle: (args) => (firstWord(args) === "install" ? "install" : null),
  git: (args) => (firstWord(args) === "lfs" && has(args, /^(?:pull|fetch|checkout)$/) ? "install" : null),
};

/** `C:\Program Files\Unity\Unity.exe` and `/opt/unity/Unity` are both `unity`. */
const programName = (word) =>
  String(word ?? "")
    .replace(/^.*[\\/]/, "")
    .replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, "")
    .toLowerCase();

/** A shell line as its commands' words (quotes removed; no expansion: this only has to recognise program names). */
function commandsIn(line) {
  const commands = [[]];
  for (const m of String(line).matchAll(/"([^"]*)"|'([^']*)'|(&&|\|\||[;|&\n])|([^\s"';|&]+)/g)) {
    if (m[3] !== undefined) commands.push([]);
    else commands.at(-1).push(m[1] ?? m[2] ?? m[4]);
  }
  return commands.filter((c) => c.length);
}

/** One command's kind, or null when its words say nothing. */
function classifyWords(words) {
  let rest = words;
  while (rest.length && (/^[A-Za-z_]\w*=/.test(rest[0]) || RUNNERS.has(programName(rest[0])) || (rest !== words && rest[0].startsWith("-")))) rest = rest.slice(1);
  const name = programName(rest[0]);
  if (SHELLS.has(name)) {
    const at = rest.findIndex((w) => SHELL_COMMAND_FLAG.test(w));
    return at > 0 ? heaviest(commandsIn(rest.slice(at + 1).join(" ")).map(classifyWords)) : null;
  }
  // Any Unity started without its window, whatever its executable is called.
  if (has(rest, /^-batchmode$/i) && has(rest, /^-(?:projectpath|runtests|executemethod)$/i)) return PROGRAMS.unity(rest.slice(1));
  return Object.hasOwn(PROGRAMS, name) ? PROGRAMS[name](rest.slice(1)) : null;
}

const heaviest = (kinds) => WEIGHT.find((k) => kinds.includes(k)) ?? null;

/** The kind of `argv` (program and arguments): one of KINDS, `other` when its words don't say. */
export const classifyCommand = (argv) => classifyWords((argv ?? []).map(String)) ?? "other";
