import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findBackend } from "../lib/backend/index.js";
import { selectionForFollowUp, validateModelSelection } from "../lib/backend/t3/manifest.js";
import { threadSummary } from "../lib/backend/t3/backend.js";
import { threadStatus } from "../lib/backend/t3/thread-read.js";
import { parseArgv } from "../lib/cli/parse-args.js";
import { run as model } from "../lib/cli/commands/model.js";
import { run as send } from "../lib/cli/commands/send.js";
import { run as batch } from "../lib/cli/commands/batch.js";
import { buildLaunchKeySpec } from "../lib/cli/launch/check.js";
import { commandDigest, readKey } from "../lib/state/command-keys.js";
import { BOT_ID, CLAUDE_TOGGLE_CACHE, CODEX_FAST_CACHE, THREAD_ID } from "./fixtures.js";
import { withHome } from "./cli-env.js";
import { tempDir } from "./helpers/temp.js";

const caches = { codex: CODEX_FAST_CACHE, claudeAgent: CLAUDE_TOGGLE_CACHE };
const claude = { instanceId: "claudeAgent", model: "both" };
const codex = { instanceId: "codex", model: "m1" };
const validate = (args) => validateModelSelection({ ...args, caches });

describe("T3 model toggles", () => {
  it("distinguishes off from absent and refuses contradictory or valued switches", () => {
    for (const name of ["fast", "ultracode"]) {
      assert.deepEqual(parseArgv(["model", "--no-" + name]).flags, { [name]: false });
      assert.throws(() => parseArgv(["send", "--" + name, "--no-" + name]), /only one/);
      assert.throws(() => parseArgv(["send", "--" + name + "=false"]), /without a value/);
      assert.throws(() => parseArgv(["send", "--" + name, "off"]), /without a value/);
    }
  });

  it("uses boolean descriptors across drivers and refuses unavailable options in either direction", () => {
    const other = { ...CLAUDE_TOGGLE_CACHE, instanceId: "other", driver: "other" };
    const result = validateModelSelection({ instanceId: "other", model: "both", fast: true, ultracode: false, caches: { other } });
    assert.deepEqual(result.modelSelection.options, [{ id: "fastMode", value: true }, { id: "ultracode", value: false }]);
    for (const value of [true, false]) {
      assert.throws(() => validate({ ...codex, ultracode: value }), (e) => e.check === "ultracode" && /Drop --(no-)?ultracode/.test(e.hint));
      assert.throws(() => validate({ ...claude, model: "ultra-only", fast: value }), /does not offer Fast mode/);
      assert.throws(() => validate({ ...codex, model: "m2", fast: value }), /Fast service tier/);
    }
  });

  it("uses the Fast tier offered by Pi and preserves options from legacy records", () => {
    const pi = { ...CODEX_FAST_CACHE, instanceId: "pi", driver: "pi" };
    const selection = { instanceId: "pi", model: "m1" };
    const on = validateModelSelection({ ...selection, caches: { pi }, fast: true });
    assert.deepEqual(on.modelSelection.options, [{ id: "serviceTier", value: "priority" }]);
    const old = { ...selection, options: { thinking: false, serviceTier: "priority" } };
    assert.equal(threadSummary({ modelSelection: old }).fast, true);
    const off = selectionForFollowUp(old, { fast: false }, { pi });
    assert.deepEqual(off.options, [{ id: "thinking", value: false }, { id: "serviceTier", value: "default" }]);
  });

  it("replaces the legacy Codex fastMode fallback and shows explicit off in both thread views", () => {
    const old = { ...codex, options: [{ id: "fastMode", value: true }, { id: "serviceTier", value: "priority" }] };
    const modelSelection = selectionForFollowUp(old, { fast: false }, caches);
    assert.deepEqual(modelSelection.options, [{ id: "serviceTier", value: "default" }]);
    assert.equal(threadStatus({ thread: { modelSelection: old } }).fast, true);
    assert.equal(threadSummary({ modelSelection }).fast, false);
    const current = validate({ ...claude, fast: true, ultracode: false }).modelSelection;
    const status = threadStatus({ thread: { modelSelection: current } });
    assert.deepEqual([status.fast, status.ultracode], [true, false]);
    assert.equal(threadSummary({ modelSelection: current }).ultracode, false);
  });

  it("separates all nine launch key and adoption combinations, retaining the old Fast intent", () => {
    const spec = (flags) => buildLaunchKeySpec({ flags, values: { title: "T" }, parsed: { promptText: "P" }, attachmentsSum: [] });
    const states = [undefined, true, false];
    const keys = states.flatMap((fast) => states.map((ultracode) => spec({ fast, ultracode })));
    for (const key of ["digest", "intent"]) assert.equal(new Set(keys.map((k) => k[key])).size, 9);
    assert.equal(spec({ fast: true }).intent, commandDigest("launch-intent", "T", "P", [], "fast"));
    assert.equal(spec({}).intent, commandDigest("launch-intent", "T", "P", []));
  });

  it("passes batch defaults and overrides to all four commands, leaving read alone", async () => {
    const calls = [];
    const out = await batch(parseArgv(["batch", "--no-fast", "--ultracode"]), "batch", {
      input: "launch\nnext --fast\nmodel --no-ultracode\nsend\nread",
      runCommand: ({ flags }) => { calls.push(flags); return { ok: true }; },
    });
    assert.equal(out.ok, true);
    assert.deepEqual(calls, [
      { fast: false, ultracode: true }, { fast: true, ultracode: true }, { fast: false, ultracode: false }, { fast: false, ultracode: true }, {},
    ]);
  });
});

