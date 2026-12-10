import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { handoffDir } from "./paths.js";
import { redactSecrets } from "./redact.js";
import { codedError } from "./coded-error.js";

/**
 * The cold-and-large guard on `send`: a thread whose prompt cache has gone cold AND whose context is large is not
 * continued (code "context-cold-large"), because its next turn would re-read the whole context uncached, which burns
 * a lot of usage. Only both together refuse: a warm thread of any size, or a cold one under the limit, goes on as
 * usual. `send --force-context` sends anyway.
 *
 * Cold: the thread's last model activity is older than its provider's prompt-cache lifetime (Claude's 1-hour cache by
 * default, for every provider; `contextGuard.cacheMinutes.<provider>` in notify.json sets one). A run that is going
 * (or queued) counts as warm. Large: its context is over `contextGuard.maxTokens` (default 200,000): the size the
 * backend reports (T3's context usage), else an estimate from the thread's token usage (its last turn's). What a
 * backend reads for it is its `context.of` (lib/backend/index.js); one without that group (codex) isn't checked.
 *
 * The refusal carries a handoff prompt for the next thread, built only from what is already known (the thread store's
 * branch and PR, the thread's first prompt and its last assistant message): the old thread is never asked to write
 * one, since a turn there would be the uncached read the guard is avoiding.
 */

export const CONTEXT_COLD_LARGE = "context-cold-large";
export const FORCE_CONTEXT_FLAG = "force-context";
export const DEFAULT_CONTEXT_MAX_TOKENS = 200_000;
/** Claude's prompt-cache lifetime (the 1-hour cache), the default for every provider. */
export const DEFAULT_CACHE_MINUTES = 60;
const MAX_CACHE_MINUTES = 7 * 24 * 60;
/** How much of the first prompt and of the last reply the handoff keeps. */
export const HANDOFF_TEXT_MAX = 6000;
/** How long the guard waits for a backend's reading before it lets the send go on unchecked. */
export const CONTEXT_READ_TIMEOUT_MS = 5000;

