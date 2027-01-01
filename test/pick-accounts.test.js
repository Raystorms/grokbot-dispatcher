// Multi-account picking: every account of a provider is a candidate in every tier, each paced on its own; accounts
// this machine can't run, accounts left out in settings and blocked models are never chosen; the old config shape
// still works; `pick --explain` shows the accounts and how each candidate fared.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PICK_BLOCKED, resolvePickConfig } from "../lib/usage/pick-config.js";
import { expandCandidates } from "../lib/usage/pick-accounts.js";
import { checkExplicitLaunchFloor } from "../lib/usage/launch-gate.js";
import { filterWindowsForModel, windowsForModel } from "../lib/usage/windows.js";
import { summarizeProvider } from "../lib/backend/t3/usage.js";
import { pickCandidate } from "../lib/usage/pick.js";
import { run as pickCmd } from "../lib/cli/commands/pick.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const isoIn = (ms) => new Date(NOW + ms).toISOString();
const halfWeek = isoIn(3.5 * DAY_MS);
const soon = isoIn(2 * HOUR_MS);

const win = (id, left, resetsAt) => ({ id, label: id, kind: "x", usedPercent: 100 - left, remainingPercent: left, resetsAt });

/** A usage account as the T3 backend reads it from a provider cache (`driver` is the provider kind). */
function account(instanceId, driver, windows, extra = {}) {
  return { instanceId, driver, email: "alex@example.com", authStatus: "authenticated", limitsAvailable: true, limitsNotice: null, windows, ...extra };
}
const claude = (id, session, weekly, extra) => account(id, "claudeAgent", [win("five_hour", session, soon), win("seven_day", weekly, halfWeek)], extra);
const codex = (session, weekly, extra) => account("codex", "codex", [win("primary", session, soon), win("secondary", weekly, halfWeek)], extra);

const pick = (opts) => pickCandidate({ nowMs: NOW, ...opts });

