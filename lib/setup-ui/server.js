import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { DEFAULT_CONNECTOR } from "../notifiers/index.js";
import { redactSecrets } from "../redact.js";
import { renderPage, renderStatusPage } from "./page.js";
import { PAGE_JS } from "./page-client.js";
import { PAGE_CSS } from "./page-style.js";

/** The one-time link works this long, until first used. */
export const LINK_MS = 10 * 60_000;
/** After the link is used: no request from the page for this long ends the server. */
export const IDLE_MS = 2 * 60_000;
/** The server never runs longer than this (`setup ui --timeout <min>` changes it). */
export const ABSOLUTE_MS = 30 * 60_000;
/** After a successful save: long enough for the page to show the result. */
export const AFTER_SAVE_MS = 3_000;
export const MAX_BODY_BYTES = 16 * 1024;
/** A bulk thread action's body: up to 200 thread ids. */
export const MAX_ACTION_BODY_BYTES = 64 * 1024;
/** Minimum interval between Send test requests per session. */
export const TEST_RATE_MS = 3_000;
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

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

/**
 * The local setup page's HTTP server ("B"): 127.0.0.1 only, on a free port. A one-time link
 * (`/s/<64 hex>`, LINK_MS until first used) is swapped on first GET for an in-memory session cookie;
 * everything else needs that session, every POST also an exact Origin, JSON and the session's CSRF token.
 *
 * `actions.save({ bot?, name?, url, key })` does the work (`actions.botName()`: the --bot bot's display name) (lib/setup-ui/actions.js), as does `actions.setRemoteControl({ on })`
 * (`POST /api/remote-control`, the Config tab's Remote Control checkbox), `actions.setMergeMethod({ method })` (`POST
 * /api/merge-method`, its merge method), `actions.threadAction({ action, threadIds })` (`POST /api/thread-action`: the
 * rows' Settle, Reactivate, Take over and Hand back, one or many), and `actions.listThreads(query)` (`GET /api/threads`:
 * the Active Sessions and Settled Sessions tabs, the thread store's threads with their live state, and their search), and
 * `actions.watcherAction({ action })` (`POST /api/watcher`: the Config tab's Start, Stop, Update and Check for updates). `pid` is reported by `GET /ping`
 * (with the start time), so `setup ui --stop` can tell this server from a process that reused its pid. `deps`: `now`, `timers`
 * ({ setTimeout, clearTimeout }; tests pass fake ones), `randomBytes`. `log(event, fields)` never gets the key.
 * Returns `{ start, close, closed }`: start() resolves `{ port, token, url, startedAt, linkExpiresAt, expiresAt }`,
 * `closed` resolves with the reason the server stopped.
 */
