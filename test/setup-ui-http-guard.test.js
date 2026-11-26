import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHttpGuard, MAX_BAD_REQUESTS, readJsonObject } from "../lib/setup-ui/http-guard.js";

const PORT = 4567;
const SESSION = { id: "a".repeat(64), csrf: "b".repeat(64) };
const ORIGIN = `http://127.0.0.1:${PORT}`;
const COOKIE = `gd_session_${PORT}=${SESSION.id}; gd_csrf_${PORT}=${SESSION.csrf}`;

/** A request as the guard reads it: headers, and the stream calls a drain makes. */
function fakeReq(headers = {}) {
  const req = new EventEmitter();
  req.headers = headers;
  req.resumed = false;
  req.destroyed = false;
  req.resume = () => (req.resumed = true);
  req.destroy = () => (req.destroyed = true);
  return req;
}

/** A response that records its one answer and fires `finish` once it is sent. */
function fakeRes() {
  const res = new EventEmitter();
  res.writeHead = (status, headers) => Object.assign(res, { status, headers });
  res.end = (text) => {
    res.body = JSON.parse(text);
    res.emit("finish");
  };
  return res;
}

const postHeaders = (over = {}) => ({ origin: ORIGIN, "content-type": "application/json", cookie: COOKIE, "x-csrf-token": SESSION.csrf, ...over });

function guard(opts = {}) {
  const logged = [];
  let tooMany = 0;
  const g = createHttpGuard({ port: () => PORT, session: () => SESSION, log: (event, fields) => logged.push({ event, ...fields }), onTooManyBad: () => tooMany++, ...opts });
  return { g, logged, tooMany: () => tooMany };
}

describe("setup UI http guard", () => {
  it("answers a request for another host 421 and drains it; lets its own loopback host through", () => {
    const { g } = guard();
    for (const host of [`127.0.0.1:${PORT}`, `LOCALHOST:${PORT}`]) assert.equal(g.misdirected(fakeReq({ host }), fakeRes()), false, host);
    for (const host of [undefined, "evil.example.com", `127.0.0.1:${PORT + 1}`, `[::1]:${PORT}`]) {
      const req = fakeReq(host ? { host } : {});
      const res = fakeRes();
      assert.equal(g.misdirected(req, res), true, String(host));
      assert.equal(res.status, 421);
      assert.deepEqual(res.body, { ok: false, error: "Misdirected request" });
      assert.equal(res.headers["X-Frame-Options"], "DENY");
      assert.ok(req.resumed);
    }
  });

  it("passes a POST with the exact Origin, JSON, the session and both CSRF copies", () => {
    const { g } = guard();
    assert.equal(g.guardPost(fakeReq(postHeaders({ origin: `http://localhost:${PORT}`, "content-type": "Application/JSON; charset=utf-8" })), fakeRes()), SESSION);
  });

  it("refuses a POST with a wrong Origin, type or CSRF copy 403 and one over the limit 413, before the session counts", () => {
    const cases = [
      [{ origin: "http://evil.example.com" }, 403, "Forbidden"],
      [{ origin: undefined }, 403, "Forbidden"],
      [{ "content-type": "text/plain" }, 403, "Forbidden"],
      [{ "content-length": String(16 * 1024 + 1) }, 413, "Request too large"],
      [{ "x-csrf-token": "c".repeat(64) }, 403, "Forbidden"],
      [{ cookie: `gd_session_${PORT}=${SESSION.id}; gd_csrf_${PORT}=${"c".repeat(64)}` }, 403, "Forbidden"],
    ];
    for (const [over, status, error] of cases) {
      const { g, logged } = guard();
      const req = fakeReq(postHeaders(over));
      const res = fakeRes();
      assert.equal(g.guardPost(req, res), null, JSON.stringify(over));
      assert.equal(res.status, status);
      assert.deepEqual(res.body, { ok: false, error });
      assert.ok(req.resumed, "the body is drained");
      assert.deepEqual(logged, [], "not counted as a bad request");
    }
    const { g } = guard();
    assert.equal(g.guardPost(fakeReq(postHeaders({ "content-length": String(64 * 1024) })), fakeRes(), 64 * 1024), SESSION, "a route's own limit");
  });

  it("counts a POST or GET with no session as a bad request, and calls onTooManyBad once the last one is answered", () => {
    const { g, logged, tooMany } = guard();
    const res = fakeRes();
    assert.equal(g.guardPost(fakeReq(postHeaders({ cookie: "" })), res), null);
    assert.equal(res.status, 403);
    assert.deepEqual(logged, [{ event: "setup-ui-refused", status: 403, why: "no-session", count: 1 }]);
    for (let i = 1; i < MAX_BAD_REQUESTS - 1; i++) assert.equal(g.guardGet(fakeReq({}), fakeRes()), null);
    assert.equal(tooMany(), 0);
    const last = fakeRes();
    let finishedFirst = false;
    last.on("finish", () => (finishedFirst = tooMany() === 0));
    g.refuse(last, 404, "bad-link");
    assert.deepEqual(last.body, { ok: false, error: "Not found" });
    assert.ok(finishedFirst, "the answer is sent before the guard gives up");
    assert.equal(tooMany(), 1);
    assert.equal(logged.length, MAX_BAD_REQUESTS);
  });

  it("finds the session only by its cookie, and none once the server has none", () => {
    assert.equal(guard().g.guardGet(fakeReq({ cookie: COOKIE }), fakeRes()), SESSION);
    assert.equal(guard().g.currentSession(fakeReq({ cookie: `gd_session_${PORT + 1}=${SESSION.id}` })), null);
    assert.equal(guard({ session: () => null }).g.currentSession(fakeReq({ cookie: COOKIE })), null);
  });

  it("hands out the session cookie HttpOnly and the CSRF cookie readable, both SameSite=Strict", () => {
    const { g } = guard();
    assert.equal(g.csrfCookie(), `gd_csrf_${PORT}`);
    assert.deepEqual(g.sessionCookies(SESSION), [
      `gd_session_${PORT}=${SESSION.id}; HttpOnly; SameSite=Strict; Path=/`,
      `gd_csrf_${PORT}=${SESSION.csrf}; SameSite=Strict; Path=/`,
    ]);
  });

  it("reads a JSON object body, and answers 413 over the limit and 400 for one that is not a JSON object", async () => {
    const read = async (chunks, max) => {
      const req = fakeReq();
      const res = fakeRes();
      const out = readJsonObject(req, res, max);
      for (const c of chunks) req.emit("data", Buffer.from(c));
      req.emit("end");
      return { out: await out, res };
    };
    assert.deepEqual((await read(['{"a":', "1}"])).out, { a: 1 });
    const big = await read(["x".repeat(10), "y"], 10);
    assert.equal(big.out, null);
    assert.equal(big.res.status, 413);
    for (const [body, error] of [["{", "Body is not valid JSON"], ["[1]", "Body must be a JSON object"], ["null", "Body must be a JSON object"]]) {
      const { out, res } = await read([body]);
      assert.equal(out, null);
      assert.equal(res.status, 400);
      assert.deepEqual(res.body, { ok: false, error });
    }
  });
});