describe("pick: several accounts of one provider", () => {
  it("a second Claude account is a candidate in every tier and the review role without being listed there", () => {
    const accounts = [claude("claudeAgent", 80, 50), claude("claude-work", 80, 60), codex(80, 50)];
    for (const difficulty of [1, 2, 3, 4, 5]) {
      const { explain } = pick({ difficulty, accounts, explain: true });
      const instances = explain.candidates.map((c) => c.instance);
      assert.ok(instances.includes("claudeAgent") && instances.includes("claude-work"), `difficulty ${difficulty}: ${instances}`);
    }
    const review = pick({ role: "review", accounts, explain: true });
    assert.ok(review.explain.candidates.some((c) => c.instance === "claude-work" && c.model === "opus"));
    // Each account is paced on its own: the second one has 10 points more weekly slack and wins difficulty 5.
    const d5 = pick({ difficulty: 5, accounts });
    assert.deepEqual([d5.instance, d5.model, d5.effort], ["claude-work", "opus", "xhigh"]);
    assert.equal(d5.pace.slack, 10);
  });

  it("an account under its 5-hour floor is skipped for the other one; both under it is held, as one was", () => {
    // The default account has far more weekly slack but only 5% of its 5-hour window left.
    const accounts = [claude("claudeAgent", 5, 95), claude("claude-work", 60, 55)];
    const d4 = pick({ difficulty: 4, accounts });
    assert.equal(d4.instance, "claude-work");
    assert.ok(d4.dropped.some((d) => d.instance === "claudeAgent" && /session 5% below 15% floor/.test(d.reason)));

    const bothLow = [claude("claudeAgent", 5, 95), claude("claude-work", 8, 55)];
    assert.throws(
      () => pick({ difficulty: 4, accounts: bothLow }),
      (e) => e.code === "no-eligible-candidate" && e.details.belowFloor.map((b) => b.instance).sort().join() === "claude-work,claudeAgent" && /^Wait for a window to reset .*add --force to pick the best one under its floor\.$/.test(e.hint),
    );
    // A weekly floor per account: the one with the weekly window used up has the least slack and loses.
    const weeklyOut = [claude("claudeAgent", 90, 0), claude("claude-work", 90, 40)];
    assert.equal(pick({ difficulty: 5, accounts: weeklyOut }).instance, "claude-work");
  });

  it("near-equal pace load-balances across the accounts by threads running on each", () => {
    const accounts = [claude("claudeAgent", 80, 55), claude("claude-work", 80, 53)];
    const busy = pick({ difficulty: 5, accounts, workingThreads: { claudeAgent: 3, "claude-work": 0 } });
    assert.equal(busy.instance, "claude-work");
    assert.equal(busy.tieBreak, "load");
  });

  it("an account not signed in on this machine is never picked, for a coding pick or a review", () => {
    const accounts = [claude("claudeAgent", 60, 40), claude("claude-work", 90, 90, { authStatus: "unauthenticated" })];
    for (const opts of [{ difficulty: 5 }, { role: "review" }]) {
      const picked = pick({ ...opts, accounts });
      assert.equal(picked.instance, "claudeAgent", JSON.stringify(opts));
      assert.ok(picked.dropped.some((d) => d.instance === "claude-work" && /signed out on this machine \(unauthenticated\)/.test(d.reason)));
    }
    // A coding pick with only a signed-out account fails rather than launching on it.
    assert.throws(
      () => pick({ difficulty: 5, accounts: [claude("claudeAgent", 90, 90, { authStatus: "expired" })] }),
      (e) => e.code === "no-eligible-candidate" && /signed out on this machine/.test(e.message),
    );
  });

  it("a tier's instance missing here is covered by another account of its provider", () => {
    const picked = pick({ difficulty: 2, accounts: [claude("claude-work", 70, 60)] });
    assert.deepEqual([picked.instance, picked.model], ["claude-work", "opus"]);
    assert.equal(picked.dropped.some((d) => d.instance === "claudeAgent"), false, "no account for the configured slot: nothing to drop");
    // --instance narrows to one account.
    const only = pick({ difficulty: 5, accounts: [claude("claudeAgent", 80, 90), claude("claude-work", 80, 50)], instance: "claude-work" });
    assert.equal(only.instance, "claude-work");
  });

  it("pick.accounts names the provider of an account whose usage doesn't, and leaves an account out", () => {
    const noDriver = { ...claude("second", 80, 90), driver: undefined };
    const settings = { pick: { accounts: { second: { provider: "claudeAgent" } } } };
    assert.equal(pick({ difficulty: 5, accounts: [claude("claudeAgent", 80, 50), noDriver], settings }).instance, "second");
    const off = { pick: { accounts: { "claude-work": { enabled: false } } } };
    const picked = pick({ difficulty: 5, accounts: [claude("claudeAgent", 80, 50), claude("claude-work", 80, 90)], settings: off });
    assert.equal(picked.instance, "claudeAgent");
    assert.ok(picked.dropped.some((d) => d.instance === "claude-work" && /left out in settings/.test(d.reason)));
  });
});