export function createSetupServer({ bot = null, mode = "setup", actions, timeoutMs = ABSOLUTE_MS, pid = process.pid, log = () => {} }, deps = {}) {
  const now = deps.now ?? Date.now;
  const timers = deps.timers ?? { setTimeout, clearTimeout };
  const random = deps.randomBytes ?? randomBytes;

  let port = null;
  let token = null;
  let startedIso = null;
  let linkUsed = false;
  let linkExpiresAt = 0;
  let session = null;
  let badCount = 0;
  let closing = false;
  const pending = { link: null, idle: null, absolute: null, saved: null };
  let resolveClosed;
  const closed = new Promise((r) => (resolveClosed = r));

  const sessionCookie = () => `gd_session_${port}`;
  const csrfCookie = () => `gd_csrf_${port}`;

  function arm(name, ms, reason) {
    if (pending[name]) timers.clearTimeout(pending[name]);
    pending[name] = timers.setTimeout(() => close(reason), ms);
  }

  function close(reason) {
    if (closing) return closed;
    closing = true;
    for (const name of Object.keys(pending)) {
      if (pending[name]) timers.clearTimeout(pending[name]);
      pending[name] = null;
    }
    session = null;
    token = null;
    log("setup-ui-closed", { reason, mode });
    server.close(() => resolveClosed(reason));
    server.closeAllConnections?.();
    return closed;
  }

  function send(res, status, body, type = "application/json; charset=utf-8", extra = {}) {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, "Content-Length": Buffer.byteLength(text), ...extra });
    res.end(text);
  }

  /** A request with a bad link or no session: counted, and too many end the server. */
  function refuse(res, status, why) {
    badCount++;
    log("setup-ui-refused", { status, why, count: badCount });
    if (badCount >= MAX_BAD_REQUESTS) res.on("finish", () => close("too-many-bad-requests"));
    send(res, status, { ok: false, error: status === 404 ? "Not found" : "Forbidden" });
  }

  function hostOk(req) {
    const host = String(req.headers.host ?? "").toLowerCase();
    return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  }

  function originOk(req) {
    const origin = req.headers.origin;
    return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
  }

  function currentSession(req) {
    if (!session) return null;
    return safeEqual(parseCookies(req.headers.cookie)[sessionCookie()], session.id) ? session : null;
  }

  /** The page is in use: the idle clock starts over. */
  function touch() {
    arm("idle", IDLE_MS, "idle");
  }

  function exchangeLink(res, given) {
    if (linkUsed || !token || now() >= linkExpiresAt || !safeEqual(given, token)) return refuse(res, 404, "bad-link");
    linkUsed = true;
    token = null;
    timers.clearTimeout(pending.link);
    pending.link = null;
    session = { id: random(32).toString("hex"), csrf: random(32).toString("hex"), lastTestAt: -Infinity };
    touch();
    log("setup-ui-session", { mode });
    // Not a redirect: a link clicked in another site (the bot's chat) makes a redirect cross-site too, and the
    // browser would leave the new SameSite=Strict cookie off it. A refresh started by this page is same-site.
    const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/"><title>grokbot-dispatcher setup</title></head><body><a href="/">Continue</a></body></html>`;
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Set-Cookie": [
        `${sessionCookie()}=${session.id}; HttpOnly; SameSite=Strict; Path=/`,
        // Read by app.js and sent back as X-CSRF-Token (double submit); the server checks both against the session.
        `${csrfCookie()}=${session.csrf}; SameSite=Strict; Path=/`,
      ],
    });
    res.end(body);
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

  /** Answer early without reading the body: drop what the client still sends, so it gets the answer. */
  function drain(req) {
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_DISCARD_BYTES) req.destroy();
    });
    req.resume();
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

  /** The POST's body as a JSON object, or null once it has answered (too large, not JSON, not an object). */
  async function readJsonObject(req, res, max = MAX_BODY_BYTES) {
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

  async function handleSendTest(req, res) {
    const sess = guardPost(req, res);
    if (!sess) return;
    const elapsed = now() - sess.lastTestAt;
    if (elapsed < TEST_RATE_MS) {
      drain(req);
      return send(res, 429, { ok: false, error: `Please wait ${Math.ceil((TEST_RATE_MS - elapsed) / 1000)} s` });
    }
    // Claim the rate-limit slot before the async body read so concurrent requests are blocked.
    sess.lastTestAt = now();
    // No touch(): a test doesn't reset the idle clock (and can't block the save-close timer).
    const input = await readJsonObject(req, res);
    if (!input) return;
    let tested;
    try {
      tested = await actions.sendTest(
        {
          bot: typeof input.bot === "string" ? input.bot : undefined,
          url: typeof input.url === "string" ? input.url : "",
          key: typeof input.key === "string" ? input.key : "",
          connector: typeof input.connector === "string" ? input.connector : undefined,
        },
        { now, fetch: deps.fetch, deliver: deps.deliver, deliverTimeoutMs: deps.deliverTimeoutMs },
      );
    } catch (e) {
      const error = redactSecrets(e?.message ?? String(e));
      log("setup-ui-test-failed", { error });
      return send(res, 400, { ok: false, error });
    }
    log("setup-ui-tested", { ok: tested.ok });
    return send(res, 200, { ok: true, tested });
  }

  async function handleSave(req, res) {
    if (!guardPost(req, res)) return;
    touch();
    const input = await readJsonObject(req, res);
    if (!input) return;
    let saved;
    try {
      saved = await actions.save({
        bot: typeof input.bot === "string" ? input.bot : undefined,
        name: typeof input.name === "string" ? input.name : undefined,
        url: typeof input.url === "string" ? input.url : "",
        key: typeof input.key === "string" ? input.key : "",
        connector: typeof input.connector === "string" ? input.connector : undefined,
      });
    } catch (e) {
      const error = redactSecrets(e?.message ?? String(e));
      log("setup-ui-save-failed", { error });
      return send(res, 400, { ok: false, error });
    }
    log("setup-ui-saved", { bot: saved.bot, connector: saved.connector ?? DEFAULT_CONNECTOR, urlHost: saved.urlHost });
    arm("saved", AFTER_SAVE_MS, "saved");
    return send(res, 200, { ok: true, saved });
  }

  /**
   * A status-page POST that runs one action on its JSON body (`run(input)`) and answers `{ ok: true, ...result }`, or
   * 400 with the action's error (redacted). `event` names it in the log.
   */
  async function handleAction(req, res, event, run, { max } = {}) {
    if (!guardPost(req, res, max)) return;
    touch();
    const input = await readJsonObject(req, res, max);
    if (!input) return;
    let result;
    try {
      result = await run(input);
    } catch (e) {
      const error = redactSecrets(e?.message ?? String(e));
      log(`${event}-failed`, { error });
      return send(res, 400, { ok: false, error });
    }
    log(event, result.log ?? {});
    const { log: _log, ...out } = result;
    return send(res, 200, { ok: true, ...out });
  }

  /** `POST /api/remote-control { on: boolean }`: the claude backend's Remote Control opt-in (status mode only). */
  const handleRemoteControl = (req, res) =>
    handleAction(req, res, "setup-ui-remote-control", async (input) => {
      const result = await actions.setRemoteControl({ on: Boolean(input.on) });
      return { ...result, log: { enabled: result.enabled } };
    });

  /** `POST /api/merge-method { method: "merge" | "squash" | "rebase" | null }`: the merge method setting (status mode only). */
  const handleMergeMethod = (req, res) =>
    handleAction(req, res, "setup-ui-merge-method", async (input) => {
      const result = await actions.setMergeMethod({ method: typeof input.method === "string" ? input.method : null });
      return { ...result, log: { method: result.method } };
    });

  /**
   * `POST /api/thread-action { action: "settle" | "unsettle" | "takeover" | "handback", threadIds: [id, ...] }`: the
   * rows' actions and the bulk Settle / Reactivate (status mode only), each thread's result in `results`.
   */
  const handleThreadAction = (req, res) =>
    handleAction(
      req,
      res,
      "setup-ui-thread-action",
      async (input) => {
        const result = await actions.threadAction({ action: typeof input.action === "string" ? input.action : "", threadIds: Array.isArray(input.threadIds) ? input.threadIds : [] });
        return { ...result, log: { action: result.action, done: result.done, failed: result.failed } };
      },
      { max: MAX_ACTION_BODY_BYTES },
    );

  /**
   * `POST /api/watcher { action: "start" | "stop" | "update" | "check" }`: the Config tab's watcher buttons (status
   * mode only). Answers `{ ok: true, action, state, message, ... }` (a refusal is an answer too: `state: "refused"`).
   */
  const handleWatcher = (req, res) =>
    handleAction(req, res, "setup-ui-watcher", async (input) => {
      const result = await actions.watcherAction({ action: typeof input.action === "string" ? input.action : "" });
      return { ...result, log: { action: result.action, state: result.state, ...(result.code ? { code: result.code } : {}) } };
    });

  async function handleStatus(req, res) {
    drain(req);
    const sess = currentSession(req);
    if (!sess) return refuse(res, 403, "no-session");
    touch();
    let status;
    try {
      status = await actions.gatherStatus();
    } catch (e) {
      log("setup-ui-status-failed", { error: redactSecrets(e?.message ?? String(e)) });
      return send(res, 500, { ok: false, error: "Could not gather status" });
    }
    return send(res, 200, { ok: true, status });
  }

  /**
   * `GET /api/threads?state=active|settled&q=<text>&bot=&backend=&branch=&pr=&id=&limit=`: the threads for the page's
   * Active Sessions and Settled Sessions tabs and their search (actions.listThreads), with each state's count.
   */
  async function handleThreads(req, res) {
    drain(req);
    if (!currentSession(req)) return refuse(res, 403, "no-session");
    touch();
    const params = new URL(String(req.url ?? ""), "http://127.0.0.1").searchParams;
    const text = (k) => {
      const v = params.get(k);
      return v && v.trim() ? v.trim().slice(0, 300) : undefined;
    };
    const state = text("state");
    if (state !== undefined && state !== "active" && state !== "settled" && state !== "all") return send(res, 400, { ok: false, error: "state is active, settled or all" });
    const limit = text("limit") === undefined ? undefined : Number(text("limit"));
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) return send(res, 400, { ok: false, error: "limit is a whole number of at least 1" });
    try {
      const out = await actions.listThreads({ state, q: text("q"), bot: text("bot"), backend: text("backend"), branch: text("branch"), pr: text("pr"), id: text("id"), limit });
      return send(res, 200, { ok: true, ...out });
    } catch (e) {
      log("setup-ui-threads-failed", { error: redactSecrets(e?.message ?? String(e)) });
      return send(res, 500, { ok: false, error: "Could not read the thread store" });
    }
  }

  async function handle(req, res) {
    if (!hostOk(req)) {
      drain(req);
      return send(res, 421, { ok: false, error: "Misdirected request" });
    }
    const pathname = String(req.url ?? "").split("?")[0];
    if (req.method === "POST" && pathname === "/api/save") return handleSave(req, res);
    if (req.method === "POST" && pathname === "/api/send-test") return handleSendTest(req, res);
    // Only the status page has the Remote Control checkbox; a bot's setup page can't change it.
    if (req.method === "POST" && pathname === "/api/remote-control" && mode === "status") return handleRemoteControl(req, res);
    if (req.method === "POST" && pathname === "/api/merge-method" && mode === "status" && actions.setMergeMethod) return handleMergeMethod(req, res);
    if (req.method === "POST" && pathname === "/api/thread-action" && mode === "status" && actions.threadAction) return handleThreadAction(req, res);
    if (req.method === "POST" && pathname === "/api/watcher" && mode === "status" && actions.watcherAction) return handleWatcher(req, res);
    if (req.method === "GET" && pathname === "/api/status") return handleStatus(req, res);
    if (req.method === "GET" && pathname === "/api/threads" && actions.listThreads) return handleThreads(req, res);
    drain(req);
    if (req.method === "GET" && pathname.startsWith("/s/")) return exchangeLink(res, pathname.slice(3));
    // Who is listening here: no secret, and not counted as a bad request.
    if (req.method === "GET" && pathname === "/ping") return send(res, 200, { ok: true, app: "grokbot-dispatcher-setup", pid, startedAt: startedIso });
    if (!currentSession(req)) return refuse(res, 404, "no-session");
    touch();
    if (req.method !== "GET") return send(res, 405, { ok: false, error: "Method not allowed" }, undefined, { Allow: "GET" });
    switch (pathname) {
      case "/":
        if (mode === "status") return send(res, 200, renderStatusPage({ csrfCookie: csrfCookie(), connector: actions.pageConnector?.() ?? null, connectorFixed: Boolean(actions.fixedConnector?.()) }), "text/html; charset=utf-8");
        return send(res, 200, renderPage({ bot, botName: actions.botName?.() ?? null, csrfCookie: csrfCookie(), connector: actions.pageConnector?.() ?? null, connectorFixed: Boolean(actions.fixedConnector?.()) }), "text/html; charset=utf-8");
      case "/app.css":
        return send(res, 200, PAGE_CSS, "text/css; charset=utf-8");
      case "/app.js":
        return send(res, 200, PAGE_JS, "text/javascript; charset=utf-8");
      default:
        return send(res, 404, { ok: false, error: "Not found" });
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      log("setup-ui-error", { error: redactSecrets(e?.message ?? String(e)) });
      if (!res.headersSent) send(res, 500, { ok: false, error: "Internal error" });
      else res.destroy();
    });
  });

  function start() {
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      // Explicitly the IPv4 loopback: never localhost (may resolve to ::1 or more), ::, 0.0.0.0 or a LAN address.
      server.listen({ host: "127.0.0.1", port: 0 }, () => {
        server.off("error", reject);
        port = server.address().port;
        token = random(32).toString("hex");
        const startedAt = now();
        startedIso = new Date(startedAt).toISOString();
        linkExpiresAt = startedAt + Math.min(LINK_MS, timeoutMs);
        const expiresAt = startedAt + timeoutMs;
        // An unused link ends the server when it expires; once used, the idle clock takes over.
        arm("link", linkExpiresAt - startedAt, "link-expired");
        arm("absolute", timeoutMs, "timeout");
        log("setup-ui-started", { port, mode, ...(bot ? { bot } : {}) });
        resolve({
          port,
          token,
          url: `http://127.0.0.1:${port}/s/${token}`,
          startedAt: startedIso,
          linkExpiresAt: new Date(linkExpiresAt).toISOString(),
          expiresAt: new Date(expiresAt).toISOString(),
        });
      });
    });
  }

  return { start, close, closed };
}
