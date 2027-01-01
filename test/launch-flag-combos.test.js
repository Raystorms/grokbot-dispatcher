// Flag combinations leads lost calls to, made to work (or refused naming what works): next --attach and --pr,
// settle of several threads, threads --active / --compact, the reviewer a machine can run (pick --role review) and the
// review loop a code-writing launch appends (launch --review).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CAPABILITIES, registerBackend } from "../lib/backend/index.js";
import { run as runLaunch } from "../lib/cli/commands/launch.js";
import { run as runNext } from "../lib/cli/commands/next.js";
import { run as runSettle, validateArgs as settleArgs } from "../lib/cli/commands/settle.js";
import { compactThread, isActiveThread, run as runThreads } from "../lib/cli/commands/threads.js";
import { parseArgv } from "../lib/cli/parse-args.js";
import { runCommand } from "../lib/cli/run-command.js";
import { captureFailures, CommandFailure } from "../lib/cli/output.js";
import { parsedForHeld } from "../lib/watcher/held-launch-watch.js";
import { pickCandidate, pickReviewer } from "../lib/usage/pick.js";
import { parseReviewFlag, reviewInstruction, reviewPickCommand, reviewWanted, withReviewLoop } from "../lib/usage/review.js";
import { setBotName } from "../lib/state/bots.js";
import { upsertThread } from "../lib/state/thread-store.js";
import { runCliSync, withHome } from "./cli-env.js";
import { tempHome } from "./helpers/temp.js";
import { BOT_ID, OTHER_THREAD_ID, PROJECT_UUID, THREAD_ID } from "./fixtures.js";

const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const inHours = (h) => new Date(NOW + h * 3_600_000).toISOString();

/** A usage account as the T3 backend reads it from a provider cache. */
function account(instanceId, windows, extra = {}) {
  return { instanceId, driver: instanceId, authStatus: "authenticated", limitsAvailable: true, limitsNotice: null, windows, ...extra };
}
const win = (id, remainingPercent, resetsAt) => ({ id, label: id, kind: "x", usedPercent: 100 - remainingPercent, remainingPercent, resetsAt });
const claude = (extra) => account("claudeAgent", [win("five_hour", 80, inHours(2)), win("seven_day", 70, inHours(80))], extra);
const codex = (extra) => account("codex", [win("primary", 90, inHours(2)), win("secondary", 95, inHours(80))], extra);
const antigravity = (extra) => account("antigravity", [win("gemini-5h", 90, inHours(2)), win("gemini-weekly", 95, inHours(80))], extra);

/** A home with a data folder. */
const makeHome = () => tempHome("gd-combos-");

/** A stand-in backend `fake` (ids `fake_…`) that records each call; `groups` answer them. */
function fakeBackend(groups = {}) {
  const calls = [];
  const record = (group, m) => async (session, ...args) => {
    calls.push({ group, m, args });
    return groups[group]?.[m]?.(...args) ?? {};
  };
  const backend = { name: "fake", connect: async () => ({}) };
  for (const group of ["threads", "turns", "models", "organize"]) {
    backend[group] = Object.fromEntries(CAPABILITIES[group].map((m) => [m, record(group, m)]));
  }
  backend.threads.owns = (_session, id) => String(id).startsWith("fake_");
  backend.threads.resolveId = async (_session, raw) => (String(raw).startsWith("fake_") ? raw : `fake_${raw}`);
  return { backend, calls };
}

