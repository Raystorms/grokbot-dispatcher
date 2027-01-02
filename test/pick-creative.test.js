// gpt-6.3-astra on codex: a candidate at difficulties 3-5 (medium for 3, high for 4-5) and the first of
// `--role creative`, paced by weekly slack like the rest; a creative pick falls back to Opus and,
// unlike a review, never turns into a self-review.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validatePickFlags } from "../lib/usage/pick-config.js";
import { pickCandidate } from "../lib/usage/pick.js";
import { run as pickCmd } from "../lib/cli/commands/pick.js";
import { commandHelpFor } from "../lib/cli/help.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const isoIn = (ms) => new Date(NOW + ms).toISOString();
const halfWeek = isoIn(3.5 * DAY_MS);
const soon = isoIn(2 * HOUR_MS);

const win = (id, left, resetsAt) => ({ id, label: id, kind: "x", usedPercent: 100 - left, remainingPercent: left, resetsAt });
function account(instanceId, driver, windows, extra = {}) {
  return { instanceId, driver, email: "alex@example.com", authStatus: "authenticated", limitsAvailable: true, limitsNotice: null, windows, ...extra };
}
// Half-way through the week, weekly left - 50 is the slack.
const claude = (session, weekly, extra) => account("claudeAgent", "claudeAgent", [win("five_hour", session, soon), win("seven_day", weekly, halfWeek)], extra);
const codex = (session, weekly, extra) => account("codex", "codex", [win("primary", session, soon), win("secondary", weekly, halfWeek)], extra);
const gemini = (session, weekly) => account("antigravity", "antigravity", [win("gemini-5h", session, soon), win("gemini-weekly", weekly, halfWeek)]);

// settings: {} keeps this machine's settings.json out of it.
const pick = (opts) => pickCandidate({ nowMs: NOW, settings: {}, ...opts });
const validate = (flags) => validatePickFlags({ settings: {}, ...flags });
const who = (p) => `${p.instance}/${p.model}@${p.effort}`;

describe("pick: gpt-6.3-astra in difficulty 4-5", () => {
  it("wins difficulty 4 at high effort when Codex has the most weekly slack", () => {
    assert.equal(who(pick({ difficulty: 4, accounts: [claude(80, 55), gemini(80, 60), codex(80, 75)] })), "codex/gpt-6.3-astra@high");
  });

  it("wins difficulty 5 when Codex has the most weekly slack, on its primary/secondary windows", () => {
    const picked = pick({ difficulty: 5, accounts: [claude(80, 55), gemini(80, 60), codex(80, 75)] });
    assert.equal(who(picked), "codex/gpt-6.3-astra@high");
    assert.deepEqual([picked.pace.weeklyWindowId, picked.pace.sessionWindowId, picked.pace.slack], ["secondary", "primary", 25]);
    assert.equal(picked.reviewWith, undefined);
  });

  it("loses to Opus on slack, and is dropped under its session floor", () => {
    assert.equal(who(pick({ difficulty: 5, accounts: [claude(80, 90), codex(80, 55)] })), "claudeAgent/opus@xhigh");
    const low = pick({ difficulty: 5, accounts: [claude(80, 55), codex(5, 99)] });
    assert.equal(low.instance, "claudeAgent");
    assert.ok(low.dropped.some((d) => d.instance === "codex" && d.model === "gpt-6.3-astra" && /below 15% floor/.test(d.reason)));
  });
});

describe("pick: gemini-helium at difficulty 1-2", () => {
  for (const difficulty of [1, 2]) {
    it("picks Gemini Helium at high effort for difficulty " + difficulty + " on Gemini usage windows", () => {
      const picked = pick({ difficulty, accounts: [claude(80, 55), codex(80, 60), gemini(80, 90)] });
      assert.equal(who(picked), "antigravity/gemini-helium@high");
      assert.deepEqual([picked.pace.sessionWindowId, picked.pace.weeklyWindowId], ["gemini-5h", "gemini-weekly"]);
      assert.equal(who(pick({ difficulty, accounts: [claude(80, 55), codex(80, 90), gemini(80, 60)] })), "codex/gpt-6.2-sol@medium");
      assert.equal(who(pick({ difficulty, accounts: [claude(80, 90), codex(80, 60), gemini(5, 99)] })), "claudeAgent/sonnet@medium");
    });
  }
});

