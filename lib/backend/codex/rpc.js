import { openSocketWebSocket } from "./ws-socket.js";

/**
 * JSON-RPC to the Codex app-server daemon over its control socket (ws-socket.js): requests with a timeout each,
 * notifications and the server's own requests (approvals) to listeners. Codex speaks JSON-RPC 2.0 without the
 * `jsonrpc` member. Every connection starts with `initialize` / `initialized`; `experimentalApi` is on, since the
 * thread and turn fields this backend reads (`clientId` on a user message, `thread/turns/list`) need it.
 */

export const CLIENT_NAME = "grokbot-dispatcher";
/** A request the daemon doesn't answer within this long fails (its outcome unknown: it may have run). */
export const REQUEST_TIMEOUT_MS = 30_000;

/** An error the daemon answered with, as an Error carrying `rpcCode` (its JSON-RPC code) and `method`. */
export function rpcError(method, error) {
  const message = typeof error?.message === "string" && error.message ? error.message.slice(0, 600) : "unknown error";
  const err = new Error(`Codex rejected ${method}: ${message}`);
  err.code = "codex-rejected";
  err.method = method;
  if (Number.isInteger(error?.code)) err.rpcCode = error.code;
  return err;
}

/**
 * Open one initialized connection.
 * @param {{ socketPath: string, version?: string, onNotification?: (method: string, params: object) => void,
 *   onRequest?: (msg: { id: unknown, method: string, params: object }) => void, onClose?: (reason: string) => void,
 *   timeoutMs?: number, open?: typeof openSocketWebSocket }} opts
 * @returns {Promise<{ request: (method: string, params?: object, o?: { timeoutMs?: number }) => Promise<any>,
 *   respond: (id: unknown, result: object) => void, close: () => void, readonly closed: boolean, server: object }>}
 *   `server`: the initialize answer (`codexHome`, `platformOs`, …)
 */
export async function openRpc({ socketPath, version = "0", onNotification = () => {}, onRequest = () => {}, onClose = () => {}, timeoutMs = REQUEST_TIMEOUT_MS, open = openSocketWebSocket }) {
  const ws = await open(socketPath);
  let nextId = 0;
  let closed = false;
  const waiting = new Map();
  const fail = (reason) => {
    for (const [, w] of waiting) {
      clearTimeout(w.timer);
      const err = new Error(`The Codex app-server connection closed before ${w.method} was answered (${reason})`);
      err.code = "codex-unreachable";
      err.outcomeUnknown = true;
      w.reject(err);
    }
    waiting.clear();
  };
  ws.onClose((reason) => {
    closed = true;
    fail(reason);
    onClose(reason);
  });
  ws.onMessage((text) => {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    const hasId = msg.id !== undefined && msg.id !== null;
    if (typeof msg.method === "string") {
      try {
        if (hasId) onRequest({ id: msg.id, method: msg.method, params: msg.params ?? {} });
        else onNotification(msg.method, msg.params ?? {});
      } catch {
        /* a listener's error is its own */
      }
      return;
    }
    if (!hasId) return;
    const w = waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    clearTimeout(w.timer);
    if (msg.error) w.reject(rpcError(w.method, msg.error));
    else w.resolve(msg.result ?? null);
  });
  const request = (method, params = {}, { timeoutMs: ms = timeoutMs } = {}) =>
    new Promise((resolve, reject) => {
      if (closed) {
        const err = new Error(`The Codex app-server connection is closed (${method} not sent)`);
        err.code = "codex-unreachable";
        reject(err);
        return;
      }
      const id = ++nextId;
      const timer = setTimeout(() => {
        waiting.delete(id);
        const err = new Error(`Codex did not answer ${method} within ${Math.round(ms / 1000)} s`);
        err.code = "codex-timeout";
        err.outcomeUnknown = true;
        reject(err);
      }, ms);
      waiting.set(id, { method, resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const conn = {
    request,
    respond: (id, result) => {
      if (!closed) ws.send(JSON.stringify({ id, result }));
    },
    close: () => {
      closed = true;
      fail("closed by the client");
      ws.close();
    },
    get closed() {
      return closed;
    },
    server: null,
  };
  try {
    conn.server = await request("initialize", {
      clientInfo: { name: CLIENT_NAME, title: null, version },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    ws.send(JSON.stringify({ method: "initialized" }));
  } catch (e) {
    conn.close();
    throw e;
  }
  return conn;
}