describe("pick --role review takes only what this machine can run", () => {
  it("skips an instance with no provider cache here, a disabled, uninstalled or signed-out one", () => {
    for (const [codexAccount, reason] of [
      [null, /codex\/gpt-6.2-sol \(not set up on this machine\)/],
      [codex({ enabled: false }), /disabled on this machine/],
      [codex({ installed: false }), /not installed on this machine/],
      [codex({ authStatus: "unauthenticated" }), /signed out on this machine \(unauthenticated\)/],
    ]) {
      // Codex has the most slack, so it would win were it usable; Antigravity is not set up here either.
      const accounts = [claude(), ...(codexAccount ? [codexAccount] : [])];
      const picked = pickCandidate({ role: "review", settings: {}, accounts, nowMs: NOW });
      assert.deepEqual([picked.instance, picked.model, picked.reviewMethod], ["claudeAgent", "opus", "/code-review"]);
      assert.ok(picked.dropped.some((d) => d.instance === "codex" && reason.test(`${d.instance}/${d.model} (${d.reason})`)), JSON.stringify(picked.dropped));
      assert.ok(picked.dropped.some((d) => d.instance === "antigravity" && /not set up on this machine/.test(d.reason)));
    }
    // All three usable: the usual pick by slack, unchanged.
    const all = pickCandidate({ role: "review", settings: {}, accounts: [claude(), codex(), antigravity()], nowMs: NOW });
    assert.equal(all.instance, "codex");
  });

  it("with no candidate usable here, the thread reviews its own work with /code-review", () => {
    const picked = pickCandidate({ role: "review", settings: {}, accounts: [codex({ enabled: false })], nowMs: NOW });
    assert.equal(picked.selfReview, true);
    assert.deepEqual([picked.instance, picked.model, picked.reviewMethod], [null, null, "/code-review"]);
    assert.match(picked.reason, /no role "review" candidate can run on this machine .*: the thread reviews its own work with \/code-review/);
  });

  it("with no usage read at all, a difficulty pick still falls back to its first candidate", () => {
    // resolveAutoPick passes accountsComplete: false when no account was read (nothing taken as missing then).
    const picked = pickCandidate({ difficulty: 3, accounts: [], accountsComplete: false, nowMs: NOW });
    assert.equal(picked.fallback, true);
    assert.equal(picked.instance, "claudeAgent");
  });
});

