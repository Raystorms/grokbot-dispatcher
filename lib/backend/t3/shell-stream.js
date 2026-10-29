/**
 * T3's live feed for the watcher (`events.stream`, lib/backend/t3/backend.js), with timers injected so it can be
 * tested: WebSocket `orchestration.subscribeShell` (Effect RPC stream: Chunk frames, client Acks), reconnecting
 * after any drop. The watcher's poll loop (lib/watcher/poll-loop.js) is the safety net next to it.
 */

/** A dropped subscription is opened again after this long. */
export const RECONNECT_MS = 10_000;
export const PING_MS = 20_000;
/** No frame (not even a Pong) for this long: treat the socket as half-open and reconnect. */
export const STREAM_SILENT_MS = 3 * PING_MS;
/**
 * The socket must open and the subscription must answer (its first Chunk is the snapshot) within
 * this long. Pongs alone don't count: a socket that answers pings but never the subscribe is dead
 * for the watcher.
 */
export const SUBSCRIBE_TIMEOUT_MS = 20_000;
const RECONNECT_AFTER_FAIL_MS = RECONNECT_MS * 3;
const SUBSCRIBE_SHELL_TAG = "orchestration.subscribeShell";
const REQUEST_ID = "1";

const realTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h),
  now: () => Date.now(),
};

/**
 * @param {object} deps
 * @param {() => Promise<object>} deps.openSocket returns a new WebSocket-like object (throws when T3 is unreachable)
 * @param {(values: unknown[]) => void} deps.onValues stream values of each Chunk
 * @param {(reason: string) => void} [deps.onDrop] called once per lost (or never established) subscription
 * @param {() => void} [deps.onConnectFailed] the socket could not even be opened
 * @param {(event: string, fields?: object) => void} [deps.log]
 * @param {object} [deps.timers]
 */
export function createShellStream(deps) {
  const t = deps.timers ?? realTimers;
  const log = deps.log ?? (() => {});
  let connected = false;
  let stopped = false;
  let reconnectTimer = null;

  const scheduleReconnect = (ms) => {
    if (stopped) return;
    reconnectTimer = t.setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, ms);
  };

  async function connect() {
    if (stopped) return;
    let ws;
    try {
      ws = await deps.openSocket();
    } catch {
      deps.onConnectFailed?.();
      scheduleReconnect(RECONNECT_AFTER_FAIL_MS);
      return;
    }
    let ping = null;
    let lastFrameAt = t.now();
    let subscribed = false;
    let done = false;
    const close = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    };
    const drop = (reason) => {
      if (done) return;
      done = true;
      if (ping) t.clearInterval(ping);
      t.clearTimeout(subscribeTimer);
      close();
      if (connected) log("stream-closed", { reason });
      else if (reason !== "closed") log("stream-failed", { reason });
      connected = false;
      deps.onDrop?.(reason);
      scheduleReconnect(RECONNECT_MS);
    };
    // Covers both a socket that never opens and a subscribe that gets no reply.
    const subscribeTimer = t.setTimeout(() => {
      if (!subscribed) drop("no-subscription");
    }, SUBSCRIBE_TIMEOUT_MS);
    const send = (msg) => {
      try {
        ws.send(JSON.stringify(msg));
      } catch {
        /* ignore */
      }
    };
    ws.onopen = () => {
      lastFrameAt = t.now();
      send({ _tag: "Request", id: REQUEST_ID, tag: SUBSCRIBE_SHELL_TAG, payload: {}, headers: [] });
      ping = t.setInterval(() => {
        if (t.now() - lastFrameAt > STREAM_SILENT_MS) {
          drop("silent");
          return;
        }
        send({ _tag: "Ping" });
      }, PING_MS);
    };
    ws.onmessage = (event) => {
      if (done) return;
      lastFrameAt = t.now();
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg._tag === "Chunk" && String(msg.requestId) === REQUEST_ID) {
        send({ _tag: "Ack", requestId: msg.requestId });
        if (!subscribed) {
          subscribed = true;
          t.clearTimeout(subscribeTimer);
        }
        if (!connected) {
          connected = true;
          log("stream-connected");
        }
        deps.onValues(msg.values);
      } else if (msg._tag === "Exit" && String(msg.requestId) === REQUEST_ID) {
        log("stream-exit", { exit: msg.exit?._tag ?? null });
        drop("exit");
      }
    };
    ws.onerror = () => {};
    ws.onclose = () => drop("closed");
  }

  return {
    start: () => connect(),
    stop: () => {
      stopped = true;
      if (reconnectTimer) t.clearTimeout(reconnectTimer);
    },
    get connected() {
      return connected;
    },
  };
}
