import { randomUUID } from "node:crypto";
import { readServerRuntime } from "./config.js";
import { fetchRetryingStaleSocket, httpError, orchestrationHeaders } from "./client.js";
import { noteKeyAccepted } from "./key-use.js";

/**
 * Effect RPC over T3 WebSocket (orchestration protocol 2).
 * Verified against pingdotgg/t3code packages/client-runtime/src/rpc/session.test.ts.
 */
export async function fetchWebSocketTicket(token, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const { baseUrl } = deps.serverRuntime ?? readServerRuntime();
  // Repeating the ticket request is safe: an unused ticket just expires.
  const ticketRes = await fetchRetryingStaleSocket(fetchImpl, `${baseUrl}/api/auth/websocket-ticket`, {
    method: "POST",
    headers: orchestrationHeaders(token),
  });
  if (!ticketRes.ok) {
    throw await httpError(ticketRes, "POST /api/auth/websocket-ticket");
  }
  noteKeyAccepted();
  const { ticket } = await ticketRes.json();
  return { ticket, baseUrl };
}

export function orchestrationWsUrl(baseUrl, ticket) {
  return `${baseUrl.replace(/^http/, "ws")}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`;
}

/**
 * @param {string} token
 * @param {string} tag e.g. orchestration.dispatchCommand
 * @param {unknown} payload
 * @param {object} [deps] firstValue: take one value from a stream and close the subscription
 * @returns {Promise<unknown>} RPC success value
 */
export function orchestrationRpc(token, tag, payload, deps = {}) {
  const WebSocketImpl = deps.WebSocket ?? globalThis.WebSocket;
  if (!WebSocketImpl) {
    throw new Error("WebSocket is not available (Node 22+ required)");
  }
  const timeoutMs = deps.timeoutMs ?? 120_000;
  const requestId = deps.requestId ?? "1";

  return new Promise(async (resolve, reject) => {
    try {
      const { ticket, baseUrl } = await fetchWebSocketTicket(token, deps);
      const ws = new WebSocketImpl(orchestrationWsUrl(baseUrl, ticket));

      let settled = false;
      // Once the request is sent, a timeout or dropped socket leaves its outcome unknown: T3 may
      // have run it. Such errors carry `outcomeUnknown` so callers don't present a retry as safe.
      let sent = false;
      const unknownOutcome = (message) => {
        const err = new Error(message);
        if (sent) err.outcomeUnknown = true;
        return err;
      };
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };

      const timer = setTimeout(() => {
        ws.close();
        finish(() => reject(unknownOutcome(`${tag} timed out waiting for WebSocket response`)));
      }, timeoutMs);

      ws.onopen = async () => {
        // A last check right before the request goes out (e.g. the state it was decided on still holds):
        // a throw sends nothing and rejects with that error.
        if (deps.beforeSend) {
          try {
            await deps.beforeSend();
          } catch (e) {
            ws.close();
            finish(() => reject(e));
            return;
          }
          if (settled) return;
        }
        ws.send(
          JSON.stringify({
            _tag: "Request",
            id: requestId,
            tag,
            payload,
            headers: [],
          }),
        );
        sent = true;
      };

      ws.onmessage = (event) => {
        let message;
        try {
          message = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (String(message.requestId) !== String(requestId)) return;
        if (deps.firstValue && message._tag === "Chunk" && message.values?.length) {
          finish(() => resolve(message.values[0]));
          ws.close();
          return;
        }
        if (message._tag === "Exit") {
          finish(() => {
            if (message.exit?._tag === "Success") {
              resolve(message.exit.value);
            } else {
              reject(rpcFailureError(tag, message.exit, payload));
            }
          });
          ws.close();
        }
      };

      ws.onerror = () => {
        finish(() => reject(unknownOutcome(`WebSocket error during ${tag}`)));
      };

      ws.onclose = () => {
        finish(() => reject(unknownOutcome(`WebSocket closed before ${tag} completed`)));
      };
    } catch (e) {
      reject(e);
    }
  });
}

