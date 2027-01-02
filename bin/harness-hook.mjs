#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/**
 * What Claude Code and Codex run on each hook event (`harness install` adds it to their settings): `harness-hook.mjs
 * <claude|codex>`, the event's JSON on stdin, the answer on stdout. Whatever goes wrong in here (an install half
 * updated, a module that can't be loaded, input that can't be read) it says nothing and exits 0, which lets the thread's
 * work go on. So it imports only node's own modules up front, and the harness inside the try.
 */

const STDIN_MAX_BYTES = 32 * 1024 * 1024;
/** An event that takes longer than this is let on. The ones that prepare a checkout take as long as git does. */
const LIMIT_MS = 4_000;
/** A turn's end checks a worker's work (lib/harness/hook.js, 7 seconds at most): still under the 10 the CLIs give a hook. */
const END_LIMIT_MS = 9_000;

async function readInput() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > STDIN_MAX_BYTES) return null;
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Writes `text` and ends: open handles (a connection to T3) must not keep the thread waiting. */
const finish = (text = "", code = 0) => process.stdout.write(text, () => process.exit(code));

/** Claude Code's own default, for when the pool can't be used: `git worktree add` in `.claude/worktrees/`. */
function plainWorktree({ cwd, name }) {
  const git = (...args) => spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  const common = git("rev-parse", "--path-format=absolute", "--git-common-dir").stdout?.trim();
  const at = path.join(path.dirname(common || cwd), ".claude", "worktrees", name);
  // A name used before: the worktree that has its branch, wherever it is.
  const has = git("worktree", "list", "--porcelain").stdout?.split(/\r?\n\r?\n/).find((entry) => entry.split(/\r?\n/).includes(`branch refs/heads/worktree-${name}`));
  const there = has && path.resolve(/^worktree (.+)$/m.exec(has)[1].trim());
  if (there && existsSync(there) && there !== path.dirname(path.resolve(common))) return there;
  const made = git("worktree", "add", "-b", `worktree-${name}`, at, "HEAD");
  const again = made.status === 0 ? made : git("worktree", "add", at, `worktree-${name}`);
  if (again.status !== 0) throw new Error(made.stderr || "git worktree add failed");
  return at;
}

async function onWorktree(input) {
  const hook = await import("../lib/harness/worktree-hook.js");
  return input.hook_event_name === "WorktreeCreate" ? hook.createWorktree(input) : hook.releaseWorktree(input);
}

/** The path Claude Code waits for. Only when git itself can make no worktree does this end as a failure. */
async function makeWorktree(input) {
  try {
    return await onWorktree(input);
  } catch (e) {
    await logError("WorktreeCreate", e);
  }
  try {
    return plainWorktree(input);
  } catch (e) {
    process.stderr.write(`${await redacted(e.message)}\n`);
    process.exit(1);
  }
}

/** git's own words may have a remote's URL in them, with a login. */
async function redacted(text) {
  try {
    return (await import("../lib/redact.js")).redactSecrets(text);
  } catch {
    return "git could make no worktree";
  }
}

async function logError(what, e) {
  try {
    (await import("../lib/harness/log.js")).logHarness("error", { what, error: e?.message ?? String(e) });
  } catch {
    /* nothing more can be done */
  }
}

async function main() {
  const started = Date.now();
  let limit = setTimeout(() => finish(), LIMIT_MS);
  const input = await readInput();
  const event = input?.hook_event_name;
  if (!event) return finish();
  const slow = /^Worktree/.test(event) || /t3_thread_launch$/.test(input.tool_name ?? "");
  const ends = /Stop$/.test(event);
  if (slow || ends) clearTimeout(limit);
  if (ends) limit = setTimeout(() => finish(), END_LIMIT_MS - (Date.now() - started));
  if (event === "WorktreeCreate") return finish(`${await makeWorktree(input)}\n`);
  if (event === "WorktreeRemove") {
    await onWorktree(input);
    return finish();
  }
  const { runHook } = await import("../lib/harness/hook.js");
  const answer = await runHook(process.argv[2] === "codex" ? "codex" : "claude", input);
  return finish(answer ? JSON.stringify(answer) : "");
}

main().catch(async (e) => {
  await logError("hook", e);
  finish();
});
