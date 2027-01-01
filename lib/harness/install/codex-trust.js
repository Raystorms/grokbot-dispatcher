import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { codexBin, withoutCallingT3Thread } from "../../env.js";
import { killProcessTree, startOf } from "../../process-util.js";
import { readText } from "../../json-store.js";
import { isOurs } from "./hooks.js";

/**
 * Codex runs a hook only once the user trusted its exact definition (its `/hooks` screen). This asks a `codex app-server`
 * of its own, started for the question and ended after, which of ours are trusted, and with `harness install --trust`
 * records the trust the way that screen does: each hook's own hash, in the home's config.toml.
 */

const ANSWER_MS = 20_000;

/** Runs `fn(request)` against a Codex app-server of `home`. */
async function withCodex(home, fn, { env = process.env, bin = codexBin(env), platform = process.platform, timeoutMs = ANSWER_MS } = {}) {
  const { file, args, ...options } = startOf([bin, "app-server"], { env, platform });
  const child = spawn(file, args, {
    ...options, env: { ...withoutCallingT3Thread(env), CODEX_HOME: home },
    stdio: ["pipe", "pipe", "ignore"], windowsHide: true, detached: platform !== "win32",
  });
  const waiting = new Map();
  let last = 0;
  const failAll = (e) => {
    for (const { reject } of waiting.values()) reject(e);
    waiting.clear();
  };
  child.on("error", failAll);
  child.on("exit", () => failAll(new Error("codex app-server ended before it answered")));
  child.stdin.on("error", () => {});
  createInterface({ input: child.stdout }).on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const asked = waiting.get(message.id);
    if (!asked || message.method) return;
    waiting.delete(message.id);
    if (message.error) asked.reject(new Error(message.error.message ?? "codex app-server refused the request"));
    else asked.resolve(message.result);
  });
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++last;
      waiting.set(id, { resolve, reject });
      send({ id, method, params });
    });
  const timer = setTimeout(() => failAll(new Error(`codex app-server did not answer within ${timeoutMs / 1000} s`)), timeoutMs);
  try {
    await request("initialize", { clientInfo: { name: "grokbot-dispatcher", title: "grokbot-dispatcher", version: "1" } });
    send({ method: "initialized" });
    return await fn(request);
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    killProcessTree(child);
  }
}

/** Our hooks as Codex lists them, each `{ key, currentHash, trustStatus, enabled }`. */
async function ourHooks(request, home) {
  const { data } = await request("hooks/list", { cwds: [home] });
  return (data?.[0]?.hooks ?? []).filter((h) => h.source === "user" && isOurs(h));
}

const summary = (hooks) => {
  if (!hooks.length) return "not-listed";
  if (hooks.some((h) => !["trusted", "managed"].includes(h.trustStatus))) return "needs-trust";
  return hooks.every((h) => h.enabled) ? "trusted" : "switched-off";
};

/** `"trusted"`, `"needs-trust"`, `"switched-off"` or `"not-listed"`; throws when Codex can't be asked. */
export const codexTrust = (home, deps) => withCodex(home, async (request) => summary(await ourHooks(request, home)), deps);

/** Records the user's trust in our hooks as they are now; returns the state after. */
export function trustCodexHooks(home, deps) {
  return withCodex(
    home,
    async (request) => {
      const hooks = (await ourHooks(request, home)).filter((h) => h.trustStatus !== "trusted");
      if (hooks.length) {
        const value = Object.fromEntries(hooks.map((h) => [h.key, { trusted_hash: h.currentHash }]));
        await request("config/batchWrite", { edits: [{ keyPath: "hooks.state", mergeStrategy: "upsert", value }], reloadUserConfig: true });
      }
      return summary(await ourHooks(request, home));
    },
    deps,
  );
}

/**
 * Whether the home's config.toml has the user's trust on record for the hooks in `file`, read without starting Codex. It
 * can't tell a hook changed since: `codexTrust` can.
 */
export function trustOnRecord(home, file) {
  const text = readText(path.join(home, "config.toml")) ?? "";
  // A key in quotes: TOML doubles the backslashes of a Windows path in "…" and keeps them in '…'.
  return [file, file.replace(/\\/g, "\\\\")].some((f) => text.includes(`${f}:pre_tool_use:`));
}

/** What in the home's config.toml keeps our hooks from running, or makes Codex warn about them. */
export function codexConfigNotes(home) {
  const text = readText(path.join(home, "config.toml")) ?? "";
  const notes = [];
  if (/^\s*(?:features\.)?(?:codex_)?hooks\s*=\s*false\b/m.test(text)) notes.push("hooks are switched off in its config.toml ([features] hooks = false), so none run");
  if (/^\s*\[\[?\s*hooks\.(?!state\b)/m.test(text)) notes.push("its config.toml has hooks of its own under [hooks]; Codex runs both, with a warning at each start");
  return notes;
}
