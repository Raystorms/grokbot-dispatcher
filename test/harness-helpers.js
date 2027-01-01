// A repository for the harness tests, and the events Claude Code and Codex send their hooks, run through the real runHook.
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runHook } from "../lib/harness/hook.js";
import { fleetFiles } from "../lib/harness/rules-file.js";
import { withHome } from "./cli-env.js";
import { CLAUDE_SESSION_UUID } from "./fixtures.js";
import { tempDir } from "./helpers/temp.js";
import { gitIn } from "./repo-helpers.js";

/** Writes `files` (`{ path: text or an object for JSON }`) under `root`. */
export function writeFiles(root, files) {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof text === "string" ? text : JSON.stringify(text));
  }
}

/**
 * A home and a repository `app` on branch `main` with one commit, with `rules` as its rules file and `fleet` as the
 * device's own. `worktree`: a linked worktree of it too, at `wt` on branch `feature`.
 */
export function makeApp({ rules, fleet, files = {}, worktree = false } = {}) {
  const root = tempDir("gd-harness-", { real: true });
  const home = path.join(root, "home");
  const app = path.join(root, "app");
  mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", app]);
  writeFiles(app, { "a.txt": "a\n", ".gitignore": "ignored/\n", ...(rules ? { ".grokbot-dispatcher/rules.json": rules } : {}), ...files });
  gitIn(app, "add", "-f", ".");
  gitIn(app, "commit", "-q", "-m", "start");
  if (fleet) writeFiles(home, { ".grokbot-dispatcher/harness-rules.json": fleet });
  const wt = path.join(root, "app-wt-CoreBot-1");
  if (worktree) gitIn(app, "worktree", "add", "-q", "-b", "feature", wt);
  return { root: realpathSync(root), home, app, wt };
}

/**
 * A session of `cli` in `where` (a makeApp result, in its `app`): `start`, `prompt`, `command`, `edit`, `tool` and `stop`
 * send that event and resolve to `{ raw, text, denied }` (`text`: what the thread is told).
 */
export function session(where, { cli = "claude", id = CLAUDE_SESSION_UUID, cwd = where.app, agent, deps = {} } = {}) {
  const send = async (hook_event_name, fields) => {
    const input = { session_id: id, cwd, hook_event_name, ...(agent ? { agent_id: agent } : {}), ...fields };
    const raw = await withHome(where.home, () => runHook(cli, input, { env: {}, ...deps, fleet: deps.fleet ?? fleetFiles() }));
    const out = raw?.hookSpecificOutput ?? {};
    return { raw, denied: out.permissionDecision === "deny", text: out.permissionDecisionReason ?? out.additionalContext ?? "", input: out.updatedInput };
  };
  const tool = (tool_name, tool_input) => send("PreToolUse", { tool_name, tool_input });
  return {
    send,
    tool,
    start: (source = "startup") => send("SessionStart", { source }),
    prompt: (prompt) => send("UserPromptSubmit", { prompt }),
    command: (command) => tool("Bash", { command }),
    edit: (file) => (cli === "codex" ? tool("apply_patch", { command: `*** Begin Patch\n*** Update File: ${file}\n@@\n-a\n+b\n*** End Patch` }) : tool("Edit", { file_path: path.resolve(cwd, file), old_string: "a", new_string: "b" })),
    stop: () => send("Stop", {}),
  };
}
