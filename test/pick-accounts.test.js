// Multi-account picking: every account of a provider is a candidate in every tier, each paced on its own; accounts
// this machine can't run, accounts left out in settings and blocked models are never chosen; the old config shape
// still works; `pick --explain` shows the accounts and how each candidate fared.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PICK_BLOCKED, resolvePickConfig } from "../lib/usage/pick-config.js";
import { expandCandidates } from "../lib/usage/pick-accounts.js";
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
      (e) => e.code === "no-eligible-candidate" && e.details.belowFloor.map((b) => b.instance).sort().join() === "claude-work,claudeAgent",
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
    assert.deepEqual([picked.instance, picked.model], ["claude-work", "sonnet"]);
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

describe("pick: blocked models", () => {
  it("never picks a model in pick.blocked, however much slack it has", () => {
    const accounts = [claude("claudeAgent", 90, 95), account("antigravity", "antigravity", [win("gemini-5h", 50, soon), win("gemini-weekly", 51, halfWeek)])];
    const picked = pick({ difficulty: 5, accounts, settings: { pick: { blocked: ["opus"] } } });
    assert.deepEqual([picked.instance, picked.model], ["antigravity", "gemini-4-neon"]);
    assert.ok(picked.dropped.some((d) => d.instance === "claudeAgent" && d.model === "opus" && /blocked/.test(d.reason)));
    // Blocked everywhere it could run: no pick, not a fallback to it.
    assert.throws(() => pick({ difficulty: 5, accounts: [accounts[0]], settings: { pick: { blocked: ["opus"] } } }), (e) => e.code === "no-eligible-candidate");
    // A review falls back to the thread's own review rather than a blocked model.
    const review = pick({ role: "review", accounts: [accounts[0]], settings: { pick: { blocked: ["opus"] } } });
    assert.equal(review.selfReview, true);
  });

  it("an entry can block a model on one provider or one account only", () => {
    const accounts = [claude("claudeAgent", 80, 90), claude("claude-work", 80, 60)];
    const oneAccount = pick({ difficulty: 5, accounts, settings: { pick: { blocked: [{ model: "opus", instance: "claudeAgent" }] } } });
    assert.equal(oneAccount.instance, "claude-work");
    const otherProvider = pick({ difficulty: 5, accounts, settings: { pick: { blocked: [{ model: "opus", provider: "codex" }] } } });
    assert.equal(otherProvider.instance, "claudeAgent");
  });

  it("the defaults block gemini-4-hydrogen and Antigravity Opus, even in a tier that lists them; settings add to them", () => {
    assert.deepEqual(DEFAULT_PICK_BLOCKED, [{ model: "gemini-4-hydrogen" }, { provider: "antigravity", model: "claude-opus-5-5" }]);
    const ag = account("antigravity", "antigravity", [win("3p-5h", 90, soon), win("3p-weekly", 99, halfWeek), win("gemini-5h", 90, soon), win("gemini-weekly", 99, halfWeek)]);
    const settings = {
      pick: {
        blocked: ["sonnet"],
        difficulties: {
          "1": [
            { instance: "antigravity", model: "claude-opus-5-5", sessionWindowId: "3p-5h", weeklyWindowId: "3p-weekly" },
            { instance: "antigravity", model: "gemini-4-hydrogen", sessionWindowId: "gemini-5h", weeklyWindowId: "gemini-weekly" },
            { instance: "claudeAgent", model: "sonnet", sessionWindowId: "five_hour", weeklyWindowId: "seven_day" },
            { instance: "claudeAgent", model: "opus", sessionWindowId: "five_hour", weeklyWindowId: "seven_day" },
          ],
        },
      },
    };
    const picked = pick({ difficulty: 1, accounts: [ag, claude("claudeAgent", 80, 40)], settings });
    assert.deepEqual([picked.instance, picked.model], ["claudeAgent", "opus"]);
    assert.equal(picked.dropped.filter((d) => /blocked/.test(d.reason)).length, 3);
  });

  it("drops blocked entries that aren't plain ids", () => {
    const cfg = resolvePickConfig({ pick: { blocked: ["opus\nx", "a@example.com", { model: "ok-model", provider: "bad provider" }, 7, "fine-model"] } });
    assert.deepEqual(cfg.blocked.slice(DEFAULT_PICK_BLOCKED.length), [{ model: "fine-model" }]);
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

  it("comes with a no-eligible-candidate error's details too", () => {
    assert.throws(
      () => pick({ difficulty: 5, accounts: [claude("claudeAgent", 2, 50)], explain: true }),
      (e) => e.code === "no-eligible-candidate" && e.details.explain.candidates[0].status === "belowFloor",
    );
  });
});
