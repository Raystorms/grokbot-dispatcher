/**
 * The setup page server's HTTP checks, kept apart from its routes (lib/setup-ui/server.js): the Host check, the session
 * cookie and its CSRF double submit, the exact Origin every POST needs, and the body-size limits. Also the plain
 * response writer every answer goes through (with the security headers) and the body readers.
 */
import { timingSafeEqual } from "node:crypto";

/** A POST's body, unless its route passes a larger limit (the bulk thread action's, in server.js). */
const MAX_BODY_BYTES = 16 * 1024;
/** Requests with a bad link or no session before the server gives up. */
export const MAX_BAD_REQUESTS = 20;
/** An oversized body is read and dropped up to this much (so the client sees the 413), then the connection is cut. */
const MAX_DISCARD_BYTES = 1024 * 1024;

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

/** Every answer: `body` (a string, or JSON) with the security headers, `extra` headers last. */
export function send(res, status, body, type = "application/json; charset=utf-8", extra = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, "Content-Length": Buffer.byteLength(text), ...extra });
  res.end(text);
}

/** Answer early without reading the body: drop what the client still sends, so it gets the answer. */
export function drain(req) {
  let size = 0;
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > MAX_DISCARD_BYTES) req.destroy();
  });
  req.resume();
}

/** The body as text, or null once it went over `max` (413 already sent). */
function readBody(req, res, max = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (over) {
        if (size > MAX_DISCARD_BYTES) req.destroy();
        return;
      }
      if (size > max) {
        over = true;
        chunks.length = 0;
        send(res, 413, { ok: false, error: "Request too large" });
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!over) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

/** The POST's body as a JSON object, or null once it has answered (too large, not JSON, not an object). */
export async function readJsonObject(req, res, max = MAX_BODY_BYTES) {
  const text = await readBody(req, res, max);
  if (text === null) return null;
  let input;
  try {
    input = JSON.parse(text);
  } catch {
    send(res, 400, { ok: false, error: "Body is not valid JSON" });
    return null;
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    send(res, 400, { ok: false, error: "Body must be a JSON object" });
    return null;
  }
  return input;
}

/**
 * The checks that need the server's state: `port()` is the port it listens on, `session()` the session the one-time
 * link made (or null), `log(event, fields)` its log, and `onTooManyBad()` runs once a refused request is answered and
 * MAX_BAD_REQUESTS of them have come in.
 */
export function createHttpGuard({ port, session, log = () => {}, onTooManyBad = () => {} }) {
  let badCount = 0;
  const sessionCookie = () => `gd_session_${port()}`;
  const csrfCookie = () => `gd_csrf_${port()}`;

  /** A request with a bad link or no session: counted, and too many end the server. */
  function refuse(res, status, why) {
    badCount++;
    log("setup-ui-refused", { status, why, count: badCount });
    if (badCount >= MAX_BAD_REQUESTS) res.on("finish", () => onTooManyBad());
    send(res, status, { ok: false, error: status === 404 ? "Not found" : "Forbidden" });
  }

  /** A request not addressed to this server's loopback host and port: answered 421 (body drained), returns true. */
  function misdirected(req, res) {
    const host = String(req.headers.host ?? "").toLowerCase();
    if (host === `127.0.0.1:${port()}` || host === `localhost:${port()}`) return false;
    drain(req);
    send(res, 421, { ok: false, error: "Misdirected request" });
    return true;
  }

  function originOk(req) {
    const origin = req.headers.origin;
    return origin === `http://127.0.0.1:${port()}` || origin === `http://localhost:${port()}`;
  }

  function currentSession(req) {
    const sess = session();
    if (!sess) return null;
    return safeEqual(parseCookies(req.headers.cookie)[sessionCookie()], sess.id) ? sess : null;
  }

  /** The Set-Cookie headers that hand `sess` to the browser. */
  function sessionCookies(sess) {
    return [
      `${sessionCookie()}=${sess.id}; HttpOnly; SameSite=Strict; Path=/`,
      // Read by app.js and sent back as X-CSRF-Token (double submit); the server checks both against the session.
      `${csrfCookie()}=${sess.csrf}; SameSite=Strict; Path=/`,
    ];
  }

  /** A GET that needs the session: the body drained, the session, or null once refused (403). */
  function guardGet(req, res) {
    drain(req);
    const sess = currentSession(req);
    if (!sess) refuse(res, 403, "no-session");
    return sess;
  }

  /**
   * Every POST's checks, before its body is read: the exact Origin, a JSON body no larger than `max`, the session
   * and its CSRF token (cookie and header). Returns the session, or null once it has answered (the body drained).
   */
  function guardPost(req, res, max = MAX_BODY_BYTES) {
    const refuseWith = (status, error) => {
      drain(req);
      send(res, status, { ok: false, error });
      return null;
    };
    if (!originOk(req)) return refuseWith(403, "Forbidden");
    const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json") return refuseWith(403, "Forbidden");
    if (Number(req.headers["content-length"] ?? 0) > max) return refuseWith(413, "Request too large");
    const sess = currentSession(req);
    if (!sess) {
      drain(req);
      refuse(res, 403, "no-session");
      return null;
    }
    const cookieCsrf = parseCookies(req.headers.cookie)[csrfCookie()];
    const headerCsrf = req.headers["x-csrf-token"];
    if (!safeEqual(headerCsrf, sess.csrf) || !safeEqual(cookieCsrf, sess.csrf)) return refuseWith(403, "Forbidden");
    return sess;
  }

  return { csrfCookie, refuse, misdirected, currentSession, sessionCookies, guardGet, guardPost };
}
