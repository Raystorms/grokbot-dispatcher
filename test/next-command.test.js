// `next`: settle a finished thread and launch the next one on its worktree and branch, in one call.
import { describe, it } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { OTHER_THREAD_ID, PROJECT_UUID, THREAD_ID } from "./fixtures.js";
import { run as next } from "../lib/cli/commands/next.js";

const BOT = "CoreBot";
const WT = "/Users/me/dev/app-wt-CoreBot-1";
const record = { bot: BOT, threadId: THREAD_ID, backend: "t3", projectId: PROJECT_UUID, instanceId: "codex", model: "gpt-5", worktreePath: WT, branch: "feature", state: "active" };

/** Fakes for the thread lookup, settle and launch, logging the order they ran in. */
function fakes({ launchError } = {}) {
  const order = [];
  const launches = [];
  return {
    order,
    launches,
    deps: {
      resolveThread: async (raw) => ({ threadId: THREAD_ID.endsWith(raw) || THREAD_ID === raw ? THREAD_ID : raw }),
      getThread: (id) => (id === THREAD_ID ? record : null),
      selectedBackend: "t3",
      // The worktree's folder is there (a gone one is made again: next-worktree tests).
      existsSync: () => true,
      organizeThread: async ({ thread, action }) => {
        order.push(`${action} ${thread}`);
        return { threadId: thread, action };
      },
      launch: async (parsed) => {
        order.push("launch");
        launches.push(parsed);
        if (launchError) throw new Error(launchError);
        return { ok: true, threadId: OTHER_THREAD_ID };
      },
    },
  };
}

const values = (o = {}) => ({ bot: BOT, thread: THREAD_ID.slice(-12), title: "Next step", prompt: "Do the next step", ...o });

describe("next", () => {
  it("reads its prompt before settling anything: a prompt file that can't be used leaves the finished thread as it was (Codex review)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-next-prompt-"));
    const file = path.join(dir, "p.txt");
    writeFileSync(file, "-\n");
    const f = fakes();
    const v = values({ branch: "feature-2", "prompt-file": file });
    delete v.prompt;
    await assert.rejects(next({ values: v, flags: {}, lists: {} }, "next", f.deps), (e) => e.code === "prompt-empty");
    assert.deepEqual(f.order, [], "nothing settled, nothing launched");
    writeFileSync(file, "Line one\nLine two\n");
    await next({ values: v, flags: {}, lists: {} }, "next", f.deps);
    assert.equal(f.launches[0].values.prompt, "Line one\nLine two", "launch gets the text, not the file");
    assert.equal(Object.hasOwn(f.launches[0].values, "prompt-file"), false);
  });

  it("launches on the finished thread's worktree, branch, project, instance and model, then settles it", async () => {
    const f = fakes();
    const out = await next({ values: values(), flags: {}, lists: {} }, "next", f.deps);
    assert.deepEqual(f.order, ["launch", `settle ${THREAD_ID}`]);
    const l = f.launches[0];
    assert.equal(l.flags.worktree, true);
    assert.deepEqual([l.values["worktree-path"], l.values.branch, l.values.project, l.values.instance, l.values.model], [WT, "feature", PROJECT_UUID, "codex", "gpt-5"]);
    assert.equal(Object.hasOwn(l.values, "thread"), false);
    assert.deepEqual([out.ok, out.threadId, out.settledThreadId], [true, OTHER_THREAD_ID, THREAD_ID]);
    assert.deepEqual(out.reused, { worktreePath: WT, branch: "feature" });
  });

  it("with a new --branch, settles first so the worktree is free, and has launch prepare that branch from it", async () => {
    const f = fakes();
    const out = await next({ values: values({ branch: "feature-2", model: "gpt-5.1" }), flags: {}, lists: {} }, "next", f.deps);
    assert.deepEqual(f.order, [`settle ${THREAD_ID}`, "launch"]);
    const l = f.launches[0];
    assert.deepEqual([l.values["repo-path"], l.values.branch, l.values.model, l.values["worktree-path"]], [WT, "feature-2", "gpt-5.1", undefined]);
    assert.equal(out.settledThreadId, THREAD_ID);
  });

  it("with a new --branch under the pause floor, holds without settling; with --no-pause there is no floor, so it settles first", async () => {
    const lowUsage = {
      launchWorker: {
        supports: (what) => what === "usage",
        usage: {
          read: async () => ({
            accounts: [
              {
                instanceId: "codex",
                driver: "codex",
                authStatus: "authenticated",
                limitsAvailable: true,
                windows: [{ id: "primary", kind: "session", usedPercent: 97, remainingPercent: 3, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }],
              },
            ],
          }),
        },
      },
      readNotifyConfig: () => null,
      settings: {},
    };
    const held = fakes();
    await next({ values: values({ branch: "feature-2", model: "gpt-5.1" }), flags: {}, lists: {} }, "next", { ...held.deps, ...lowUsage });
    assert.equal(held.order[0], "launch", "3% left is under the 10% default: launch holds it, nothing settled first");
    const off = fakes();
    await next({ values: values({ branch: "feature-2", model: "gpt-5.1" }), flags: { "no-pause": true }, lists: {} }, "next", { ...off.deps, ...lowUsage });
    assert.deepEqual(off.order, [`settle ${THREAD_ID}`, "launch"]);
    assert.equal(off.launches[0].flags["no-pause"], true, "launch gets it too");
  });

  it("leaves the finished thread unsettled when the launch fails", async () => {
    const f = fakes({ launchError: "T3 rejected launch" });
    await assert.rejects(() => next({ values: values(), flags: {}, lists: {} }, "next", f.deps), /T3 rejected launch/);
    assert.deepEqual(f.order, ["launch"]);
  });

  it("doesn't reuse another backend's project, instance or model, and needs --branch for a thread with no recorded one (review fix)", async () => {
    const f = fakes();
    f.deps.getThread = (id) => (id === THREAD_ID ? { ...record, backend: "codex" } : null);
    const out = await next({ values: values(), flags: {}, lists: {} }, "next", f.deps);
    const l = f.launches[0];
    assert.deepEqual([l.values.project, l.values.instance, l.values.model], [undefined, undefined, undefined]);
    assert.match(out.warnings.join(" "), /ran on the codex backend/);
    f.deps.getThread = (id) => (id === THREAD_ID ? { ...record, branch: undefined } : null);
    await assert.rejects(() => next({ values: values(), flags: {}, lists: {} }, "next", f.deps), /no recorded branch/);
  });

  it("keeps a workspace flag of its own, and refuses another bot's thread or a missing prompt", async () => {
    const f = fakes();
    await next({ values: values(), flags: { local: true }, lists: {} }, "next", f.deps);
    assert.equal(f.launches[0].flags.worktree, undefined);
    assert.equal(f.launches[0].values["worktree-path"], undefined);
    await assert.rejects(() => next({ values: values({ bot: "GuideBot" }), flags: {}, lists: {} }, "next", f.deps), /not one of this bot's threads/);
    await assert.rejects(() => next({ values: values({ prompt: undefined }), flags: {}, lists: {} }, "next", f.deps), /--prompt/);
  });
});
