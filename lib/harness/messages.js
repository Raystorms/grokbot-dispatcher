import { cliCommand } from "./guard-context.js";

/** What the harness says to a thread, and the JSON each CLI takes it in. */

/** All the rules one event gives, at most; Codex cuts a hook's text at about 2,500 tokens and Claude Code at 10,000 characters. */
const MAX_TEXT = 6_000;

/** Of that, kept for the line above the rules. */
const HEAD_ROOM = 120;

/** A rule's `grokbot-dispatcher …` as a command that runs here: in a thread's shell the name alone is often not on PATH. */
const runnable = (text) => text.replace(/`grokbot-dispatcher (?=[a-z])/g, () => `\`${cliCommand([])} `);

const sentence = (text) => {
  const s = text.trim();
  return `${s[0].toUpperCase()}${s.slice(1)}${/[.!?:)]$/.test(s) ? "" : "."}`;
};

/** How to go on when the guard is in the way of something that was really meant. */
function proceed({ id, allow }, { sessionId }) {
  const command = cliCommand(["harness", "allow", id, "--session", sessionId, "--reason"]);
  const when = allow === "owner" ? "Only when the user or your lead asked for exactly this" : "If it has to be this";
  return `${when}: run \`${command} "<who asked, or why>"\` on its own, then repeat the call. That is good once, for 10 minutes.`;
}

/** Why a call was stopped, what to do instead and how to go on anyway. */
export function stoppedText(stops, event) {
  return stops
    .map((stop) => {
      const parts = [`Stopped by the ${stop.scope === "fleet" ? "fleet's" : "repository's"} guard "${stop.id}". ${sentence(stop.reason)}`];
      if (stop.instead) parts.push(`Instead: ${sentence(runnable(stop.instead))}`);
      parts.push(proceed(stop, event));
      return parts.join("\n");
    })
    .join("\n\n");
}

/** A `before` rule's text, for the first call it applies to: read it, then run the call again. */
export function heldText(rules) {
  return `Held once so this is read before it runs:\n${rules.map(({ entry }) => `- ${runnable(entry.text)}`).join("\n")}\nRun the same call again if it already fits; it is not held a second time.`;
}

/** The first of `texts` that fit one event's text whole, after `notes`; always one, so a very long one is cut and not kept forever. */
export function fitting(texts, notes = []) {
  let left = MAX_TEXT - HEAD_ROOM - notes.join("\n").length;
  const over = texts.findIndex((t) => (left -= t.length + "- \n".length) < 0);
  return over === -1 ? texts : texts.slice(0, Math.max(over, 1));
}

/** The rules that apply, as a short list of their `texts`; null when there is nothing to say. */
export function notesText(texts, { notes = [], repo = null, action = false } = {}) {
  if (!texts.length && !notes.length) return null;
  const head = texts.length ? [`${action ? "Rules for this" : "Rules"}${repo ? ` in ${repo}` : ""}:`] : [];
  const text = [...notes, ...head, ...texts.map((t) => `- ${runnable(t)}`)].join("\n");
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
}

/** The hook's output for either CLI. */
export const answer = {
  context: (event, text) => ({ hookSpecificOutput: { hookEventName: event.hookEvent, additionalContext: text } }),
  /** A turn or subagent that was about to end goes on with `reason`, in either CLI. */
  goOn: (reason) => ({ decision: "block", reason }),
  deny: (event, reason) => ({ hookSpecificOutput: { hookEventName: event.hookEvent, permissionDecision: "deny", permissionDecisionReason: reason } }),
  /** Codex takes changed arguments only with "allow"; Claude Code without it keeps its own permission check. */
  rewrite: (event, updatedInput, text) => ({
    hookSpecificOutput: {
      hookEventName: event.hookEvent,
      ...(event.provider === "codex" ? { permissionDecision: "allow" } : {}),
      updatedInput,
      ...(text ? { additionalContext: text } : {}),
    },
  }),
};
