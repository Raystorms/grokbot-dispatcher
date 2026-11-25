import { redactStrict } from "../redact.js";

/**
 * A run's last message as a wake carries it (`result.lastMessage`, `foldedEnds[].lastMessage`, and the same in each
 * pooled wake or group member): whole, or not at all. A message has no length cap of its own and is never sent cut.
 * One that can't go whole (bigger than a connector's request limit allows, openbot's 64 KiB, lib/notifiers/openbot.js;
 * or than a session hook's event file holds, lib/sessions/hook-events.js) is left out: its block has
 * `lastMessageOmitted` in place of `lastMessage`, and the wake's `readNote` (lib/wake/hints.js) names the thread to
 * `read` and the command that gets it. Everything else in the wake stays.
 *
 * `lastMessage`         { text, truncated: false, chars, at }: `text` the whole message (redacted), `chars` its length
 * `lastMessageOmitted`  { chars?, at }: how long the message left out is (when known)
 */

/**
 * A message bigger than this (as JSON, UTF-8) is left out of every wake, whatever the connector: a runaway guard
 * (a log dumped as a reply) that keeps a Grok Bot request, whose limit nobody knows, from failing for good, and the
 * session hook's files and registry bounded. Four times openbot's whole request, so it never decides there.
 */
export const WAKE_MESSAGE_MAX_BYTES = 256 * 1024;

/**
 * A wake bigger than this (as JSON, UTF-8) leaves out whole messages until it is not (lib/wake/format.js toWake), on
 * every connector: so many messages at the guard's size (pooled wakes, folded ends, group members) never make a
 * request no receiver takes. A connector with a smaller limit (openbot) fits the wake to its own.
 */
export const WAKE_MAX_BYTES = 1024 * 1024;

/**
 * The fields a block (a result, a folded end) carries for `message` (a projection's `assistant_message` item: `text`;
 * `truncated?` and `chars?` when a session's hook could not keep it whole; `completedAt`/`updatedAt`): `lastMessage`,
 * redacted and whole (null when there is no message), or `lastMessageOmitted` for one that arrived cut or is over
 * WAKE_MESSAGE_MAX_BYTES.
 */
export function messageFields(message) {
  if (!message) return { lastMessage: null };
  const text = redactStrict(String(message.text ?? "").trim());
  const at = message.completedAt ?? message.updatedAt ?? null;
  if (message.truncated === true) return { lastMessageOmitted: { ...(Number.isInteger(message.chars) && message.chars > text.length ? { chars: message.chars } : {}), at } };
  if (Buffer.byteLength(JSON.stringify(text)) > WAKE_MESSAGE_MAX_BYTES) return { lastMessageOmitted: { chars: text.length, at } };
  return { lastMessage: { text, truncated: false, chars: text.length, at } };
}

const isMessage = (v) => Boolean(v) && typeof v === "object" && typeof v.text === "string";

/** The wake's own message (`result.lastMessage`), not one it carries for an earlier turn or another thread. */
const isOwnPath = (p) => p.length === 2 && p[0] === "result" && p[1] === "lastMessage";

/**
 * Where `value` (a wake payload) holds a message: the path (keys and indexes) of every `lastMessage` with a text, the
 * wake's own result's first, then the rest in the order they are carried.
 */
export function messagePaths(value) {
  const out = [];
  const walk = (v, path) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, [...path, i]));
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (k === "lastMessage" && isMessage(x)) out.push([...path, k]);
        else walk(x, [...path, k]);
      }
    }
  };
  walk(value, []);
  const own = out.findIndex(isOwnPath);
  return own > 0 ? [out[own], ...out.filter((_, i) => i !== own)] : out;
}

/** Where `value` says a message was left out: the path of every block with `lastMessageOmitted`, in carried order. */
export function omittedMessagePaths(value) {
  const out = [];
  const walk = (v, path) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, [...path, i]));
    else if (v && typeof v === "object") {
      if (v.lastMessageOmitted && typeof v.lastMessageOmitted === "object") out.push(path);
      for (const [k, x] of Object.entries(v)) if (k !== "lastMessageOmitted") walk(x, [...path, k]);
    }
  };
  walk(value, []);
  return out;
}

/** A path as a bot reads it: `foldedEnds[1].lastMessage`. */
export const pathLabel = (path) => path.map((k, i) => (typeof k === "number" ? `[${k}]` : i ? `.${k}` : k)).join("");

const getAt = (v, path) => path.reduce((o, k) => o?.[k], v);

/** `v` with the object at `path` made by `fn`, copying only the objects along it. */
function updateAt(v, path, fn) {
  if (!path.length) return fn(v);
  const [k, ...rest] = path;
  const copy = Array.isArray(v) ? [...v] : { ...v };
  copy[k] = updateAt(v[k], rest, fn);
  return copy;
}

/** `obj` with its `from` key renamed `to` (holding `value`), in the same place. */
const swapKey = (obj, from, to, value) => Object.fromEntries(Object.entries(obj).map(([k, v]) => (k === from ? [to, value] : [k, v])));

/** `payload` with the message at `path` (a `lastMessage`) left out: `lastMessageOmitted` in its place. */
function leaveOut(payload, path) {
  const block = getAt(payload, path);
  return updateAt(payload, path.slice(0, -1), (parent) => swapKey(parent, "lastMessage", "lastMessageOmitted", { chars: block.chars ?? block.text.length, at: block.at ?? null }));
}

/** `payload` with the message at `path` put back whole, as `original` has it. */
const putBack = (payload, path, original) => updateAt(payload, path.slice(0, -1), (parent) => swapKey(parent, "lastMessageOmitted", "lastMessage", getAt(original, path)));

/**
 * `payload` fitted to a connector's size limit by leaving out whole messages, never cutting one: `fits(form)` says
 * whether a form fits. Every message is left out, then each is put back whole while the wake still fits, its own
 * message first, then the others in the order they are carried. `paths` (messagePaths) chooses which may be left out.
 * Null when the wake doesn't fit even with all of them left out.
 */
export function leaveOutMessagesToFit(payload, fits, paths = messagePaths(payload)) {
  let out = paths.reduce(leaveOut, payload);
  if (!fits(out)) return null;
  for (const path of paths) {
    const whole = putBack(out, path, payload);
    if (fits(whole)) out = whole;
  }
  return out;
}

/** `value` with the messages at `paths` left out (its size without them). */
export const withMessagesLeftOut = (value, paths = messagePaths(value)) => paths.reduce(leaveOut, value);