describe("pick --role creative", () => {
  it("picks gpt-6.3-astra on codex by weekly slack, with no review fields", () => {
    const picked = pick({ role: "creative", accounts: [claude(80, 60), gemini(80, 60), codex(80, 70)] });
    assert.equal(picked.role, "creative");
    assert.equal(who(picked), "codex/gpt-6.3-astra@high");
    assert.deepEqual([picked.reviewWith, picked.reviewMethod, picked.selfReview], [undefined, undefined, undefined]);
  });

  it("astra goes first on a tie but loses to more weekly slack; a settings reviewMethod is not shown", () => {
    assert.equal(who(pick({ role: "creative", accounts: [claude(80, 70), codex(80, 70)] })), "codex/gpt-6.3-astra@high");
    assert.equal(who(pick({ role: "creative", accounts: [claude(80, 90), codex(80, 60)] })), "claudeAgent/opus@high");
    const settings = { pick: { roles: { creative: [{ instance: "codex", model: "gpt-6.3-astra", sessionWindowId: "primary", weeklyWindowId: "secondary", reviewMethod: "/code-review" }] } } };
    assert.equal(pick({ role: "creative", accounts: [codex(80, 70)], settings }).reviewMethod, undefined);
  });

  it("falls back to Opus on a machine without Codex, and never picks Gemini", () => {
    assert.equal(who(pick({ role: "creative", accounts: [claude(80, 60), gemini(80, 55)] })), "claudeAgent/opus@high");
    assert.equal(who(pick({ role: "creative", accounts: [claude(80, 60), gemini(99, 99), codex(8, 99)] })), "claudeAgent/opus@high");
    assert.throws(() => pick({ role: "creative", accounts: [claude(5, 90), gemini(80, 55), codex(8, 99)] }), (e) => e.code === "no-eligible-candidate");
    assert.throws(() => pick({ role: "creative", accounts: [gemini(99, 99)] }), (e) => e.code === "no-eligible-candidate");
    const noCodex = pick({ role: "creative", accounts: [claude(80, 60)], explain: true });
    assert.ok(noCodex.dropped.some((d) => d.instance === "codex" && /not set up on this machine/.test(d.reason)));
  });

  it("with nothing usable fails with no-eligible-candidate instead of a self-review; --force takes one under its floor", () => {
    assert.throws(
      () => pick({ role: "creative", accounts: [claude(80, 60, { authStatus: "unauthenticated" })] }),
      (e) => e.code === "no-eligible-candidate" && /`pick --role creative --explain`/.test(e.hint),
    );
    assert.throws(() => pick({ role: "creative", accounts: [claude(5, 60), codex(5, 90)] }), (e) => e.code === "no-eligible-candidate" && e.details.belowFloor.length === 2);
    const forced = pick({ role: "creative", accounts: [claude(5, 60), codex(5, 90)], force: true });
    assert.deepEqual([who(forced), forced.forced], ["codex/gpt-6.3-astra@high", true]);
  });

  it("keeps an account whose auth check failed as a last resort, as a coding pick does; a review skips it", () => {
    const probeFailed = codex(80, 70, { authStatus: "error" });
    const creative = pick({ role: "creative", accounts: [probeFailed] });
    assert.deepEqual([creative.instance, creative.fallback], ["codex", true]);
    assert.equal(pick({ role: "review", accounts: [probeFailed] }).selfReview, true);
  });

  it("CLI: --role creative is accepted (any case), listed in help and in the errors", async () => {
    assert.equal(validate({ role: " Creative " }).role, "creative");
    assert.throws(() => validate({}), /--role <review\|creative>/);
    assert.throws(() => validate({ difficulty: 5, role: "creative" }), /either --difficulty <1-5> or --role <review\|creative>, not both/);
    assert.throws(() => validate({ role: "poetry" }), /Unknown role "poetry" \(available: review, creative\)/);
    assert.match(commandHelpFor("pick"), /--role <review\|creative>/);
    const out = await pickCmd({ values: { role: "creative" }, flags: { compact: true } }, "pick", {
      env: {},
      settings: {},
      now: () => NOW,
      readUsage: async () => ({ accounts: [claude(80, 60), codex(80, 70)] }),
      readWorkingThreads: async () => ({}),
    });
    assert.deepEqual([out.ok, out.role, out.instance, out.model, out.effort, out.reviewWith], [true, "creative", "codex", "gpt-6.3-astra", "high", undefined]);
  });
});
