/**
 * Fake ids shared by the tests. Never paste a real thread, project or command id into a test: take one
 * from here, or add one. This is the only file the public check (scripts/privacy-scan.mjs) lets hold
 * UUIDs. Short placeholders such as "th_1" or "proj_1" are fine inline.
 */

export const PROJECT_UUID = "aaaa0001-0000-4000-8000-000000000001";
export const OTHER_PROJECT_UUID = "aaaa0002-0000-4000-8000-000000000002";
export const THREAD_UUID = "f00dcafe-1234-4abc-8def-0123456789ab";
/** Shares its first four characters with THREAD_UUID. */
export const OTHER_THREAD_UUID = "f00daaaa-0000-0000-0000-000000000000";
export const ARCHIVED_THREAD_UUID = "5eed1234-0000-0000-0000-000000000000";
export const COMMAND_UUID = "cccc0001-0000-4000-8000-000000000001";

/** A thread id the way T3 writes it: `thread:project:<project>:<thread>`. */
export const threadKey = (project, thread) => `thread:project:${project}:${thread}`;

export const THREAD_ID = threadKey(PROJECT_UUID, THREAD_UUID);
export const OTHER_THREAD_ID = threadKey(PROJECT_UUID, OTHER_THREAD_UUID);

/** Fake T3 API keys (token-shaped, never real): base64url segments joined by a dot. */
export const SESSION_TOKEN = `${"eyJzdWIiOiJhbGV4In0".repeat(4)}.${"Zm9vYmFyLWJhel9xdXg".repeat(2)}`;
export const OTHER_SESSION_TOKEN = `${"b3RoZXJrZXlfZmFrZQ".repeat(4)}.${"c2lnbmF0dXJlX2Zha2U".repeat(2)}`;

/** T3 session ids for the fake keys below. */
export const KEY_SESSION_ID = "5e551011-0000-4000-8000-000000000001";
export const NEW_KEY_SESSION_ID = "5e551011-0000-4000-8000-000000000002";
export const THIRD_KEY_SESSION_ID = "5e551011-0000-4000-8000-000000000003";

/**
 * A fake key shaped like T3's (`base64url(JSON claims).<signature>`, times in ms), so its session id and
 * expiry decode; the signature is filler. `tag` tells apart keys with the same claims.
 */
export function claimsToken({ sid = KEY_SESSION_ID, iat = 0, exp, tag = "" } = {}) {
  const payload = Buffer.from(JSON.stringify({ v: 2, kind: "session", sid, sub: "browser", iat, exp, tag })).toString("base64url");
  return `${payload}.${"ZmFrZV9zaWduYXR1cmVfZm9yX3Rlc3Rz"}`;
}

/** Claude Code session ids (the full UUID `--resume` takes; its first 8 characters are the short id `claude agents` shows). */
export const CLAUDE_SESSION_UUID = "5e550001-0000-4000-8000-000000000001";
export const OTHER_CLAUDE_SESSION_UUID = "5e550002-0000-4000-8000-000000000002";
/** A copy the CLI started instead of continuing the session (test/fixtures/claude-2.1.312/bg-copy.txt). */
export const CLAUDE_COPY_UUID = "c0a70001-0000-4000-8000-000000000003";

/** Ids for the Codex fixtures (test/fixtures/codex-*), which hold `<uuid:N>` where Codex wrote a UUID. */
export const codexUuid = (n) => `c0de0000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Grok Bot agent IDs, what `--bot` takes and the bots' files are named after (lib/state/bots.js). */
export const BOT_ID = "b0700001-0000-4000-8000-000000000001";
export const OTHER_BOT_ID = "b0700002-0000-4000-8000-000000000002";
/** The worktree tag a bot with none kept gets: the first 8 characters of its ID (`<repo>-wt-<tag>-<n>`). */
export const BOT_TAG = BOT_ID.slice(0, 8);

/**
 * Fake OpenBot routine signing secrets (never real): `whsec_` and 43 base64url characters, as OpenBot makes them.
 * The second differs from the first only in its last character.
 */
export const OPENBOT_SECRET = "whsec_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq";
export const OTHER_OPENBOT_SECRET = "whsec_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopr";
/** A fake OpenBot routine URL: the path stands for the route. */
export const OPENBOT_URL = "https://openbot.example.com/hooks/routine_fake_route";

/** Fake Grok Bot webhook URLs and key (never real). */
export const GROKBOT_WEBHOOK_URL = "https://example.com/hook";
export const OTHER_GROKBOT_WEBHOOK_URL = "https://example.com/hook2";
export const GROKBOT_WEBHOOK_KEY = "fake-webhook-key";
/** A fake sender secret of a Grok Bot routine that checks signatures (never real). */
export const GROKBOT_SENDER_SECRET = "fake sender/secret+for=tests";
/** A fake short sender secret whose characters every encoding writes differently. */
export const ODD_SENDER_SECRET = "q7/Xké2-P&z9";
/** A fake webhook URL with a route token in its path and values in its query. */
export const GROKBOT_TOKEN_URL = "https://example.com/hooks/tok_9f3kQ2x?t=abc%2F9x&k=plainval";

/** The T3 Codex catalog shape, with the Fast tier's wire id distinct from its label. */
export const CODEX_FAST_CACHE = {
  instanceId: "codex",
  driver: "codex",
  models: [
    {
      slug: "m1",
      capabilities: {
        optionDescriptors: [
          { id: "reasoningEffort", type: "select", options: [{ id: "high" }] },
          { id: "serviceTier", type: "select", options: [{ id: "default", label: "Standard" }, { id: "priority", label: "Fast" }] },
        ],
      },
    },
    { slug: "m2", capabilities: { optionDescriptors: [{ id: "reasoningEffort", type: "select", options: [{ id: "high" }] }] } },
  ],
};

export const CLAUDE_TOGGLE_CACHE = {
  instanceId: "claudeAgent",
  driver: "claudeAgent",
  models: [
    {
      slug: "both",
      capabilities: {
        optionDescriptors: [
          { id: "effort", type: "select", options: [{ id: "high" }, { id: "xhigh" }] },
          { id: "fastMode", type: "boolean" },
          { id: "ultracode", type: "boolean" },
        ],
      },
    },
    { slug: "ultra-only", capabilities: { optionDescriptors: [{ id: "ultracode", type: "boolean" }] } },
  ],
};
