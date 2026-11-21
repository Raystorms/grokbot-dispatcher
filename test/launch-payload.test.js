import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildLaunchPayload, fitRuntimeMode, launchRuntimeMode, parentRuntimeMode, workspaceStrategyFromFlags } from "../lib/backend/t3/launch.js";
import { callingT3ThreadId } from "../lib/env.js";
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
    assert.equal(runtimeModeFromSettings({ defaultRuntimeMode: "everything" }, "proj_1"), null);
    assert.equal(runtimeModeFromSettings({}, "proj_1"), null);
    // T3's server answers with its settings resolved (its built-in default filled in).
    const fromServer = await t3DefaultRuntimeMode("tok", "proj_2", { getConfig: async () => ({ settings }), readSettingsFile: () => assert.fail("not read") });
    assert.deepEqual(fromServer, { runtimeMode: "full-access", from: "t3-settings" });
    // Unanswered: T3's settings file (sparse: a value equal to T3's built-in default is left out of it).
    const down = async () => {
      throw new Error("socket closed");
    };
    assert.deepEqual(await t3DefaultRuntimeMode("tok", "proj_1", { getConfig: down, readSettingsFile: () => settings }), { runtimeMode: "approval-required", from: "t3-project" });
    // Neither says: null, and the launch keeps today's default (auto).
    assert.equal(await t3DefaultRuntimeMode("tok", "proj_1", { getConfig: down, readSettingsFile: () => ({}) }), null);
    assert.equal(await t3DefaultRuntimeMode("tok", "proj_1", { getConfig: async () => ({ settings: {} }), readSettingsFile: () => null }), null);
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
    assert.deepEqual(launchRuntimeMode({ flag: null, parent, byDefault: approval, supported, instanceId: "antigravity" }), { runtimeMode: "full-access", runtimeFrom: "parent" });
    assert.deepEqual(launchRuntimeMode({ flag: "approval-required", parent, byDefault: null, supported }), { runtimeMode: "approval-required", runtimeFrom: "flag" });
    // A Claude parent in auto: Antigravity has no auto, so the worker steps down to auto-accept-edits, as T3's own
    // delegate_task does, and says so.
    const fromAuto = launchRuntimeMode({ flag: null, parent: { threadId: "th_1", runtimeMode: "auto" }, byDefault: null, supported, instanceId: "antigravity" });
    assert.deepEqual([fromAuto.runtimeMode, fromAuto.runtimeFrom], ["auto-accept-edits", "parent"]);
    assert.match(fromAuto.warning, /antigravity does not offer runtime "auto"/);
    assert.deepEqual(launchRuntimeMode({ flag: null, byDefault: { runtimeMode: "full-access", from: "t3-settings" }, supported, instanceId: "antigravity" }), { runtimeMode: "full-access", runtimeFrom: "t3-settings" });
    assert.deepEqual(launchRuntimeMode({ flag: "approval-required", byDefault: { runtimeMode: "full-access", from: "t3-project" }, supported }), { runtimeMode: "approval-required", runtimeFrom: "flag" });
    const fitted = launchRuntimeMode({ flag: "auto", byDefault: null, supported, instanceId: "antigravity" });
    assert.deepEqual([fitted.runtimeMode, fitted.runtimeFrom, Boolean(fitted.warning)], ["auto-accept-edits", "flag", true]);
  });

  it("the launching thread: T3CODE_THREAD_ID, found among T3's threads (archived too) with a mode T3 knows", () => {
    assert.equal(callingT3ThreadId({ T3CODE_THREAD_ID: " th_1 " }), "th_1");
    assert.equal(callingT3ThreadId({ T3CODE_THREAD_ID: "  " }), null);
    assert.equal(callingT3ThreadId({}), null);
    const shell = {
      threads: [{ id: "th_1", runtimeMode: "auto" }, { id: "th_2", runtimeMode: "everything" }],
      archivedThreads: [{ id: "th_3", runtimeMode: "full-access" }],
    };
    assert.deepEqual(parentRuntimeMode(shell, "th_1"), { threadId: "th_1", runtimeMode: "auto" });
    assert.deepEqual(parentRuntimeMode(shell, "th_3"), { threadId: "th_3", runtimeMode: "full-access" });
    assert.equal(parentRuntimeMode(shell, "th_2"), null, "a mode T3 doesn't have");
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