describe("pick: which accounts a provider's candidate reaches", () => {
  it("compares providers one way: pick.accounts may name Claude as `claude` or in any case", () => {
    for (const provider of ["claude", "claudeagent", "ClaudeAgent"]) {
      const second = { ...claude("second", 80, 90), driver: undefined };
      const picked = pick({ difficulty: 5, accounts: [claude("claudeAgent", 80, 50), second], settings: { pick: { accounts: { second: { provider } } } } });
      assert.equal(picked.instance, "second", provider);
    }
  });

  it("copies a candidate onto another account only when that account offers the model, as its usage lists it", () => {
    const opus = ["claude-opus-5-5", "opus"];
    const sonnet = ["claude-sonnet-5-5", "sonnet"];
    const main = claude("claudeAgent", 80, 50, { models: [opus, sonnet] });
    const work = claude("claude-work", 80, 90, { models: [sonnet] });
    const picked = pick({ difficulty: 5, accounts: [main, work] });
    assert.equal(picked.instance, "claudeAgent");
    assert.ok(picked.dropped.some((d) => d.instance === "claude-work" && d.model === "opus" && d.reason === "model not offered on this account"));
    const sonnetTier = { pick: { difficulties: { "1": [{ instance: "claudeAgent", model: "sonnet", sessionWindowId: "five_hour", weeklyWindowId: "seven_day" }] } } };
    assert.equal(pick({ difficulty: 1, accounts: [main, work], settings: sonnetTier }).instance, "claude-work", "it does offer sonnet");
    // A name the source account's list doesn't resolve either says nothing: the copy is kept.
    const bare = claude("claudeAgent", 80, 50, { models: [["claude-opus-5-5"]] });
    const workBare = claude("claude-work", 80, 90, { models: [["claude-opus-5-5"]] });
    assert.equal(pick({ difficulty: 5, accounts: [bare, workBare] }).instance, "claude-work");
  });

  it("T3's usage lists each instance's models as id groups: id, slug and aliases", () => {
    const summary = summarizeProvider({ driver: "claudeAgent", models: [{ slug: "claude-opus-5-5", aliases: ["Opus"] }, { id: "claude-fable-5", aliases: null }] }, "claudeAgent");
    assert.deepEqual(summary.models, [["claude-opus-5-5", "opus"], ["claude-fable-5"]]);
    assert.equal(summarizeProvider({ driver: "codex", models: [] }, "codex").models, undefined);
  });

  it("a list naming two accounts of one provider is taken as written: nothing copied between them", () => {
    const settings = {
      pick: {
        roles: {
          review: [
            { instance: "claudeAgent", model: "opus", sessionWindowId: "five_hour", weeklyWindowId: "seven_day" },
            { instance: "claude-work", model: "sonnet", effort: "low", sessionWindowId: "w5", weeklyWindowId: "w7" },
          ],
        },
      },
    };
    const accounts = [claude("claudeAgent", 80, 50), account("claude-work", "claudeAgent", [win("w5", 80, soon), win("w7", 90, halfWeek)])];
    const { explain } = pick({ role: "review", accounts, settings, explain: true });
    assert.deepEqual(explain.candidates.map((c) => `${c.instance}/${c.model}`), ["claudeAgent/opus", "claude-work/sonnet"]);
  });

  it("an account whose auth check failed (error) is a coding pick's last resort, not dropped; a review still skips it", () => {
    const probeFailed = claude("claudeAgent", 80, 50, { authStatus: "error" });
    const coding = pick({ difficulty: 5, accounts: [probeFailed] });
    assert.deepEqual([coding.instance, coding.fallback], ["claudeAgent", true]);
    assert.match(coding.reason, /auth check failed/);
    assert.equal(pick({ role: "review", accounts: [probeFailed] }).selfReview, true);
  });

  it("an explicit accountsComplete is taken as given, even with no accounts", () => {
    const review = pick({ role: "review", accounts: [], accountsComplete: true });
    assert.equal(review.selfReview, true);
  });
});