describe("the review loop", () => {
  it("--review is auto or off; left out, a launch in a worktree or on a branch gets it", () => {
    assert.equal(parseReviewFlag(undefined), null);
    assert.equal(parseReviewFlag("AUTO"), "auto");
    assert.throws(() => parseReviewFlag("codex"), /Invalid --review "codex" \(auto or off\)/);
    assert.equal(reviewWanted(null, { values: {}, flags: { worktree: true } }), true);
    assert.equal(reviewWanted(null, { values: { branch: "fix" }, flags: { local: true } }), true);
    assert.equal(reviewWanted(null, { values: {}, flags: { local: true } }), false, "a question in the project checkout");
    assert.equal(reviewWanted("off", { values: {}, flags: { worktree: true } }), false);
    assert.equal(reviewWanted("auto", { values: {}, flags: { local: true } }), true);
  });

  it("has the thread pick its reviewer before every round (not frozen at launch), and every step up to PR ready without a merge", () => {
    const text = reviewInstruction();
    assert.match(text, /Create the PR/);
    assert.match(text, /Right before each review round, pick the reviewer: run `node "[^"]+grokbot-dispatcher\.mjs" pick --role review --force --compact`/);
    assert.match(text, /as its `reviewWith` says \(usage changes during a run, so pick again every round\)/);
    assert.match(text, /at most 2 rounds/);
    assert.doesNotMatch(withReviewLoop("Fix it."), /\/simplify/);
    assert.match(text, /Stop early when a round flags only low-severity issues: fix those and don't review again/);
    assert.match(text, /right before calling the PR ready, run the full test suite once on the final commit and report the commit sha, the pass\/fail counts, and which failures are shared with main/);
    assert.match(text, /5\. Stop at "PR ready, review clean"/);
    assert.match(text, /Never merge the PR/);
    // In a repository with a verification policy, the final test run is what that policy says.
    const byPolicy = reviewInstruction({ verifyPolicy: true });
    assert.match(byPolicy, /right before calling the PR ready, run `node ".*grokbot-dispatcher\.mjs" verify --full` once on the final commit .* and report the commit sha/);
    assert.doesNotMatch(byPolicy, /run the full test suite once/);
    assert.match(byPolicy, /at most 2 rounds/);
    assert.doesNotMatch(byPolicy, /\/simplify/);
    assert.equal(withReviewLoop("Fix it.").startsWith("Fix it.\n\nWhen the code is done"), true);
  });

  it("the pick command is this install's CLI in the OS's own path form, runnable from any shell", () => {
    assert.equal(reviewPickCommand({ bin: "C:/Users/me/grokbot-dispatcher/bin/grokbot-dispatcher.mjs", platform: "win32" }), 'node "C:\\Users\\me\\grokbot-dispatcher\\bin\\grokbot-dispatcher.mjs" pick --role review --force --compact');
    assert.equal(reviewPickCommand({ bin: "/Users/me/grokbot-dispatcher/bin/grokbot-dispatcher.mjs", platform: "darwin" }), 'node "/Users/me/grokbot-dispatcher/bin/grokbot-dispatcher.mjs" pick --role review --force --compact');
  });

  it("pickReviewer never fails: usage it can't read falls back to the thread's own /code-review", async () => {
    const reviewer = await pickReviewer(null, { resolve: async () => Promise.reject(new Error("usage unreadable")) });
    assert.equal(reviewer.selfReview, true);
    assert.match(reviewer.reason, /usage unreadable/);
    const picked = await pickReviewer(null, { readUsage: async () => ({ accounts: [claude()] }), readLoad: async () => null, now: () => NOW });
    assert.deepEqual([picked.instance, picked.model, picked.reviewMethod], ["claudeAgent", "opus", "/code-review"]);
    assert.match(picked.reviewWith, /instance claudeAgent, model opus, with \/code-review/);
    // A candidate configured without a method gets an explicit review prompt, never Claude's /code-review elsewhere.
    const bare = await pickReviewer(null, { resolve: async () => ({ role: "review", instance: "codex", model: "gpt-x", reason: "r" }) });
    assert.equal(bare.reviewMethod, undefined);
    assert.match(bare.reviewWith, /instance codex, model gpt-x, with an explicit review prompt/);
  });

  it("a held launch keeps --review for when it starts", () => {
    const parsed = parsedForHeld({ id: "h1", bot: BOT_ID, title: "t", prompt: "p", launchArgs: { review: "off", worktree: true, repoPath: "/Users/me/app" } });
    assert.equal(parsed.values.review, "off");
  });
});

describe("launch --review (stand-in backend)", () => {
  const fake = fakeBackend({
    models: { validate: ({ model }) => ({ modelSelection: { instanceId: "inst", model }, warnings: [] }) },
    turns: { launch: () => ({ threadId: "fake_new", projectId: "p", messageId: "m1", branch: "fix", attachments: [], resumed: false, workspaceStrategy: "local" }) },
  });
  let unregister;
  before(() => {
    unregister = registerBackend(fake.backend);
  });
  after(() => unregister());

  const launchWith = (values = {}, flags = {}) =>
    withHome(makeHome(), async () => {
      process.env.GROKBOT_DISPATCHER_BACKEND = "fake";
      setBotName(BOT_ID, "CoreBot");
      fake.calls.length = 0;
      const out = await runLaunch(
        { values: { bot: BOT_ID, project: "p", instance: "inst", model: "m", title: "Fix", prompt: "Fix the bug.", ...values }, flags, lists: {} },
        "launch",
        { resolveReviewer: async () => ({ role: "review", instance: "claudeAgent", model: "opus", reviewMethod: "/code-review", reason: "claudeAgent/opus: most slack" }) },
      );
      return { out, sent: fake.calls.find((c) => c.m === "launch").args[0].prompt };
    });

  it("a code-writing launch appends the loop with this machine's reviewer and says which in its output", async () => {
    const { out, sent } = await launchWith({ branch: "fix" }, { local: true });
    assert.deepEqual([out.review.instance, out.review.model, out.review.reviewMethod, out.review.reason], ["claudeAgent", "opus", "/code-review", "claudeAgent/opus: most slack"]);
    assert.match(out.review.reviewWith, /instance claudeAgent, model opus/);
    assert.ok(sent.startsWith("Fix the bug.\n\nWhen the code is done, finish with this review loop:"), sent);
    assert.match(sent, /pick --role review --force --compact/);
  });

  it("--review off, or a launch that writes no code, sends the prompt as given", async () => {
    for (const [values, flags] of [[{ branch: "fix", review: "off" }, { local: true }], [{}, { local: true }]]) {
      const { out, sent } = await launchWith(values, flags);
      assert.equal(sent, "Fix the bug.");
      assert.equal(out.review, undefined);
    }
    const asked = await launchWith({ review: "auto" }, { local: true });
    assert.match(asked.sent, /review loop/);
  });

  it("a bad --review is refused before anything is sent", async () => {
    await assert.rejects(launchWith({ review: "maybe" }, { local: true }), /Invalid --review "maybe"/);
  });
});

describe("next: --attach and --pr", () => {
  const WT = "/Users/me/dev/app-wt-CoreBot-1";
  const record = { bot: BOT_ID, threadId: THREAD_ID, backend: "t3", projectId: PROJECT_UUID, instanceId: "codex", model: "gpt-5", worktreePath: WT, branch: "pr-7", state: "active" };
  const deps = (order, launches) => ({
    resolveThread: async () => ({ threadId: THREAD_ID }),
    getThread: (id) => (id === THREAD_ID ? record : null),
    selectedBackend: "t3",
    existsSync: () => true,
    organizeThread: async ({ thread, action }) => (order.push(`${action} ${thread}`), { threadId: thread, action }),
    launch: async (parsed) => (order.push("launch"), launches.push(parsed), { ok: true, threadId: OTHER_THREAD_ID }),
    checkPullRequest: (repo, pr) => {
      order.push(`check #${pr} in ${repo}`);
      if (pr === 404) throw Object.assign(new Error("Pull request #404 was not found on origin."), { code: "pr-not-found" });
      return { number: pr, sha: "a".repeat(40), from: "origin" };
    },
  });
  const values = (o) => ({ bot: BOT_ID, thread: THREAD_ID, title: "Next", prompt: "Go on", ...o });

  it("runCommand lets --attach through to next (it was refused as launch and send only)", async () => {
    let got = null;
    const parsed = parseArgv(["next", "--bot", BOT_ID, "--thread", "f00dcafe", "--attach", "/Users/me/shot.png"]);
    await runCommand(parsed, { commands: { next: async (p) => ((got = p.lists.attach), { ok: true }) }, ensureThreadStore: () => {} });
    assert.deepEqual(got, ["/Users/me/shot.png"]);
    await assert.rejects(
      captureFailures(() => runCommand(parseArgv(["read", "--bot", BOT_ID, "--attach", "/Users/me/shot.png"]), { commands: { read: async () => ({}) } })),
      (e) => e instanceof CommandFailure && /--attach works with launch, next and send only/.test(e.message),
    );
  });

  it("next passes --attach on to the launch", async () => {
    const order = [];
    const launches = [];
    await runNext({ values: values(), flags: {}, lists: { attach: ["/Users/me/shot.png"] } }, "next", deps(order, launches));
    assert.deepEqual(launches[0].lists.attach, ["/Users/me/shot.png"]);
  });

  it("--pr without --branch: launch prepares pr-<n> from the finished thread's repository, settling it first", async () => {
    const order = [];
    const launches = [];
    const out = await runNext({ values: values({ pr: "8" }), flags: {}, lists: {} }, "next", deps(order, launches));
    assert.deepEqual(order, [`check #8 in ${WT}`, `settle ${THREAD_ID}`, "launch"], "the PR is checked before anything is settled");
    const l = launches[0];
    assert.deepEqual([l.values["repo-path"], l.values.pr, l.values["worktree-path"], l.flags.worktree], [WT, "8", undefined, true]);
    assert.deepEqual(out.reused, { from: WT, branch: "pr-8", newBranch: true, pr: 8 });
  });

  it("--pr of the pull request the finished thread worked on: its branch, brought to the PR's head by launch", async () => {
    const order = [];
    const launches = [];
    const out = await runNext({ values: values({ pr: "#7" }), flags: {}, lists: {} }, "next", deps(order, launches));
    assert.deepEqual(order, [`check #7 in ${WT}`, `settle ${THREAD_ID}`, "launch"], "settled first: launch resumes its worktree");
    assert.equal(launches[0].values["worktree-path"], undefined, "not taken as it is (that refused --pr)");
    assert.deepEqual(out.reused, { from: WT, branch: "pr-7", newBranch: false, pr: 7 });
  });

  it("what launch would refuse only after the settle is refused first, with nothing settled", async () => {
    for (const [extra, lists, error] of [
      [{ pr: "8", base: "main" }, {}, /use only one of --pr or --base/],
      [{ pr: "abc" }, {}, /next --pr requires --pr <number>/],
      [{ pr: "404" }, {}, /Pull request #404 was not found/],
      [{ branch: "feature-2" }, { attach: ["/Users/me/no-such-file.png"] }, /no-such-file\.png/],
    ]) {
      const order = [];
      await assert.rejects(runNext({ values: values(extra), flags: {}, lists }, "next", deps(order, [])), error);
      assert.ok(!order.some((o) => o.startsWith("settle") || o === "launch"), `${JSON.stringify(extra)}: ${order.join(", ")}`);
    }
  });
});

describe("settle several threads in one call", () => {
  it("--thread given several times collects them (for the settle family only); ids after the command too", () => {
    assert.deepEqual(parseArgv(["settle", "--bot", BOT_ID, "--thread", "a", "--thread", "b"]).lists.thread, ["a", "b"]);
    assert.deepEqual(parseArgv(["settle", "--thread", "a"]).values.thread, "a", "once: a plain value, as before");
    assert.equal(parseArgv(["send", "--thread", "a", "--thread", "b"]).values.thread, "b", "other commands unchanged");
    assert.deepEqual(settleArgs(parseArgv(["archive", "--bot", BOT_ID, "a", "b", "a"]), "archive").threads, ["a", "b"]);
    assert.deepEqual(settleArgs(parseArgv(["settle", "--bot", BOT_ID, "a"]), "settle").threads, ["a"]);
  });

  it("settles each, one failing not stopping the rest, and says which", async () => {
    const fake = fakeBackend({
      organize: {
        settle: (id) => {
          if (id === "fake_bad") throw Object.assign(new Error("Thread fake_bad is waiting on an approval"), { code: "provider-session-gone" });
          return { settled: true };
        },
      },
    });
    const unregister = registerBackend(fake.backend);
    try {
      await withHome(makeHome(), async () => {
        for (const id of ["fake_a", "fake_bad", "fake_c"]) upsertThread({ bot: BOT_ID, threadId: id, backend: "fake", title: "CoreBot · x", createdAt: "2026-11-01T00:00:00Z" });
        const out = await runSettle(parseArgv(["settle", "--bot", BOT_ID, "--thread", "fake_a", "--thread", "fake_bad", "--thread", "fake_c"]), "settle");
        assert.equal(out.ok, false);
        assert.deepEqual([out.action, out.done, out.failed], ["settle", 2, 1]);
        assert.deepEqual(out.results.map((r) => [r.thread, r.ok]), [["fake_a", true], ["fake_bad", false], ["fake_c", true]]);
        assert.equal(out.results[1].code, "provider-session-gone");
        assert.deepEqual(fake.calls.filter((c) => c.m === "settle").map((c) => c.args[0]), ["fake_a", "fake_bad", "fake_c"]);
        // One thread: the output it always had.
        const one = await runSettle(parseArgv(["settle", "--bot", BOT_ID, "--thread", "fake_a"]), "settle");
        assert.equal(one.ok, true);
        assert.equal(one.results, undefined);
      });
    } finally {
      unregister();
    }
  });
});

describe("threads --active and --compact", () => {
  it("--active keeps threads neither settled nor archived (live or in the store's Settled)", () => {
    assert.equal(isActiveThread({ settled: false, archived: false, state: "active" }), true);
    assert.equal(isActiveThread({ settled: true }), false);
    assert.equal(isActiveThread({ archived: true }), false);
    assert.equal(isActiveThread({ settled: false, state: "settled" }), false, "reopened by the user: settled for the bot");
  });

  it("--compact gives one short row per thread, its id first", () => {
    const row = compactThread({
      threadId: "fake_1", title: "CoreBot · Old", liveTitle: "CoreBot · Fix", status: "running", branch: "fix", group: "ship",
      worktreePath: "/Users/me/dev/app-wt-CoreBot-1", model: "m", progress: { step: { title: "npm test" }, lastMessage: "…" },
    });
    assert.deepEqual(row, { id: "fake_1", title: "CoreBot · Fix", status: "running", branch: "fix", group: "ship", step: "npm test" });
    assert.deepEqual(Object.keys(row)[0], "id");
  });

  it("threads --bot --active --compact lists the bot's open threads as id rows", async () => {
    const fake = fakeBackend({
      threads: {
        list: () => [
          { id: "fake_1", title: "CoreBot · Open", status: "idle", settled: false, archived: false },
          { id: "fake_2", title: "CoreBot · Done", status: "idle", settled: true, archived: false },
          { id: "fake_3", title: "CoreBot · Gone", status: "idle", settled: false, archived: true },
        ],
      },
    });
    const unregister = registerBackend(fake.backend);
    try {
      await withHome(makeHome(), async () => {
        process.env.GROKBOT_DISPATCHER_BACKEND = "fake";
        for (const id of ["fake_1", "fake_2", "fake_3"]) upsertThread({ bot: BOT_ID, threadId: id, backend: "fake", title: "t", createdAt: "2026-11-01T00:00:00Z" });
        const out = await runThreads({ values: { bot: BOT_ID }, flags: { active: true, compact: true } });
        assert.deepEqual(out.threads, [{ id: "fake_1", title: "CoreBot · Open", status: "idle" }]);
        const all = await runThreads({ values: { bot: BOT_ID }, flags: {} });
        assert.equal(all.threads.length, 3, "without the flags, every thread as before");
        assert.equal(all.threads[0].threadId, "fake_1");
        const everyBot = await runThreads({ values: {}, flags: { active: true, compact: true } });
        assert.deepEqual(everyBot.threads.map((t) => t.id), ["fake_1"]);
      });
    } finally {
      unregister();
    }
  });
});

describe("pick from inside a thread", () => {
  it("a backend that lists only its own account (codex) doesn't make the other instances unusable", () => {
    const picked = pickCandidate({ role: "review", settings: {}, accounts: [codex({ authStatus: "unauthenticated" })], nowMs: NOW, accountsComplete: false });
    assert.equal(picked.selfReview, undefined);
    assert.equal(picked.fallback, true, "no limits data for the others: the usual fallback");
    assert.ok(picked.dropped.some((d) => d.instance === "codex" && /signed out on this machine/.test(d.reason)));
  });

  it("pick --role review --compact: no --bot, short JSON with how to run the review, nothing secret, from a thread's shell", () => {
    const home = makeHome();
    const caches = path.join(home, ".t3", "caches");
    mkdirSync(caches, { recursive: true });
    const cache = (instanceId, extra) =>
      writeFileSync(path.join(caches, `${instanceId}.json`), JSON.stringify({ instanceId, driver: instanceId, auth: { status: "authenticated", email: "alex@example.com" }, ...extra }));
    const later = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
    cache("claudeAgent", { usageLimits: { windows: [{ id: "five_hour", usedPercent: 20, resetsAt: later(2) }, { id: "seven_day", usedPercent: 30, resetsAt: later(80) }] } });
    // Codex is set up but signed out, Antigravity disabled: neither may be the reviewer.
    cache("codex", { auth: { status: "unauthenticated" }, usageLimits: { windows: [{ id: "primary", usedPercent: 1, resetsAt: later(2) }, { id: "secondary", usedPercent: 1, resetsAt: later(80) }] } });
    cache("antigravity", { enabled: false, usageLimits: { windows: [{ id: "gemini-5h", usedPercent: 1, resetsAt: later(2) }, { id: "gemini-weekly", usedPercent: 1, resetsAt: later(80) }] } });
    const r = runCliSync(["pick", "--role", "review", "--force", "--compact"], { home, env: { T3CODE_THREAD_ID: "th_1", GROKBOT_DISPATCHER_THREAD: "th_1" } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(Object.keys(out).sort(), ["instance", "model", "ok", "reason", "reviewMethod", "reviewWith", "role"]);
    assert.deepEqual([out.instance, out.model, out.reviewMethod], ["claudeAgent", "opus", "/code-review"]);
    assert.match(out.reviewWith, /instance claudeAgent, model opus, with \/code-review/);
    assert.doesNotMatch(r.stdout, /example\.com|\.t3|Users/);
  });
});

describe("review round 2 fixes", () => {
  it("settle --thread a b c settles all three, never only the first", () => {
    assert.deepEqual(settleArgs(parseArgv(["settle", "--bot", BOT_ID, "--thread", "a", "b", "c"]), "settle").threads, ["a", "b", "c"]);
  });

  it("an instance named with --instance that can't run here is refused, not swapped for a self-review", () => {
    assert.throws(
      () => pickCandidate({ role: "review", instance: "codex", accounts: [claude(), codex({ authStatus: "unauthenticated" })], nowMs: NOW }),
      (e) => e.code === "no-eligible-candidate" && /Instance "codex" can't review on this machine: signed out/.test(e.message),
    );
  });

  it("no usage accounts read at all is not every instance missing: the usual fallback, not a self-review", async () => {
    const picked = await pickReviewer({ backend: "t3" }, { readUsage: async () => ({ accounts: [] }), readLoad: async () => null, now: () => NOW });
    assert.equal(picked.selfReview, undefined);
    assert.equal(picked.fallback, true);
  });

  it("the loop says what to do when the pick command fails (a backend with no usage)", () => {
    assert.match(reviewInstruction(), /If that command fails, review the diff yourself that round/);
  });

  it("a held launch: no --review given applies the default when it starts; one held before --review existed gets none", () => {
    const held = (launchArgs) => parsedForHeld({ id: "h1", bot: BOT_ID, title: "t", prompt: "p", launchArgs }).values.review;
    assert.equal(held({ worktree: true, reviewDefault: true }), undefined);
    assert.equal(held({ worktree: true }), "off");
    assert.equal(held({ worktree: true, review: "auto" }), "auto");
  });
});

describe("review round 3 fixes", () => {
  const WT = "/Users/me/dev/app-wt-CoreBot-1";
  const record = { bot: BOT_ID, threadId: THREAD_ID, backend: "t3", projectId: PROJECT_UUID, instanceId: "codex", model: "gpt-5", worktreePath: WT, branch: "feature", state: "active" };
  const base = (order, extra = {}) => ({
    resolveThread: async () => ({ threadId: THREAD_ID }),
    getThread: (id) => (id === THREAD_ID ? record : null),
    selectedBackend: "t3",
    existsSync: () => true,
    organizeThread: async ({ thread, action }) => (order.push(`${action} ${thread}`), { threadId: thread, action }),
    launch: async () => (order.push("launch"), { ok: true, threadId: OTHER_THREAD_ID }),
    ...extra,
  });
  const values = (o) => ({ bot: BOT_ID, thread: THREAD_ID, title: "Next", prompt: "Go on", ...o });

  it("next --skip-lfs makes a gone worktree again without LFS content, and records it so", async () => {
    const order = [];
    let asked = null;
    const marks = [];
    await runNext({ values: values(), flags: { "skip-lfs": true }, lists: {} }, "next", base(order, {
      existsSync: () => false,
      ensureThreadWorktree: async (_w, rec, deps) => ((asked = deps.skipLfs), { path: rec.worktreePath, branch: rec.branch, from: "local" }),
      setWorktreeSkipLfs: (bot, p, on) => marks.push([bot, p, on]),
    }));
    assert.equal(asked, true);
    assert.deepEqual(marks, [[BOT_ID, WT, true]]);
  });

  it("next with a bad --review is refused before a new --branch settles anything", async () => {
    const order = [];
    await assert.rejects(runNext({ values: values({ branch: "feature-2", review: "yes" }), flags: {}, lists: {} }, "next", base(order)), /Invalid --review "yes"/);
    assert.deepEqual(order, []);
  });

  it("one thread given twice is one thread: the one-thread output", () => {
    assert.deepEqual(settleArgs(parseArgv(["settle", "--bot", BOT_ID, "--thread", "a", "--thread", "a"]), "settle").threads, ["a"]);
    assert.deepEqual(settleArgs(parseArgv(["settle", "--bot", BOT_ID, "--thread", "a", "a"]), "settle").threads, ["a"]);
  });
});
