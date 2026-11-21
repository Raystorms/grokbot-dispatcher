import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildLaunchPayload, fitRuntimeMode, launchRuntimeMode, parentRuntimeMode, workspaceStrategyFromFlags } from "../lib/backend/t3/launch.js";
import { callingT3ThreadId, withoutCallingT3Thread } from "../lib/env.js";
import { resolveRuntimeMode } from "../lib/cli/flag-values.js";
import { runtimeModeFromSettings, t3DefaultRuntimeMode } from "../lib/backend/t3/runtime-default.js";

describe("launch payload", () => {
  it("--runtime is taken as given (left out: null, the backend's default); explicit full access still needs --allow-full-access", () => {
    assert.equal(resolveRuntimeMode({}), null);
    assert.equal(resolveRuntimeMode({ runtime: "full-access" }, { "allow-full-access": true }), "full-access");
    assert.throws(() => resolveRuntimeMode({ runtime: "full-access" }), /without --allow-full-access/);
    for (const mode of ["auto", "auto-accept-edits", "approval-required"]) assert.equal(resolveRuntimeMode({ runtime: mode }), mode);
    assert.throws(() => resolveRuntimeMode({ runtime: "everything" }), /Invalid --runtime "everything"/);
  });

  it("without --runtime a T3 thread takes T3's own default runtime mode: the project's override, else T3's setting", async () => {
    const settings = { defaultRuntimeMode: "full-access", projectSettingsOverrides: { proj_1: { defaultRuntimeMode: "approval-required" } } };
    assert.deepEqual(runtimeModeFromSettings(settings, "proj_1"), { runtimeMode: "approval-required", from: "t3-project" });
    assert.deepEqual(runtimeModeFromSettings(settings, "proj_2"), { runtimeMode: "full-access", from: "t3-settings" });
    // A mode this version doesn't know (a newer T3's, maybe narrower) is never taken for "nothing set".
    assert.deepEqual(runtimeModeFromSettings({ defaultRuntimeMode: "everything" }, "proj_1"), { unreadable: true });
    assert.deepEqual(runtimeModeFromSettings({ defaultRuntimeMode: "full-access", projectSettingsOverrides: { proj_1: { defaultRuntimeMode: "read-only" } } }, "proj_1"), { unreadable: true });
    assert.equal(runtimeModeFromSettings({}, "proj_1"), null);
    // T3's server answers with its settings resolved (its built-in default filled in).
    const fromServer = await t3DefaultRuntimeMode("tok", "proj_2", { getConfig: async () => ({ settings }), readSettingsFile: () => assert.fail("not read") });
    assert.deepEqual(fromServer, { runtimeMode: "full-access", from: "t3-settings" });
    // Unanswered: T3's settings file (sparse: a value equal to T3's built-in default is left out of it).
    const down = async () => {
      throw new Error("socket closed");
    };
    assert.deepEqual(await t3DefaultRuntimeMode("tok", "proj_1", { getConfig: down, readSettingsFile: () => settings }), { runtimeMode: "approval-required", from: "t3-project" });
    // T3 says nothing (its server answered, or its file was read): null, T3's built-in default (full access).
    assert.equal(await t3DefaultRuntimeMode("tok", "proj_1", { getConfig: down, readSettingsFile: () => ({}) }), null);
    assert.equal(await t3DefaultRuntimeMode("tok", "proj_1", { getConfig: async () => ({ settings: {} }), readSettingsFile: () => assert.fail("not read") }), null);
    // Unanswered and no file read (missing, corrupt or unreadable): unreadable, never taken for T3's default.
    assert.deepEqual(await t3DefaultRuntimeMode("tok", "proj_1", { getConfig: down, readSettingsFile: () => null }), { unreadable: true });
    assert.deepEqual(await t3DefaultRuntimeMode("tok", "proj_1", { getConfig: async () => ({ settings: { defaultRuntimeMode: "read-only" } }) }), { unreadable: true });
    const throwing = () => {
      throw new Error("EBUSY");
    };
    assert.deepEqual(await t3DefaultRuntimeMode("tok", "proj_1", { getConfig: down, readSettingsFile: throwing }), { unreadable: true });
    // T3's default of full access reaches an Antigravity thread unchanged (no approval on every command).
    const asked = (await t3DefaultRuntimeMode("tok", "proj_2", { getConfig: async () => ({ settings }) })).runtimeMode;
    assert.deepEqual(fitRuntimeMode(asked, ["approval-required", "auto-accept-edits", "full-access"], "antigravity"), { runtimeMode: "full-access" });
  });

  it("sends full access to a T3 provider that offers it, unchanged", () => {
    // Antigravity offers approval-required, auto-accept-edits and full-access; Grok approval-required, auto, full-access.
    assert.deepEqual(fitRuntimeMode("full-access", ["approval-required", "auto-accept-edits", "full-access"], "antigravity"), { runtimeMode: "full-access" });
    assert.deepEqual(fitRuntimeMode("full-access", ["approval-required", "auto", "full-access"], "grok"), { runtimeMode: "full-access" });
    // A provider that lists no modes takes every one.
    assert.deepEqual(fitRuntimeMode("full-access", null, "claudeAgent"), { runtimeMode: "full-access" });
  });

  it("falls back to the widest mode a T3 provider offers below the one asked for, and says so", () => {
    const fx = fitRuntimeMode("full-access", ["approval-required", "auto"], "fx");
    assert.equal(fx.runtimeMode, "auto");
    assert.match(fx.warning, /fx does not offer runtime "full-access" .*runs in "auto"/);
    // Never wider than asked: auto on Antigravity is auto-accept-edits, not full-access.
    assert.equal(fitRuntimeMode("auto", ["approval-required", "auto-accept-edits", "full-access"], "antigravity").runtimeMode, "auto-accept-edits");
    assert.equal(fitRuntimeMode("auto-accept-edits", ["approval-required", "full-access"], "kiro").runtimeMode, "approval-required");
  });

  it("the launch's runtime mode: the flag, else the launching thread's, else T3's default, else full access (each fitted)", () => {
    const supported = ["approval-required", "auto-accept-edits", "full-access"];
    // Nothing says: full access (T3's built-in default), never auto, which Antigravity would run as auto-accept-edits.
    assert.deepEqual(launchRuntimeMode({ flag: null, byDefault: null, supported, instanceId: "antigravity" }), { runtimeMode: "full-access", runtimeFrom: "default" });
    const fx = launchRuntimeMode({ flag: null, byDefault: null, supported: ["approval-required", "auto"], instanceId: "fx" });
    assert.deepEqual([fx.runtimeMode, fx.runtimeFrom, Boolean(fx.warning)], ["auto", "default", true]);
    // A worker a thread launches runs as that thread does, over T3's default; --runtime still wins.
    const parent = { threadId: "th_1", runtimeMode: "full-access" };
    const approval = { runtimeMode: "approval-required", from: "t3-project" };
    assert.deepEqual(launchRuntimeMode({ flag: null, parent, byDefault: { ...approval, from: "t3-settings" }, supported, instanceId: "antigravity" }), { runtimeMode: "full-access", runtimeFrom: "parent" });
    assert.deepEqual(launchRuntimeMode({ flag: "approval-required", parent, byDefault: null, supported }), { runtimeMode: "approval-required", runtimeFrom: "flag" });
    // A Claude parent in auto: Antigravity has no auto, so the worker steps down to auto-accept-edits, as T3's own
    // delegate_task does, and says so.
    const fromAuto = launchRuntimeMode({ flag: null, parent: { threadId: "th_1", runtimeMode: "auto" }, byDefault: null, supported, instanceId: "antigravity" });
    assert.deepEqual([fromAuto.runtimeMode, fromAuto.runtimeFrom], ["auto-accept-edits", "parent"]);
    assert.match(fromAuto.warning, /antigravity does not offer runtime "auto"/);
    // The target project's own T3 override wins when it is narrower than the launching thread's mode, not when wider.
    const capped = launchRuntimeMode({ flag: null, parent, byDefault: approval, supported, instanceId: "antigravity" });
    assert.deepEqual(capped, { runtimeMode: "approval-required", runtimeFrom: "t3-project" });
    const wider = launchRuntimeMode({ flag: null, parent: { threadId: "th_1", runtimeMode: "approval-required" }, byDefault: { runtimeMode: "full-access", from: "t3-project" }, supported });
    assert.deepEqual(wider, { runtimeMode: "approval-required", runtimeFrom: "parent" });
    // T3's settings couldn't be read: never widened to full access on a guess; auto, fitted, and a warning.
    const unread = launchRuntimeMode({ flag: null, parent: null, byDefault: { unreadable: true }, supported, instanceId: "antigravity" });
    assert.deepEqual([unread.runtimeMode, unread.runtimeFrom], ["auto-accept-edits", "default"]);
    assert.match(unread.warning, /couldn't be read.*Pass --runtime/);
    // A full-access parent with T3's settings unread: a narrower project override can't be ruled out, so capped at auto.
    const unsureParent = launchRuntimeMode({ flag: null, parent, byDefault: { unreadable: true }, supported, instanceId: "antigravity" });
    assert.deepEqual([unsureParent.runtimeMode, unsureParent.runtimeFrom], ["auto-accept-edits", "parent"]);
    assert.match(unsureParent.warning, /couldn't be read/);
    assert.deepEqual(launchRuntimeMode({ flag: null, parent: { threadId: "th_1", runtimeMode: "approval-required" }, byDefault: { unreadable: true }, supported }), { runtimeMode: "approval-required", runtimeFrom: "parent" });
    // A parent in a mode this version doesn't know: auto at most, whatever T3's default, and says why.
    const unknownParent = launchRuntimeMode({ flag: null, parent: { threadId: "th_1", unknown: "read-only" }, byDefault: { runtimeMode: "full-access", from: "t3-settings" }, supported: null });
    assert.deepEqual([unknownParent.runtimeMode, unknownParent.runtimeFrom], ["auto", "default"]);
    assert.match(unknownParent.warning, /"read-only", a runtime mode this version doesn't know/);
    // --runtime is never second-guessed.
    assert.deepEqual(launchRuntimeMode({ flag: "full-access", parent: { threadId: "th_1", unknown: "read-only" }, byDefault: { unreadable: true }, supported }), { runtimeMode: "full-access", runtimeFrom: "flag" });
    assert.deepEqual(launchRuntimeMode({ flag: null, byDefault: { runtimeMode: "full-access", from: "t3-settings" }, supported, instanceId: "antigravity" }), { runtimeMode: "full-access", runtimeFrom: "t3-settings" });
    assert.deepEqual(launchRuntimeMode({ flag: "approval-required", byDefault: { runtimeMode: "full-access", from: "t3-project" }, supported }), { runtimeMode: "approval-required", runtimeFrom: "flag" });
    const fitted = launchRuntimeMode({ flag: "auto", byDefault: null, supported, instanceId: "antigravity" });
    assert.deepEqual([fitted.runtimeMode, fitted.runtimeFrom, Boolean(fitted.warning)], ["auto-accept-edits", "flag", true]);
  });

  it("the launching thread: T3CODE_THREAD_ID, a live T3 thread with a mode T3 knows", () => {
    assert.equal(callingT3ThreadId({ T3CODE_THREAD_ID: " th_1 " }), "th_1");
    assert.equal(callingT3ThreadId({ T3CODE_THREAD_ID: "  " }), null);
    assert.equal(callingT3ThreadId({}), null);
    // Inside a session grokbot-dispatcher started on another backend, an inherited one is no launching thread.
    assert.equal(callingT3ThreadId({ T3CODE_THREAD_ID: "th_1", GROKBOT_DISPATCHER_THREAD: "claude" }), null);
    assert.deepEqual(withoutCallingT3Thread({ PATH: "/usr/bin", T3CODE_THREAD_ID: "th_1" }), { PATH: "/usr/bin" });
    const shell = {
      threads: [
        { id: "th_1", runtimeMode: "auto" },
        { id: "th_2", runtimeMode: "everything" },
        { id: "th_4", runtimeMode: "full-access", archivedAt: "2026-11-01T00:00:00.000Z" },
      ],
      archivedThreads: [{ id: "th_3", runtimeMode: "full-access" }],
    };
    assert.deepEqual(parentRuntimeMode(shell, "th_1"), { threadId: "th_1", runtimeMode: "auto" });
    assert.equal(parentRuntimeMode(shell, "th_3"), null, "an archived thread runs no launch");
    assert.equal(parentRuntimeMode(shell, "th_4"), null, "nor one marked archived");
    assert.deepEqual(parentRuntimeMode(shell, "th_2"), { threadId: "th_2", unknown: "everything" }, "a mode this version doesn't know");
    assert.equal(parentRuntimeMode(shell, "th_9"), null, "a thread this T3 doesn't list");
    assert.equal(parentRuntimeMode(shell, null), null, "not run from a T3 thread");
  });

  it("builds orchestration v2 shape", () => {
    const payload = buildLaunchPayload({
      projectId: "proj-1",
      title: "Review PR",
      modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-5-5" },
      runtimeMode: "auto",
      workspaceStrategy: { type: "root" },
      promptText: "I want a PR review of #12.",
    });
    assert.equal(payload.runtimeMode, "auto");
    assert.equal(payload.interactionMode, "default");
    assert.equal(payload.workspaceStrategy.type, "root");
    assert.equal(payload.initialMessage.text, "I want a PR review of #12.");
  });

  it("uses existing_worktree strategy", () => {
    const ws = workspaceStrategyFromFlags(
      { worktree: true },
      { path: "C:\\wt\\repo-wt-grok-1", branch: "feature/x" },
    );
    assert.equal(ws.type, "existing_worktree");
    assert.equal(ws.branch, "feature/x");
  });

  it("includes branch on root strategy for local launch", () => {
    const ws = workspaceStrategyFromFlags({}, null, "feature/x");
    assert.deepEqual(ws, { type: "root", branch: "feature/x" });
    const payload = buildLaunchPayload({
      projectId: "proj-1",
      title: "On branch",
      modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-5-5" },
      runtimeMode: "auto",
      workspaceStrategy: ws,
      promptText: "hello",
    });
    assert.equal(payload.workspaceStrategy.type, "root");
    assert.equal(payload.workspaceStrategy.branch, "feature/x");
  });

  it("omits branch on root when not launching on a branch", () => {
    const ws = workspaceStrategyFromFlags({}, null, null);
    assert.deepEqual(ws, { type: "root" });
    assert.equal("branch" in ws, false);
  });
});