describe("pick: blocked models", () => {
  it("takes a single pick.blocked entry as a list of one", () => {
    assert.deepEqual(resolvePickConfig({ pick: { blocked: "gpt-6.2-sol" } }).blocked, [{ model: "gpt-6.2-sol" }]);
  });

  it("never picks a model in pick.blocked, however much slack it has", () => {
    const accounts = [claude("claudeAgent", 90, 95), account("antigravity", "antigravity", [win("gemini-5h", 50, soon), win("gemini-weekly", 51, halfWeek)])];
    const picked = pick({ difficulty: 5, accounts, settings: { pick: { blocked: ["opus"] } } });
    assert.deepEqual([picked.instance, picked.model], ["antigravity", "gemini-4-neon"]);
    assert.ok(picked.dropped.some((d) => d.instance === "claudeAgent" && d.model === "opus" && /blocked/.test(d.reason)));
    // Blocked everywhere it could run: no pick, not a fallback to it.
    assert.throws(
      () => pick({ difficulty: 5, accounts: [accounts[0]], settings: { pick: { blocked: ["opus"] } } }),
      (e) => e.code === "no-eligible-candidate" && /^No account here can run it .*pick --difficulty 5 --explain/.test(e.hint),
    );
    // A review falls back to the thread's own review rather than a blocked model.
    const review = pick({ role: "review", accounts: [accounts[0]], settings: { pick: { blocked: ["opus"] } } });
    assert.equal(review.selfReview, true);
  });

  it("blocks a model by any id the account knows it by", () => {
    const main = claude("claudeAgent", 80, 90, { models: [["claude-opus-5-5", "opus"]] });
    const ag = account("antigravity", "antigravity", [win("gemini-5h", 50, soon), win("gemini-weekly", 30, halfWeek)]);
    const settings = { pick: { blocked: [{ model: "claude-opus-5-5", provider: "claudeAgent" }] } };
    const blocked = pick({ difficulty: 5, accounts: [main, claude("claude-work", 80, 90), ag], settings });
    assert.equal(blocked.instance, "antigravity", "opus is blocked on both Claude accounts, the copy by its source's ids");
    assert.equal(blocked.dropped.filter((d) => d.model === "opus" && /blocked/.test(d.reason)).length, 2);
  });

  it("an entry can block a model on one provider or one account only", () => {
    const accounts = [claude("claudeAgent", 80, 90), claude("claude-work", 80, 60)];
    const oneAccount = pick({ difficulty: 5, accounts, settings: { pick: { blocked: [{ model: "opus", instance: "claudeAgent" }] } } });
    assert.equal(oneAccount.instance, "claude-work");
    const otherProvider = pick({ difficulty: 5, accounts, settings: { pick: { blocked: [{ model: "opus", provider: "codex" }] } } });
    assert.equal(otherProvider.instance, "claudeAgent");
  });

  it("the defaults block gemini-4-hydrogen and Antigravity Opus, even in a tier that lists them; settings replace them", () => {
    assert.deepEqual(DEFAULT_PICK_BLOCKED, [
      { model: "gemini-4-hydrogen" },
      { provider: "antigravity", model: "claude-opus-5-5" },
      { provider: "antigravity", model: "claude-opus-5-6" },
      { provider: "antigravity", model: "opus" },
    ]);
    const ag = account("antigravity", "antigravity", [win("3p-5h", 90, soon), win("3p-weekly", 99, halfWeek), win("gemini-5h", 90, soon), win("gemini-weekly", 98, halfWeek)]);
    const settings = {
      pick: {
        difficulties: {
          "1": [
            { instance: "antigravity", model: "claude-opus-5-5", sessionWindowId: "3p-5h", weeklyWindowId: "3p-weekly" },
            { instance: "antigravity", model: "claude-opus-5-6", sessionWindowId: "3p-5h", weeklyWindowId: "3p-weekly" },
            { instance: "antigravity", model: "opus", sessionWindowId: "3p-5h", weeklyWindowId: "3p-weekly" },
            { instance: "antigravity", model: "gemini-4-hydrogen", sessionWindowId: "gemini-5h", weeklyWindowId: "gemini-weekly" },
            { instance: "claudeAgent", model: "sonnet", sessionWindowId: "five_hour", weeklyWindowId: "seven_day" },
            { instance: "claudeAgent", model: "opus", sessionWindowId: "five_hour", weeklyWindowId: "seven_day" },
          ],
        },
      },
    };
    const accounts = [ag, claude("claudeAgent", 80, 40)];
    const picked = pick({ difficulty: 1, accounts, settings });
    assert.deepEqual([picked.instance, picked.model], ["claudeAgent", "sonnet"]);
    assert.equal(picked.dropped.filter((d) => /blocked/.test(d.reason)).length, 4);
    // pick.blocked replaces the default list, as every other pick setting does: here it blocks only Sonnet.
    const replaced = pick({ difficulty: 1, accounts, settings: { pick: { ...settings.pick, blocked: ["sonnet"] } } });
    assert.deepEqual([replaced.instance, replaced.model], ["antigravity", "claude-opus-5-5"]);
    // An empty list blocks nothing.
    assert.deepEqual(resolvePickConfig({ pick: { blocked: [] } }).blocked, []);
  });

  it("drops blocked entries that aren't plain ids", () => {
    const cfg = resolvePickConfig({ pick: { blocked: ["opus\nx", "a@example.com", { model: "ok-model", provider: "bad provider" }, 7, "fine-model"] } });
    assert.deepEqual(cfg.blocked, [{ model: "fine-model" }]);
    assert.deepEqual(resolvePickConfig({ pick: {} }).blocked, DEFAULT_PICK_BLOCKED, "no pick.blocked: the defaults");
  });
});