const args = (cmd, ...extra) => parseArgv([cmd, "--bot", BOT_ID, "--thread", THREAD_ID, "--any-thread", ...extra]);

describe("thread commands", () => {
  it("builds a new model selection on the current instance for preview and apply", async (t) => {
    const backend = findBackend("t3");
    t.mock.method(backend, "connect", async () => ({}));
    t.mock.method(backend.models, "instanceOf", async () => claude.instanceId);
    t.mock.method(backend.models, "validate", (_, spec) => validate(spec));
    const set = t.mock.method(backend.models, "set", (_, spec) => spec);
    await withHome(tempDir("gd-toggle-model-"), async () => {
      const change = (...extra) => model(args("model", "--model", "both", "--effort", "high", "--no-fast", "--ultracode", ...extra), "model");
      const preview = await change("--dry-run");
      assert.equal(preview.dryRun, true);
      const updated = await change();
      assert.deepEqual(updated.modelSelection, preview.modelSelection);
      assert.deepEqual(updated.modelSelection.options, [{ id: "effort", value: "high" }, { id: "fastMode", value: false }, { id: "ultracode", value: true }]);
      await assert.rejects(model(args("model", "--model", "ultra-only", "--no-fast"), "model"), /--no-fast/);
      assert.equal(set.mock.callCount(), 2);
    });
  });

  it("preserves off through send and rejects a changed or omitted toggle on retry", async (t) => {
    const backend = findBackend("t3");
    t.mock.method(backend, "connect", async () => ({}));
    const dispatch = t.mock.method(backend.turns, "send", (_, id, text, opts) => {
      if (opts.dryRun) return { dryRun: true };
      opts.beforeDispatch("m1");
      return { messageId: "m1", fast: opts.fast, ultracode: opts.ultracode };
    });
    t.mock.method(backend.turns, "landing", () => ({ landed: "started" }));
    await withHome(tempDir("gd-toggle-send-"), async () => {
      const submit = (...extra) => send(args("send", "--key", "k", "--prompt", "Go", "--force-context", "--despite-request", ...extra));
      assert.equal((await submit("--no-fast", "--dry-run")).dryRun, true);
      assert.equal(readKey(BOT_ID, "k"), null);
      const sent = await submit("--no-fast", "--ultracode");
      assert.deepEqual([sent.fast, sent.ultracode], [false, true]);
      assert.equal((await submit("--ultracode", "--no-fast")).replayed, true);
      for (const flags of [["--ultracode"], ["--no-fast"], ["--no-fast", "--no-ultracode"], ["--fast", "--ultracode"]]) {
        await assert.rejects(submit(...flags), (e) => e.code === "command-key-reused");
      }
      assert.equal(dispatch.mock.callCount(), 2);
    });
  });
});
