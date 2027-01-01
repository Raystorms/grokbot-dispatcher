import path from "node:path";
import { fail } from "../output.js";
import { codedError } from "../../coded-error.js";
import { checkoutAt } from "../../harness/checkout.js";
import { rulesFor, stoppedBy } from "../../harness/decide.js";
import { guardView, placesOf } from "../../harness/guard-context.js";
import { GUARDS } from "../../harness/guards/index.js";
import { readEvent } from "../../harness/input.js";
import { changeHooks, hooksStatus } from "../../harness/install/index.js";
import { logHarness, readHarnessLog } from "../../harness/log.js";
import { fitting, heldText, notesText, stoppedText } from "../../harness/messages.js";
import { fleetFiles, readRulesFile, repoFile, REPO_RULES } from "../../harness/rules-file.js";
import { expandHome, fleetRulesPath } from "../../paths.js";
import { giveGrant } from "../../state/harness-grants.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `harness status [--repo-path <path>]
harness install | update | uninstall [--home <path>] [--trust] [--dry-run]
harness check [--repo-path <path> | --file <path>]
harness try [--repo-path <path>] --start | --prompt <text> | --command <line> | --edit <file>
harness allow <guard> --session <id> --reason "<who asked, or why>" [--minutes <n>]
     Hooks for Claude Code and Codex that give a thread a rule when it applies and stop the
     dangerous actions. install adds them to every account's settings on this device (--home:
     one), next to the user's own; update does where they are already. --trust also records
     the trust Codex asks for. status: what is installed, the guards, what they stopped last.
     check reads a rules file (default: the repository's .grokbot-dispatcher/rules.json).
     try says what a thread would be told, changing nothing. allow lets one call past a
     guard (10 minutes, or --minutes for more calls).`;

const here = (values) => path.resolve(expandHome(values["repo-path"] ?? process.cwd()));

/** A rules file as `status` and `check` show it: what is in it, and how long its texts are. */
function describe(file) {
  const chars = (entries, field) => entries.reduce((n, e) => n + e[field].length, 0);
  return {
    file: file.file,
    rules: file.rules.length,
    guards: file.guards.length,
    ...(file.merge ? { merge: file.merge } : {}),
    ...(file.off.length ? { off: file.off } : {}),
    chars: { start: chars(file.rules.filter((r) => r.start), "text"), all: chars(file.rules, "text") },
    ...(file.problems.length ? { problems: file.problems } : {}),
  };
}

async function status({ values }, deps) {
  const fleet = fleetFiles();
  const off = new Set(fleet.flatMap((f) => f.off));
  const checkout = checkoutAt(here(values));
  const repo = checkout && repoFile(checkout);
  return {
    ok: true,
    ...(await hooksStatus({ home: values.home }, deps)),
    guards: GUARDS.map(({ id, about, allow }) => ({ id, about, allow, ...(off.has(id) ? { off: true } : {}) })),
    fleetRules: fleet.map(describe),
    ...(repo ? { repoRules: describe(repo) } : {}),
    recent: readHarnessLog(10),
  };
}

function check({ values }) {
  const checkout = values.file ? null : checkoutAt(here(values));
  const named = values.file ? path.resolve(expandHome(values.file)) : checkout && path.join(checkout.root, REPO_RULES);
  if (!named) fail("harness check needs --file <path>, or --repo-path in a git repository");
  const file = readRulesFile(named, { fleet: named === path.resolve(fleetRulesPath()) });
  if (!file) fail(`There is no ${named}`);
  return { ok: !file.problems.length, ...describe(file) };
}

/** The hook event the flags describe, as the CLI would send it. */
function triedInput({ values, flags }, cwd) {
  const base = { session_id: "try", cwd };
  const tool = (tool_name, tool_input) => ({ ...base, hook_event_name: "PreToolUse", tool_name, tool_input });
  if (flags.start) return { ...base, hook_event_name: "SessionStart", source: "startup" };
  if (values.prompt !== undefined) return { ...base, hook_event_name: "UserPromptSubmit", prompt: values.prompt };
  if (values.command !== undefined) return tool("Bash", { command: values.command });
  if (values.edit !== undefined) return tool("Edit", { file_path: path.resolve(cwd, values.edit) });
  return fail("harness try needs --start, --prompt <text>, --command <line> or --edit <file>");
}

function tryIt(parsed) {
  const event = readEvent("claude", triedInput(parsed, here(parsed.values)));
  const errors = [];
  const ctx = { fleet: fleetFiles(), places: placesOf(event), deps: {}, onError: (e, what) => errors.push(`${what}: ${e.message}`) };
  const stops = event.action ? stoppedBy(event, guardView(event, { session: {}, places: ctx.places }), ctx) : [];
  const rules = stops.length ? [] : rulesFor(event, ctx);
  const held = rules.filter(({ entry }) => entry.before && event.action);
  const text = stops.length ? stoppedText(stops, event) : held.length ? heldText(held) : notesText(fitting(rules.map(({ entry }) => entry.text)), { action: Boolean(event.action) });
  return {
    ok: true,
    outcome: stops.length ? "stopped" : held.length ? "held once" : rules.length ? "told" : "nothing said",
    ...(stops.length ? { guards: stops.map((s) => s.id) } : {}),
    ...(rules.length ? { rules: rules.map((r) => r.name) } : {}),
    ...(text ? { text, chars: text.length } : {}),
    ...(event.action?.kind === "command" ? { commands: event.action.commands.map((c) => c.program) } : {}),
    ...(errors.length ? { errors } : {}),
  };
}

function allow({ values, positional }) {
  const guard = positional[2];
  const session = values.session ?? process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CODEX_THREAD_ID;
  if (!guard || !session || !values.reason?.trim()) fail("harness allow requires <guard>, --session <id> and --reason \"<who asked, or why>\"");
  const minutes = values.minutes === undefined ? null : Number(values.minutes);
  if (minutes !== null && !(Number.isInteger(minutes) && minutes >= 1 && minutes <= 240)) fail("harness allow --minutes takes 1 to 240");
  const checkout = checkoutAt(here(values));
  const known = new Set([...GUARDS.map((g) => g.id), ...[...fleetFiles(), ...(checkout ? [repoFile(checkout)] : [])].flatMap((f) => f?.guards.map((g) => g.id) ?? [])]);
  const grant = giveGrant({ session, guard, reason: values.reason.trim(), minutes });
  logHarness("allowance", { guard, session, reason: grant.reason });
  return {
    ok: true,
    guard,
    session,
    until: grant.until,
    once: grant.once,
    ...(known.has(guard) ? {} : { warnings: [`No guard "${guard}" is known here; \`harness status\` lists them`] }),
  };
}

const change = (opts) => ({ values, flags }, deps) =>
  changeHooks({ ...opts, home: values.home, trust: Boolean(flags.trust), dryRun: Boolean(flags["dry-run"]), force: Boolean(flags.force) }, deps);

const ACTIONS = { status, install: change({}), update: change({ present: true }), uninstall: change({ remove: true }), check, try: tryIt, allow };

/** `harness <status|install|update|uninstall|check|try|allow>`. */
export async function run(parsed, _cmd, deps = {}) {
  const action = parsed.positional[1] ?? "status";
  if (!Object.hasOwn(ACTIONS, action)) throw codedError(`harness has no "${action}"`, "harness-action-unknown", { hint: `Use one of ${Object.keys(ACTIONS).join(", ")}.` });
  return ACTIONS[action](parsed, deps);
}
