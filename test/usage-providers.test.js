/**
 * The usage provider table (lib/usage/providers.js) as the window mapping reads it: for each provider, by its instance
 * id or by an account's provider, which windows a model uses (windowsForModel), which of an account's windows apply
 * (filterWindowsForModel) and which one is the 5-hour window (windowScope).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeProvider, providerRow, PROVIDERS } from "../lib/usage/providers.js";
import { filterWindowsForModel, windowScope, windowsForModel } from "../lib/usage/windows.js";

const pair = (session, weekly) => ({ sessionWindowId: session, weeklyWindowId: weekly, windowIds: [session, weekly] });
const CLAUDE = pair("five_hour", "seven_day");
const CODEX = pair("primary", "secondary");
const GEMINI = pair("gemini-5h", "gemini-weekly");
const THIRD_PARTY = pair("3p-5h", "3p-weekly");

const IDS = ["five_hour", "seven_day", "primary", "secondary", "x:primary", "x:secondary", "gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly", "monthly"];
// Every window says it is weekly, so windowScope calls one `session` only when the mapping names it the session window.
const WINDOWS = IDS.map((id) => ({ id, kind: "weekly" }));

/** [label, who, mapping, the window ids kept, the window ids windowScope calls `session`] */
const ROWS = [
  ["claude, the usage block's name, on a second account", { instanceId: "main", provider: "claude", model: "opus" }, CLAUDE, ["five_hour", "seven_day"], ["five_hour"]],
  ["claudeAgent by its instance id", { instanceId: "claudeAgent", model: "sonnet" }, CLAUDE, ["five_hour", "seven_day"], ["five_hour"]],
  ["claudeAgent in any case", { instanceId: "acct_1", provider: "CLAUDEAGENT", model: "opus" }, CLAUDE, ["five_hour", "seven_day"], ["five_hour"]],
  ["codex by its instance id", { instanceId: "codex", model: "gpt-6.2-sol" }, CODEX, ["primary", "secondary", "x:primary", "x:secondary"], ["primary", "x:primary"]],
  ["x:primary on a second codex account", { instanceId: "codex-2", provider: "codex", model: "gpt-6.2-sol" }, CODEX, ["primary", "secondary", "x:primary", "x:secondary"], ["primary", "x:primary"]],
  ["antigravity, a Gemini model", { instanceId: "antigravity", model: "gemini-4-neon" }, GEMINI, ["gemini-5h", "gemini-weekly"], ["gemini-5h"]],
  ["antigravity, a Claude model on a second account", { instanceId: "ag-2", provider: "antigravity", model: "claude-sonnet-5-5" }, THIRD_PARTY, ["3p-5h", "3p-weekly"], ["3p-5h"]],
  ["antigravity, a GPT model", { instanceId: "antigravity", model: "gpt-6.2-sol" }, THIRD_PARTY, ["3p-5h", "3p-weekly"], ["3p-5h"]],
  ["antigravity, a model of no known family", { instanceId: "antigravity", model: "mystery" }, null, IDS, []],
  ["antigravity, no model", { instanceId: "antigravity", model: "" }, null, IDS, []],
  ["an unknown provider", { instanceId: "cursor", provider: "cursor", model: "opus" }, null, IDS, []],
  ["no instance and no provider", { instanceId: "", model: "opus" }, null, IDS, []],
  ["an instance named for a provider, whatever its account says", { instanceId: "claude", provider: "antigravity", model: "gemini-4-neon" }, CLAUDE, ["five_hour", "seven_day"], ["five_hour"]],
  ["pick.accounts' provider before the account's", { instanceId: "acct_2", provider: "codex", model: "opus", config: { accounts: { acct_2: { provider: "Claude" } } } }, CLAUDE, ["five_hour", "seven_day"], ["five_hour"]],
];

describe("usage providers: the window mapping by provider", () => {
  for (const [label, who, mapping, kept, session] of ROWS) {
    it(label, () => {
      const { instanceId, model, provider = null, config = null } = who;
      assert.deepEqual(windowsForModel(instanceId, model, config, provider), mapping);
      assert.deepEqual(filterWindowsForModel(WINDOWS, { instanceId, model, config, provider }).map((w) => w.id), kept);
      assert.deepEqual(WINDOWS.filter((w) => windowScope(w, { instanceId, model, config, provider }) === "session").map((w) => w.id), session);
    });
  }

  it("windowScope without a mapping: a weekly-looking id or kind is weekly, anything else session", () => {
    const scope = (w) => windowScope(w, { instanceId: "cursor", model: "opus" });
    assert.deepEqual(["seven_day", "x:secondary", "gemini-weekly", "five_hour", "x:primary", "monthly"].map((id) => scope({ id })), ["weekly", "weekly", "weekly", "session", "session", "session"]);
    assert.equal(scope({ id: "monthly", kind: "weekly" }), "weekly");
  });
});

describe("usage providers: the table", () => {
  it("has one row per provider, each with the shape the mapping reads", () => {
    assert.deepEqual(PROVIDERS.map((p) => p.id), ["claudeAgent", "codex", "antigravity"]);
    for (const p of PROVIDERS) {
      assert.ok(Array.isArray(p.aliases) && typeof p.windowsFor === "function" && typeof p.prefixedWindowIds === "boolean", p.id);
    }
    assert.deepEqual(PROVIDERS.filter((p) => p.prefixedWindowIds).map((p) => p.id), ["codex"]);
  });

  it("compares providers by one key: lowercased, an alias taken as its row's id, an unknown one as it is", () => {
    assert.deepEqual(["claude", "Claude", " claudeAgent ", "codex", "Antigravity", "Cursor"].map(normalizeProvider), ["claudeagent", "claudeagent", "claudeagent", "codex", "antigravity", "cursor"]);
    assert.deepEqual(["", "  ", null, 5].map(normalizeProvider), [null, null, null, null]);
    assert.equal(providerRow("claude").id, "claudeAgent");
    assert.equal(providerRow("CODEX").id, "codex");
    assert.equal(providerRow("cursor"), null);
    assert.equal(providerRow(null), null);
  });

  it("gives a fresh mapping each call, so a caller can't change the table's", () => {
    const a = windowsForModel("codex", "gpt-6.2-sol");
    a.windowIds.push("changed");
    assert.deepEqual(windowsForModel("codex", "gpt-6.2-sol"), CODEX);
  });
});
