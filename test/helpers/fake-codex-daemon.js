// A stand-in for the Codex app-server daemon: a real Unix socket at the Codex home's control-socket path that
// speaks WebSocket (server side of RFC 6455) and JSON-RPC as the daemon does, so the backend's whole client
// (lib/backend/codex/ws-socket.js, rpc.js, daemon.js) runs against it, from this process or a CLI child.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function frame(text) {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x81, len]) : len < 65536 ? Buffer.from([0x81, 126, len >> 8, len & 255]) : null;
  if (head) return Buffer.concat([head, payload]);
  const big = Buffer.alloc(10);
  big[0] = 0x81;
  big[1] = 127;
  big.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([big, payload]);
}

/** A Codex home under /tmp (a Unix socket path must stay short) with the daemon listening in it. */
export async function startFakeDaemon({ handlers = {} } = {}) {
  const home = mkdtempSync("/tmp/gdcx-");
  const dir = path.join(home, "app-server-control");
  mkdirSync(dir, { recursive: true });
  const socketPath = path.join(dir, "app-server-control.sock");
  const calls = [];
  const responses = [];
  const conns = new Set();
  let nextRequestId = 0;
  const daemon = {
    home,
    socketPath,
    calls,
    responses,
    handlers: { ...handlers },
    /** Requests of `method` the clients sent. */
    callsOf: (method) => calls.filter((c) => c.method === method).map((c) => c.params),
    /** A notification to every client. */
    notify: (method, params) => {
      for (const c of conns) c.send({ method, params });
    },
    /** A server request (an approval) to every client; returns its id. */
    ask: (method, params, id = nextRequestId++) => {
      for (const c of conns) c.send({ id, method, params });
      return id;
    },
    get connections() {
      return conns.size;
    },
    close: () =>
      new Promise((resolve) => {
        for (const c of conns) c.sock.destroy();
        server.close(() => {
          rmSync(home, { recursive: true, force: true });
          resolve();
        });
      }),
  };
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let open = false;
    const conn = { sock, send: (msg) => sock.write(frame(JSON.stringify(msg))) };
    const handle = async (msg) => {
      if (msg.method && msg.id !== undefined) {
        calls.push({ method: msg.method, params: msg.params });
        const fn = daemon.handlers[msg.method];
        try {
          const result = msg.method === "initialize" ? { userAgent: "fake", codexHome: home, platformFamily: "unix", platformOs: "macos" } : fn ? await fn(msg.params ?? {}, conn) : {};
          conn.send({ id: msg.id, result: result ?? {} });
        } catch (e) {
          conn.send({ id: msg.id, error: { code: e.rpcCode ?? -32600, message: e.message } });
        }
      } else if (msg.method) {
        calls.push({ method: msg.method, params: msg.params });
      } else if (msg.id !== undefined) {
        responses.push(msg);
      }
    };
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!open) {
        const at = buf.indexOf("\r\n\r\n");
        if (at < 0) return;
        const key = /sec-websocket-key:\s*(\S+)/i.exec(buf.subarray(0, at).toString("latin1"))?.[1];
        buf = buf.subarray(at + 4);
        const accept = createHash("sha1").update(key + GUID).digest("base64");
        sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        open = true;
        conns.add(conn);
      }
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + 4 + len) return;
        const mask = buf.subarray(off, off + 4);
        const payload = Buffer.from(buf.subarray(off + 4, off + 4 + len).map((b, i) => b ^ mask[i & 3]));
        buf = buf.subarray(off + 4 + len);
        if (op === 0x8) {
          sock.end();
          return;
        }
        if (op === 0x1) handle(JSON.parse(payload.toString("utf8")));
      }
    });
    sock.on("close", () => conns.delete(conn));
    sock.on("error", () => {});
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
  } catch (e) {
    // A sandbox that refuses Unix sockets (EPERM): nothing left behind.
    rmSync(home, { recursive: true, force: true });
    throw e;
  }
  return daemon;
}

/**
 * Handlers that keep each thread's archive state as Codex 0.165.0's app-server does (checked against a real one in a
 * throwaway Codex home): `thread/archive` unloads the thread, interrupting a running turn, and refuses one archived
 * already ("no rollout found"); `thread/unarchive` refuses one not archived ("no archived rollout found", or "already
 * has an active writer" while it is loaded);
 * `thread/read` and `thread/turns/list` still read an archived thread; `thread/resume` refuses it. A thread not in
 * `threads` is unknown ("thread not loaded"). Each thread: `{ status, archived, goal, updatedAt }`, changed in place.
 * @param {Record<string, { status: { type: string }, archived?: boolean, goal?: object | null, updatedAt?: number }>} threads
 */
export function archiveAwareHandlers(threads) {
  const rejected = (message) => Object.assign(new Error(message), { rpcCode: -32600 });
  const known = (id) => {
    const t = threads[id];
    if (!t) throw rejected(`thread not loaded: ${id}`);
    return t;
  };
  return {
    "thread/read": ({ threadId }) => {
      const t = known(threadId);
      return { thread: { id: threadId, status: t.status, updatedAt: t.updatedAt ?? 1 } };
    },
    "thread/turns/list": ({ threadId }) => {
      known(threadId);
      return { data: [] };
    },
    "thread/resume": ({ threadId }) => {
      const t = known(threadId);
      if (t.archived) throw rejected(`session ${threadId} is archived. Run \`codex unarchive ${threadId}\` to unarchive it first.`);
      if (t.status.type === "notLoaded") t.status = { type: "idle" };
      return { thread: { id: threadId, status: t.status } };
    },
    "thread/goal/get": ({ threadId }) => ({ goal: threads[threadId]?.goal ?? null }),
    "thread/archive": ({ threadId }) => {
      const t = threads[threadId];
      if (!t || t.archived) throw rejected(`no rollout found for thread id ${threadId}`);
      t.archived = true;
      t.goal = null;
      t.status = { type: "notLoaded" };
      return {};
    },
    "thread/unarchive": ({ threadId }) => {
      const t = threads[threadId];
      if (t && !t.archived && t.status.type !== "notLoaded") throw rejected(`thread ${threadId} already has an active writer`);
      if (!t || !t.archived) throw rejected(`no archived rollout found for thread id ${threadId}`);
      t.archived = false;
      return { thread: { id: threadId, status: t.status } };
    },
    "thread/unsubscribe": () => ({}),
    "thread/loaded/list": () => ({ data: [] }),
  };
}