const posNumber = (v) => {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * The guard's settings from notify.json's `contextGuard` (normalized by lib/state/notify-config.js): `{ maxTokens,
 * cacheMinutes: { <provider>: minutes } }`. A value missing or unusable is its default.
 */
export function resolveContextGuard(config) {
  const raw = config?.contextGuard ?? {};
  const max = posNumber(raw.maxTokens);
  const cache = {};
  if (raw.cacheMinutes && typeof raw.cacheMinutes === "object" && !Array.isArray(raw.cacheMinutes)) {
    for (const [provider, minutes] of Object.entries(raw.cacheMinutes)) {
      const m = posNumber(minutes);
      if (m !== null) cache[provider.toLowerCase()] = Math.min(m, MAX_CACHE_MINUTES);
    }
  }
  return {
    maxTokens: max !== null && Math.floor(max) >= 1 ? Math.floor(max) : DEFAULT_CONTEXT_MAX_TOKENS,
    cacheMinutes: (provider) => cache[String(provider ?? "").toLowerCase()] ?? DEFAULT_CACHE_MINUTES,
  };
}

/**
 * Whether a thread is cold, large, and so refused. `info` is a backend's `context.of` answer: `{ provider, active,
 * lastActivityAt, tokens, tokensFrom }`. What can't be told (no activity time, no token count) counts as not cold or
 * not large: the guard refuses only on what it knows.
 */
export function contextVerdict(info, guard, nowMs = Date.now()) {
  const cacheMinutes = guard.cacheMinutes(info?.provider);
  const at = Date.parse(info?.lastActivityAt ?? "");
  const idleMinutes = Number.isFinite(at) ? Math.max(0, Math.floor((nowMs - at) / 60_000)) : null;
  const cold = !info?.active && Number.isFinite(at) && nowMs - at > cacheMinutes * 60_000;
  const tokens = Number.isFinite(info?.tokens) ? info.tokens : null;
  const large = tokens !== null && tokens > guard.maxTokens;
  return { cold, large, refuse: cold && large, idleMinutes, cacheMinutes, tokens, maxTokens: guard.maxTokens };
}

const clip = (text, max = HANDOFF_TEXT_MAX) => {
  const s = redactSecrets(String(text ?? "").trim());
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

/**
 * The next thread's first prompt, from what is known without the old thread: its branch, worktree and PR (the thread
 * store), its first prompt and its last assistant message (read from the backend, no turn). Redacted.
 */
export function buildHandoffPrompt({ threadId, rec, firstPrompt, lastReply }) {
  const lines = [
    `This continues the work of thread ${threadId}${rec?.title ? ` ("${clip(rec.title, 200)}")` : ""}. That thread was stopped without a handoff from it: its context was large and its prompt cache had gone cold. Don't send it anything.`,
    "",
  ];
  if (rec?.branch) lines.push(`Branch: ${rec.branch}${rec.worktreePath ? ` (worktree ${rec.worktreePath})` : ""}`);
  const prs = Array.isArray(rec?.prUrls) ? rec.prUrls.filter((u) => typeof u === "string" && u) : [];
  if (prs.length) lines.push(`Pull request: ${prs.join(", ")}`);
  if (rec?.branch || prs.length) lines.push("");
  lines.push("## The original task", "", clip(firstPrompt) || "(not available: see the branch and the pull request)", "");
  lines.push("## Where it left off (its last message)", "", clip(lastReply) || "(none)", "");
  lines.push(
    "Check the branch first (git log, git status, the pull request and its review comments) to see what is done, then carry on from there.",
  );
  return lines.join("\n");
}

/** A file name for the thread's handoff: its id with anything but letters, digits, `-` and `_` as `_`. */
const fileNameOf = (threadId) => `${String(threadId).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 160)}.md`;

/** Writes the handoff where `next --prompt-file` can take it; null when it can't be written. */
export function writeHandoff(threadId, prompt, deps = {}) {
  try {
    const dir = deps.handoffDir ?? handoffDir();
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, fileNameOf(threadId));
    writeFileSync(file, `${prompt}\n`, { encoding: "utf8", mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

/** The `context-cold-large` refusal: what was found, the handoff, and the command that starts the next thread. */
export function contextColdLargeError({ bot, threadId, rec, info, verdict, command = "send" }, deps = {}) {
  const prompt = buildHandoffPrompt({ threadId, rec, firstPrompt: info?.firstPrompt, lastReply: info?.lastReply });
  const file = writeHandoff(threadId, prompt, deps);
  const promptArg = file ? `--prompt-file "${file}"` : "--prompt -";
  // `next` settles and replaces only the bot's own thread; another bot's (--any-thread) is left to that bot.
  const own = typeof rec?.bot === "string" && rec.bot.toLowerCase() === String(bot).toLowerCase();
  const nextCommand = own ? `next --bot ${bot} --thread ${threadId} --title <title> ${promptArg}` : null;
  const way = own
    ? `Start a fresh thread and settle this one: ${nextCommand}`
    : `It isn't this bot's thread, so next can't replace it: launch a fresh thread${rec?.branch ? ` on its branch ${rec.branch}` : ""} with the handoff (${promptArg}) and leave this one to the bot that runs it`;
  const about = verdict.tokens.toLocaleString("en-US");
  return codedError(
    `Thread ${threadId}'s prompt cache has gone cold (no model activity for ${verdict.idleMinutes} min, cache lifetime ${verdict.cacheMinutes} min) ` +
      `and its context is about ${about} tokens (over ${verdict.maxTokens.toLocaleString("en-US")}): continuing it would re-read all of it uncached. ${command} sent nothing. ` +
      `${way} (the handoff is built from the branch, the PR, the original prompt and the last reply; don't ask the old thread for one). ` +
      `--${FORCE_CONTEXT_FLAG} sends anyway.`,
    CONTEXT_COLD_LARGE,
    {
      hint: `Start a fresh thread with the handoff and settle this one (next does both); never ask the old thread to write anything. --${FORCE_CONTEXT_FLAG} only if it must go on.`,
      details: {
        context: {
          provider: info?.provider ?? null,
          lastActivityAt: info?.lastActivityAt ?? null,
          idleMinutes: verdict.idleMinutes,
          cacheMinutes: verdict.cacheMinutes,
          tokens: verdict.tokens,
          tokensFrom: info?.tokensFrom ?? null,
          maxTokens: verdict.maxTokens,
        },
        handoff: file ? { file } : { prompt },
        ...(nextCommand ? { next: nextCommand } : {}),
      },
    },
  );
}

/**
 * Refuses (throws `context-cold-large`) when the thread is cold and large; otherwise returns the verdict, or null when
 * the backend can't tell (no `context` group) or the read failed or took longer than CONTEXT_READ_TIMEOUT_MS: the guard
 * never blocks a send on what it can't read.
 */
export async function assertContextUsable(worker, { bot, threadId, rec, config, command = "send" }, deps = {}) {
  if (!worker?.supports?.("context")) return null;
  const timeoutMs = deps.timeoutMs ?? CONTEXT_READ_TIMEOUT_MS;
  let timer;
  let info;
  try {
    info = await Promise.race([
      worker.context.of(threadId, { timeoutMs }),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
  if (!info) return null;
  const verdict = contextVerdict(info, resolveContextGuard(config), deps.now ? deps.now() : Date.now());
  if (verdict.refuse) throw contextColdLargeError({ bot, threadId, rec, info, verdict, command }, deps);
  return verdict;
}