describe("pick: the old single-account config shape", () => {
  it("settings without accounts or blocked resolve as before, and a hand-listed second account is kept once", () => {
    const cfg = resolvePickConfig({ pick: { floors: { default: 20 }, tiers: { "5": [{ instance: "claudeAgent", model: "opus", sessionWindowId: "five_hour", weeklyWindowId: "seven_day" }] } } });
    assert.equal(cfg.floors.default, 20);
    assert.deepEqual(cfg.accounts, {});
    assert.deepEqual(cfg.difficulties["5"].map((c) => c.instance), ["claudeAgent"]);

    // The old way to add a second account: listed by hand in a tier. It still runs, and is not counted twice.
    const handListed = {
      pick: {
        difficulties: {
          "5": [
            { instance: "claudeAgent", model: "opus", effort: "xhigh", sessionWindowId: "five_hour", weeklyWindowId: "seven_day" },
            { instance: "claude-work", model: "opus", effort: "xhigh", sessionWindowId: "five_hour", weeklyWindowId: "seven_day" },
          ],
        },
      },
    };
    const accounts = [claude("claudeAgent", 80, 50), claude("claude-work", 80, 70)];
    const picked = pick({ difficulty: 5, accounts, settings: handListed, explain: true });
    assert.equal(picked.instance, "claude-work");
    assert.deepEqual(picked.explain.candidates.map((c) => c.instance), ["claudeAgent", "claude-work"]);
  });

  it("a hand-listed entry keeps its own windows and review method over the copy another candidate made for it", () => {
    const settings = {
      pick: {
        roles: {
          review: [
            { instance: "claudeAgent", model: "opus", sessionWindowId: "five_hour", weeklyWindowId: "seven_day", reviewMethod: "/code-review" },
            { instance: "claude-team", model: "opus", sessionWindowId: "five_hour", weeklyWindowId: "seven_day_opus", reviewMethod: "explicit review prompt" },
          ],
        },
      },
    };
    const team = account("claude-team", "claudeAgent", [win("five_hour", 80, soon), win("seven_day", 10, halfWeek), win("seven_day_opus", 90, halfWeek)]);
    const picked = pick({ role: "review", accounts: [claude("claudeAgent", 80, 50), team], settings, explain: true });
    assert.deepEqual([picked.instance, picked.reviewMethod, picked.pace.weeklyWindowId], ["claude-team", "explicit review prompt", "seven_day_opus"]);
    assert.equal(picked.explain.candidates.length, 2);
  });

  it("--instance naming the tier's slot when only another account of it is here is refused with why, as before", () => {
    assert.throws(
      () => pick({ difficulty: 3, accounts: [claude("claude-work", 80, 80)], instance: "claudeAgent" }),
      (e) => e.code === "no-eligible-candidate" && /claudeAgent\/opus \(not set up on this machine\)/.test(e.message),
    );
    assert.throws(
      () => pick({ role: "review", accounts: [claude("claude-work", 80, 80)], instance: "claudeAgent" }),
      (e) => e.code === "no-eligible-candidate" && /can't review on this machine: not set up/.test(e.message),
    );
  });

  it("one account per provider picks exactly as before", () => {
    const accounts = [claude("claudeAgent", 60, 55), codex(60, 40), account("antigravity", "antigravity", [win("gemini-5h", 60, soon), win("gemini-weekly", 80, halfWeek)])];
    const picked = pick({ role: "review", accounts });
    assert.deepEqual([picked.instance, picked.model, picked.effort, picked.reviewMethod], ["antigravity", "gemini-4-neon", "medium", "explicit review prompt"]);
    assert.equal(picked.explain, undefined, "explain only when asked");
  });

  it("expands nothing when usage lists no account of a provider (a backend that reads only its own)", () => {
    const entries = expandCandidates([{ instance: "claudeAgent", model: "opus" }, { instance: "codex", model: "gpt-6.2-sol" }], [codex(50, 50)]);
    assert.deepEqual(entries.map((e) => [e.candidate.instance, e.account?.instanceId ?? null]), [["claudeAgent", null], ["codex", "codex"]]);
  });
});

