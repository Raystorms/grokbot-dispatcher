import { randomUUID } from "node:crypto";
import { readServerRuntime } from "./config.js";
import { orchestrationHeaders } from "./t3-client.js";

/**
 * Effect RPC over T3 WebSocket (orchestration protocol 2).
 * Verified against pingdotgg/t3code packages/client-runtime/src/rpc/session.test.ts.
 */
export async function fetchWebSocketTicket(token, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const { baseUrl } = deps.serverRuntime ?? readServerRuntime();
  const ticketRes = await fetchImpl(`${baseUrl}/api/auth/websocket-ticket`, {
    method: "POST",
    headers: orchestrationHeaders(token),
  });
  if (!ticketRes.ok) {
    throw new Error(`websocket-ticket failed (${ticketRes.status})`);
  }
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
 * @param {object} [deps]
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
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };

      const timer = setTimeout(() => {
        ws.close();
        finish(() => reject(new Error(`${tag} timed out waiting for WebSocket response`)));
      }, timeoutMs);

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            _tag: "Request",
            id: requestId,
            tag,
            payload,
            headers: [],
          }),
        );
      };

      ws.onmessage = (event) => {
        let message;
        try {
          message = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (message._tag === "Exit" && String(message.requestId) === String(requestId)) {
          ws.close();
          finish(() => {
            if (message.exit?._tag === "Success") {
              resolve(message.exit.value);
            } else {
              reject(new Error(formatRpcFailure(message.exit)));
            }
          });
        }
      };

      ws.onerror = () => {
        finish(() => reject(new Error(`WebSocket error during ${tag}`)));
      };

      ws.onclose = () => {
        finish(() => reject(new Error(`WebSocket closed before ${tag} completed`)));
      };
    } catch (e) {
      reject(e);
    }
  });
}

function formatRpcFailure(exit) {
  if (!exit) return "unknown RPC failure";
  try {
    const raw = JSON.stringify(exit.cause ?? exit);
    return raw.length > 500 ? `${raw.slice(0, 500)}…` : raw;
  } catch {
    return String(exit);
  }
}

export function newCommandId() {
  return randomUUID();
}

export function newMessageId() {
  return randomUUID();
}