/** Failures inside an Effect Cause (as T3 serializes it: an array, or Sequential/Parallel trees). */
function causeFailures(cause, out = []) {
  if (cause == null || out.length > 10) return out;
  if (Array.isArray(cause)) {
    for (const c of cause) causeFailures(c, out);
    return out;
  }
  if (typeof cause !== "object") {
    out.push({ message: String(cause) });
    return out;
  }
  switch (cause._tag) {
    case "Fail":
      out.push({ error: cause.error ?? cause.failure });
      break;
    case "Die":
      out.push({ error: cause.defect, defect: true });
      break;
    case "Interrupt":
      out.push({ message: "interrupted" });
      break;
    case "Sequential":
    case "Parallel":
      causeFailures(cause.left, out);
      causeFailures(cause.right, out);
      break;
    case "Empty":
      break;
    default:
      out.push({ error: cause });
  }
  return out;
}

function describeFailure({ error, message, defect }) {
  if (message) return message;
  if (error == null) return "unknown error";
  if (typeof error !== "object") return String(error);
  const tag = typeof error._tag === "string" ? error._tag : typeof error.name === "string" ? error.name : null;
  const text = [error.message, error.reason, error.detail, error.code].find((v) => typeof v === "string" && v.trim());
  const head = defect ? `defect${tag ? ` ${tag}` : ""}` : tag;
  if (head && text) return `${head}: ${text}`;
  if (head || text) return head ?? text;
  try {
    return JSON.stringify(error).slice(0, 300);
  } catch {
    return "unknown error";
  }
}

/**
 * T3 saying the thread a command named is deleted or doesn't exist ("Thread <id> is deleted."): such a thread has
 * nothing left to settle or archive, so those commands treat it as done (lib/sessions/thread-actions.js).
 */
const THREAD_GONE_RE = /\bThread\s+(?:\S+\s+)?(?:(?:is|was|has been)\s+deleted|does not exist|(?:is |was )?not found|no longer exists)\b/i;

/**
 * T3 refusing a command because the thread it named is archived ("Thread <id> is archived."; an archive of an archived
 * thread may say "is already archived"). T3 answers that at the moment of the command, so it is the surest sign of the
 * thread's state (no read first, no race); a thread archived is done, so `settle` and `archive` treat it as such
 * (lib/sessions/thread-actions.js). The id in the sentence must be the thread the command named (`threadId`) when the
 * command has one, so an error that only mentions another thread or an unrelated "archived" never counts.
 */
function threadArchivedRe(threadId) {
  const id = typeof threadId === "string" && threadId ? threadId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "\\S+";
  return new RegExp(`(?:^|[^\\w-])Thread\\s+${id}\\s+(?:is|was|has been)\\s+(?:already\\s+)?archived\\b`, "i");
}

/** What a bot does next with a thread T3 no longer has or has archived (the error's `hint`). */
const THREAD_GONE_HINT = "The thread no longer exists: `settle --bot <id> --thread <id>` stops tracking it; `launch` a new thread to continue.";
const THREAD_ARCHIVED_HINT = "The thread is archived: `unarchive --bot <id> --thread <id>` to use it again, or `settle` it to stop tracking it.";

/**
 * A readable error for a failed RPC exit, e.g. "T3 rejected message.dispatch:
 * OrchestrationCommandRejectedError: No running provider turn found …" instead of raw Cause JSON.
 * The error keeps `tag` (the RPC), `errorTag` and `cause` for callers; its `code` is "thread-gone" when T3 says the
 * thread is deleted or doesn't exist, and "thread-archived" when T3 says it is archived.
 */
export function rpcFailureError(tag, exit, payload) {
  const failures = causeFailures(exit?.cause ?? exit);
  const what = payload?.type ?? tag;
  const parts = [...new Set(failures.map(describeFailure))];
  const detail = parts.length ? parts.join("; ") : "unknown RPC failure";
  const text = detail.length > 600 ? `${detail.slice(0, 600)}…` : detail;
  const err = new Error(`T3 rejected ${what}: ${text}`);
  err.rpcTag = tag;
  if (THREAD_GONE_RE.test(detail)) Object.assign(err, { code: "thread-gone", hint: THREAD_GONE_HINT });
  else if (threadArchivedRe(payload?.threadId).test(detail)) Object.assign(err, { code: "thread-archived", hint: THREAD_ARCHIVED_HINT });
  const first = failures.find((f) => f.error && typeof f.error === "object")?.error;
  if (typeof first?._tag === "string") err.errorTag = first._tag;
  return err;
}

export function newCommandId() {
  return randomUUID();
}

export function newMessageId() {
  return randomUUID();
}
