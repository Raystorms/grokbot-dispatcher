import { createHash, randomBytes } from "node:crypto";
import net from "node:net";

/**
 * A minimal WebSocket client (RFC 6455) over a local stream socket: the Codex app-server daemon serves its JSON-RPC
 * as WebSocket text frames on a Unix domain socket, which Node's own WebSocket can't open. Text messages only, no
 * extensions; the client masks its frames, answers pings, and caps what it reads (MESSAGE_MAX_BYTES a message,
 * HANDSHAKE_MAX_BYTES for the upgrade answer), closing the socket with an error past either.
 */

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** One message (all its frames) longer than this closes the connection. */
export const MESSAGE_MAX_BYTES = 32 * 1024 * 1024;
const HANDSHAKE_MAX_BYTES = 16 * 1024;

const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

/** One frame from the client: always masked (RFC 6455 5.3). */
function encodeFrame(opcode, payload) {
  const len = payload.length;
  const head = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const frame = Buffer.alloc(head + 4 + len);
  frame[0] = 0x80 | opcode;
  if (len < 126) frame[1] = 0x80 | len;
  else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }
  const mask = randomBytes(4);
  mask.copy(frame, head);
  for (let i = 0; i < len; i++) frame[head + 4 + i] = payload[i] ^ mask[i & 3];
  return frame;
}

/**
 * Open a WebSocket on the stream socket at `socketPath`.
 * @param {string} socketPath
 * @param {{ timeoutMs?: number, connect?: (path: string) => import("node:net").Socket }} [opts]
 * @returns {Promise<{ send: (text: string) => void, close: () => void, onMessage: (fn: (text: string) => void) => void,
 *   onClose: (fn: (reason: string) => void) => void }>}
 */
export function openSocketWebSocket(socketPath, { timeoutMs = 10_000, connect = (p) => net.connect({ path: p }) } = {}) {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    const key = randomBytes(16).toString("base64");
    const accept = createHash("sha1").update(key + GUID).digest("base64");
    let upgraded = false;
    let closed = false;
    let pending = Buffer.alloc(0);
    let fragments = [];
    let fragmentBytes = 0;
    let fragmentOp = null;
    let onMessage = () => {};
    let onClose = () => {};
    const timer = setTimeout(() => fail(new Error(`The Codex app-server socket did not answer within ${timeoutMs} ms`)), timeoutMs);

    const end = (reason) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      sock.destroy();
      if (upgraded) onClose(reason);
    };
    function fail(err) {
      if (!upgraded) {
        closed = true;
        clearTimeout(timer);
        sock.destroy();
        reject(err);
        return;
      }
      end(err.message);
    }

    const write = (opcode, payload) => {
      if (!closed) sock.write(encodeFrame(opcode, payload));
    };

    const handshake = () => {
      const at = pending.indexOf("\r\n\r\n");
      if (at < 0) {
        if (pending.length > HANDSHAKE_MAX_BYTES) fail(new Error("The Codex app-server socket sent an oversized upgrade answer"));
        return;
      }
      const lines = pending.subarray(0, at).toString("latin1").split("\r\n");
      pending = pending.subarray(at + 4);
      const status = /^HTTP\/1\.1 (\d{3})/.exec(lines[0] ?? "");
      const headers = new Map(lines.slice(1).map((l) => [l.slice(0, l.indexOf(":")).trim().toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]));
      if (status?.[1] !== "101" || headers.get("sec-websocket-accept") !== accept) {
        fail(new Error(`The Codex app-server socket refused the WebSocket upgrade (${(lines[0] ?? "no answer").slice(0, 80)})`));
        return;
      }
      upgraded = true;
      clearTimeout(timer);
      resolve({
        send: (text) => write(OP_TEXT, Buffer.from(text, "utf8")),
        close: () => {
          if (closed) return;
          try {
            sock.write(encodeFrame(OP_CLOSE, Buffer.from([0x03, 0xe8])));
          } catch {
            /* closing anyway */
          }
          end("closed");
        },
        onMessage: (fn) => {
          onMessage = fn;
        },
        onClose: (fn) => {
          onClose = fn;
        },
      });
    };

    /** Parse every whole frame in `pending`. */
    const frames = () => {
      while (!closed && pending.length >= 2) {
        const fin = (pending[0] & 0x80) !== 0;
        const opcode = pending[0] & 0x0f;
        const masked = (pending[1] & 0x80) !== 0;
        let len = pending[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (pending.length < 4) return;
          len = pending.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (pending.length < 10) return;
          const big = pending.readBigUInt64BE(2);
          if (big > BigInt(MESSAGE_MAX_BYTES)) return fail(new Error("The Codex app-server sent a message over the size cap"));
          len = Number(big);
          off = 10;
        }
        if (len > MESSAGE_MAX_BYTES) return fail(new Error("The Codex app-server sent a message over the size cap"));
        const maskAt = off;
        if (masked) off += 4;
        if (pending.length < off + len) return;
        let payload = pending.subarray(off, off + len);
        if (masked) {
          const mask = pending.subarray(maskAt, maskAt + 4);
          payload = Buffer.from(payload.map((b, i) => b ^ mask[i & 3]));
        }
        pending = pending.subarray(off + len);
        if (opcode === OP_PING) write(OP_PONG, payload);
        else if (opcode === OP_PONG) continue;
        else if (opcode === OP_CLOSE) {
          try {
            sock.write(encodeFrame(OP_CLOSE, payload.subarray(0, 2)));
          } catch {
            /* closing anyway */
          }
          return end("server closed the connection");
        } else if (opcode === OP_TEXT || opcode === OP_BINARY || opcode === OP_CONT) {
          if (opcode !== OP_CONT) {
            fragments = [];
            fragmentBytes = 0;
            fragmentOp = opcode;
          } else if (fragmentOp === null) return fail(new Error("The Codex app-server sent a stray continuation frame"));
          fragmentBytes += payload.length;
          if (fragmentBytes > MESSAGE_MAX_BYTES) return fail(new Error("The Codex app-server sent a message over the size cap"));
          fragments.push(Buffer.from(payload));
          if (fin) {
            const whole = Buffer.concat(fragments);
            const op = fragmentOp;
            fragments = [];
            fragmentBytes = 0;
            fragmentOp = null;
            if (op === OP_TEXT) {
              try {
                onMessage(whole.toString("utf8"));
              } catch {
                /* a listener's error is its own */
              }
            }
          }
        } else return fail(new Error(`The Codex app-server sent an unknown frame (opcode ${opcode})`));
      }
    };

    sock.on("connect", () => {
      sock.write(
        [
          "GET / HTTP/1.1",
          "Host: localhost",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          "",
          "",
        ].join("\r\n"),
      );
    });
    sock.on("data", (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      if (!upgraded) handshake();
      if (upgraded) frames();
    });
    sock.on("error", (e) => fail(e));
    sock.on("close", () => {
      if (!upgraded) fail(new Error("The Codex app-server socket closed during the WebSocket upgrade"));
      else end("socket closed");
    });
  });
}