describe("usage windows of a second account", () => {
  it("map by the account's provider, so the floor and the low-usage pause judge the right windows", () => {
    assert.equal(windowsForModel("claude-work", "opus"), null, "an unknown instance alone maps to nothing, as before");
    assert.deepEqual(windowsForModel("claude-work", "opus", null, "claudeAgent").windowIds, ["five_hour", "seven_day"]);
    assert.deepEqual(windowsForModel("claude-work", "opus", null, "claude").windowIds, ["five_hour", "seven_day"], "a wake usage block's provider key");
    assert.deepEqual(windowsForModel("ag-2", "gemini-4-neon", null, "antigravity").windowIds, ["gemini-5h", "gemini-weekly"]);
    assert.deepEqual(windowsForModel("second", "opus", resolvePickConfig({ pick: { accounts: { second: { provider: "claudeAgent" } } } })).windowIds, ["five_hour", "seven_day"]);
    const ag2 = [win("gemini-5h", 50, soon), win("3p-5h", 2, soon), win("gemini-weekly", 50, halfWeek)];
    assert.deepEqual(filterWindowsForModel(ag2, { instanceId: "ag-2", model: "gemini-4-neon", provider: "antigravity" }).map((w) => w.id), ["gemini-5h", "gemini-weekly"]);
    const codex2 = [win("pro:primary", 50, soon), win("pro:secondary", 50, halfWeek)];
    assert.equal(filterWindowsForModel(codex2, { instanceId: "codex-2", model: "gpt-6.2-sol", provider: "codex" }).length, 2);
  });

  it("an explicit launch on a second Claude account holds on its own 5-hour window with --min-session", () => {
    const accounts = [claude("claude-work", 10, 80)];
    const check = checkExplicitLaunchFloor({ accounts, instanceId: "claude-work", model: "opus", minSession: 20, nowMs: NOW });
    assert.equal(check.ok, false);
    assert.deepEqual(check.blockedBy.map((b) => [b.windowId, b.floor]), [["five_hour", 20]]);
  });
});

describe("pick --explain", () => {
  it("lists each account with its provider, whether it can be used and its windows, and each candidate's pacing, nothing secret", async () => {
    const out = await pickCmd({ values: { difficulty: "5" }, flags: { explain: true, compact: true } }, "pick", {
      now: () => NOW,
      readUsage: async () => ({ accounts: [claude("claudeAgent", 80, 50), claude("claude-work", 80, 70), claude("claude-old", 80, 90, { authStatus: "logged_out" })] }),
      readWorkingThreads: async () => ({ "claude-work": 1 }),
    });
    assert.equal(out.instance, "claude-work");
    const { accounts, candidates } = out.explain;
    assert.deepEqual(
      accounts.map((a) => [a.instance, a.provider, a.usable]),
      [["claudeAgent", "claudeAgent", true], ["claude-work", "claudeAgent", true], ["claude-old", "claudeAgent", false]],
    );
    assert.match(accounts[2].reason, /signed out/);
    assert.deepEqual(accounts[1].windows.map((w) => [w.id, w.left]), [["five_hour", 80], ["seven_day", 70]]);
    assert.equal(accounts[1].workingThreads, 1);
    const work = candidates.find((c) => c.instance === "claude-work" && c.model === "opus");
    assert.equal(work.picked, true);
    assert.equal(work.status, "eligible");
    assert.equal(work.slack, 20);
    assert.ok(candidates.some((c) => c.instance === "claude-old" && c.status === "dropped"));
    assert.doesNotMatch(JSON.stringify(out), /example\.com/);
  });

  it("shows an account left out in settings as not usable, with why", () => {
    const picked = pick({ difficulty: 5, accounts: [claude("claudeAgent", 80, 50), claude("claude-old", 80, 90)], settings: { pick: { accounts: { "claude-old": { enabled: false } } } }, explain: true });
    const old = picked.explain.accounts.find((a) => a.instance === "claude-old");
    assert.deepEqual([old.usable, old.reason], [false, "left out in settings (pick.accounts)"]);
  });

  it("comes with a no-eligible-candidate error's details too", () => {
    assert.throws(
      () => pick({ difficulty: 5, accounts: [claude("claudeAgent", 2, 50)], explain: true }),
      (e) => e.code === "no-eligible-candidate" && e.details.explain.candidates[0].status === "belowFloor",
    );
  });
});
