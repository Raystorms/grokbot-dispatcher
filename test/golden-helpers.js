/**
 * What the golden (characterization) tests of `launch --dry-run` (test/dry-run-golden.test.js) and `next`
 * (test/next-golden.test.js) share: a fake backend whose answers each step sets (`fx`), the JSON the CLI would print
 * for a command, and what differs from run to run put back to fixed names before comparing.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { failureFields } from "../lib/cli/failure.js";
import { CommandFailure, captureFailures } from "../lib/cli/output.js";
import { redactedError } from "../lib/redact.js";
import { BOT_ID, OTHER_BOT_ID } from "./fixtures.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const win = (at, id, remainingPercent, inMs, kind = "session") => ({ id, label: id, kind, usedPercent: 100 - remainingPercent, remainingPercent, resetsAt: new Date(at + inMs).toISOString() });
const account = (instanceId, windows) => ({ instanceId, driver: instanceId, authStatus: "authenticated", limitsAvailable: true, windows });

/** Usage where every window has room, its resets counted from now (timestamps are normalized). */
export const ROOMY = () => {
  const at = Date.now();
  return {
    accounts: [
      account("claudeAgent", [win(at, "five_hour", 80, 2 * HOUR_MS), win(at, "seven_day", 80, 3.5 * DAY_MS, "weekly")]),
      account("antigravity", [win(at, "gemini-5h", 80, HOUR_MS), win(at, "gemini-weekly", 80, 3.5 * DAY_MS, "weekly")]),
    ],
  };
};

/** Usage where both 5-hour windows are nearly spent. */
export const SPENT = () => {
  const at = Date.now();
  return {
    accounts: [
      account("claudeAgent", [win(at, "five_hour", 5, 2 * HOUR_MS), win(at, "seven_day", 80, 3.5 * DAY_MS, "weekly")]),
      account("antigravity", [win(at, "gemini-5h", 8, HOUR_MS), win(at, "gemini-weekly", 70, 3.5 * DAY_MS, "weekly")]),
    ],
  };
};

/**
 * A fake backend named `name`, reading what it answers from `fx()` (the current step's): `usage`, `validate`
 * (`{ error }` or `{ warnings }`), `launch` (`{ error }` or `{ extra }`), `prepare` (`{ error }` or `{ extra }`),
 * `projects` (the list), and `launched` (each launch spec, appended).
 */
export function goldenBackend(name, fx) {
  return {
    name,
    connect: async () => ({}),
    projects: {
      list: async () => fx().projects,
      add: async () => ({}),
    },
    turns: {
      launchOptions: () => ({ required: ["project", "instance"], optional: [] }),
      launch: async (_session, spec) => {
        const f = fx();
        f.launched.push(spec);
        if (f.launch?.error) throw f.launch.error;
        if (spec.dryRun) {
          return { projectId: spec.project, workspaceStrategy: { type: spec.workspace.type }, branch: spec.workspace.branch ?? null, ...(f.launch?.extra ?? {}) };
        }
        return {
          threadId: `th_${f.launched.length}`,
          resumed: false,
          attachments: spec.attachments.map((a) => ({ ...a })),
          projectId: spec.project,
          projectTitle: "App",
          workspaceStrategy: { type: spec.workspace.type },
          branch: spec.workspace.branch ?? null,
          messageId: `msg_${f.launched.length}`,
          ...(f.launch?.extra ?? {}),
        };
      },
      send: async () => ({}),
      landing: async () => ({}),
      wait: async (_session, threadId) => ({ ok: true, threadId, status: "completed", text: "Done." }),
    },
    models: {
      validate: (_session, args) => {
        const f = fx();
        if (f.validate?.error) throw f.validate.error;
        return {
          modelSelection: { instanceId: args.instanceId, model: args.model, ...(args.effort ? { effort: args.effort } : {}) },
          warnings: f.validate?.warnings ?? [],
        };
      },
      instanceOf: async () => null,
      set: async () => ({}),
    },
    usage: {
      read: async () => fx().usage(),
      wakeReader: () => ({ forWake: async () => ({}) }),
    },
    worktrees: {
      prepare: async (_session, spec) => {
        const f = fx();
        if (f.prepare?.error) throw f.prepare.error;
        return {
          path: path.join(spec.repoPath, "..", "wt-1"),
          branch: spec.branch ?? "grok/wt-1",
          base: spec.base ?? "main",
          baseSha: "b1",
          headSha: "h1",
          fastForwarded: false,
          skipLfs: Boolean(spec.skipLfs),
          ...(spec.dryRun ? { action: "create", reused: false } : {}),
          ...(spec.releaseThreadId ? { note: `released ${spec.releaseThreadId}` } : {}),
          ...(f.prepare?.extra ?? {}),
        };
      },
      holders: async () => [],
    },
    threads: {
      list: async () => [],
      get: async () => null,
      snapshot: async () => ({}),
      resolveId: async (_s, id) => id,
      owns: () => false,
    },
  };
}

/** A fresh `fx` for one step: roomy usage, one project (in `home`/repo), nothing refused. */
export const freshFx = (home) => ({
  usage: ROOMY,
  validate: null,
  launch: null,
  prepare: null,
  projects: [{ id: "proj_1", title: "App", workspaceRoot: path.join(home, "repo") }],
  launched: [],
});

/** The JSON the CLI prints for one command: its output, or the failure bin/grokbot-dispatcher.mjs prints for what it throws. */
export async function printed(run) {
  try {
    return JSON.stringify(await captureFailures(run));
  } catch (e) {
    if (e instanceof CommandFailure) return JSON.stringify(e.payload);
    return JSON.stringify({ ok: false, error: redactedError(e), ...failureFields(e) });
  }
}

/** Put what differs from run to run back to fixed names: the home (<HOME>), the bots (<BOT>, <OTHER_BOT>), a hold's id, and times. */
export function normalize(json, home) {
  const escaped = JSON.stringify(home).slice(1, -1);
  return json
    .split(escaped)
    .join("<HOME>")
    .split(BOT_ID)
    .join("<BOT>")
    .split(OTHER_BOT_ID)
    .join("<OTHER_BOT>")
    .replace(/"holdId":"[^"]+"/g, '"holdId":"<HOLD>"')
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<TIME>")
    .replace(/<HOME>[^"\s]*/g, (p) => p.replaceAll("\\\\", "/"));
}

/** A git repository at `dir` with one commit, on `branch`. */
export function gitRepo(dir, branch) {
  mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync("git", ["-c", "user.name=Alex", "-c", "user.email=alex@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", branch);
  git("commit", "-q", "--allow-empty", "-m", "init");
}
