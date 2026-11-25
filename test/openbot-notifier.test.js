// The openbot connector: the signed request OpenBot's host verifies, what a retry keeps, what each answer means.
// No test sends a request: `fetch` is a fake that records what it was given.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { deliverWake } from "../lib/notify-send.js";
import { MAX_BODY_BYTES, buildBody, openbotEventType, openbotNotifier, validateSecret } from "../lib/notifiers/openbot.js";
import { deliveryIdFor, signBody } from "../lib/notifiers/openbot-id.js";
import { grokbotNotifier } from "../lib/notifiers/grokbot.js";
import { redactSecrets, redactStrict } from "../lib/redact.js";
import { toWake } from "../lib/wake/format.js";
import { READ_REASONS } from "../lib/wake/hints.js";
import { OPENBOT_SECRET, OPENBOT_URL, OTHER_OPENBOT_SECRET } from "./fixtures.js";

const ENTRY = { type: "openbot", url: OPENBOT_URL, secret: OPENBOT_SECRET };
const AT = "2026-10-30T09:00:00.000Z";
const NOW_S = 1_800_000_000;
const clock = (start = NOW_S) => {
  let s = start;
  return () => (s++) * 1000;
};
const payload = (extra = {}) => ({ bot: "CoreBot", threadId: "th_1", title: "Fix login", projectId: "proj_1", status: "completed", reason: "done", at: AT, usage: { left: 80 }, result: { text: "All done" }, ...extra });
const wakeOf = (extra) => toWake(payload(extra));

/** A fetch that records each request and answers from `answers` in turn (a function or a status). */
function fakeFetch(...answers) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)] ?? 202;
    if (typeof a === "function") return a();
    return { ok: a >= 200 && a < 300, status: a };
  };
  return { fetch: fn, calls };
}
const header = (call, name) => call.init.headers[name];
const sentData = (built) => JSON.parse(built.body.toString("utf8")).data;

describe("openbot signing secret", () => {
  it("accepts a routine's secret (whsec_ and base64url characters, 43 today) and trims it", () => {
    assert.equal(validateSecret(OPENBOT_SECRET), OPENBOT_SECRET);
    assert.equal(validateSecret(`  ${OPENBOT_SECRET}\n`), OPENBOT_SECRET);
  });

  it("is not tied to today's length: a longer secret works, and a notify.json entry from before a change keeps working", () => {
    const longer = `${OPENBOT_SECRET}${"Zz9_-".repeat(10)}`;
    assert.equal(validateSecret(longer), longer);
    assert.equal(openbotNotifier.normalizeConfig({ url: OPENBOT_URL, secret: longer }).secret, longer);
    assert.equal(validateSecret(OPENBOT_SECRET.slice(0, -1)), OPENBOT_SECRET.slice(0, -1));
  });

  it("refuses anything else without ever naming the value", () => {
    const bad = [
      "",
      "   ",
      "Bearer abc",
      "whsec_short",
      `whsec_${"a".repeat(257)}`,
      OPENBOT_SECRET.replace("whsec_", "whsec-"),
      OPENBOT_SECRET.replace("whsec_", ""),
      `${OPENBOT_SECRET}\n${OPENBOT_SECRET}`,
      `${OPENBOT_SECRET.slice(0, 20)} ${OPENBOT_SECRET.slice(21)}`,
      `${OPENBOT_SECRET.slice(0, -1)}+`,
    ];
    for (const value of bad) {
      assert.throws(
        () => validateSecret(value),
        (e) => /OpenBot signing secret/.test(e.message) && !e.message.includes(OPENBOT_SECRET.slice(8)),
        JSON.stringify(value.slice(0, 12)),
      );
    }
  });

  it("is redacted wherever text is: logs, errors and wakes", () => {
    for (const fn of [redactSecrets, redactStrict]) {
      for (const text of [`secret was ${OPENBOT_SECRET} here`, `x_${OPENBOT_SECRET}`, `abc${OPENBOT_SECRET}`, `whsec_${OPENBOT_SECRET.slice(6, 20)}`]) {
        const out = fn(text);
        assert.ok(!out.includes(OPENBOT_SECRET.slice(8, 20)), out);
        assert.match(out, /\[redacted\]/);
      }
    }
  });
});

describe("openbot config", () => {
  it("normalizes to { url, secret }; the URL is https (http only on this computer)", () => {
    assert.deepEqual(openbotNotifier.normalizeConfig({ url: OPENBOT_URL, secret: OPENBOT_SECRET, key: "ignored", header: "X-Other" }), { url: OPENBOT_URL, secret: OPENBOT_SECRET });
    assert.equal(openbotNotifier.normalizeConfig({ url: "http://127.0.0.1:9/hook", secret: OPENBOT_SECRET }).url, "http://127.0.0.1:9/hook");
    assert.throws(() => openbotNotifier.normalizeConfig({ url: "http://openbot.example.com/hook", secret: OPENBOT_SECRET }), /https/);
    assert.throws(() => openbotNotifier.normalizeConfig({ url: OPENBOT_URL, secret: "nope" }), /signing secret/);
    assert.throws(() => openbotNotifier.normalizeConfig({ url: "", secret: OPENBOT_SECRET }), /empty/);
  });

  it("describes itself with the host and the event type, never the path (the route) or the secret", () => {
    const d = openbotNotifier.describe(ENTRY);
    assert.deepEqual(d, { connector: "openbot", urlHost: "openbot.example.com", secretSet: true, eventType: "grokbot-dispatcher.wake.v1" });
    const text = JSON.stringify(d);
    assert.ok(!text.includes("routine_fake_route") && !text.includes(OPENBOT_SECRET.slice(8)));
  });

  it("the setup page and prompt use the connector's own words", () => {
    assert.equal(openbotNotifier.setup.label, "OpenBot");
    assert.deepEqual(openbotNotifier.fromSetup({ url: OPENBOT_URL, key: OPENBOT_SECRET }), { url: OPENBOT_URL, secret: OPENBOT_SECRET });
  });
});

describe("openbot signature", () => {
  // Made with an independent HMAC (Python's hmac), keyed with the secret string itself, and the base64-decoded key
  // OpenBot's Standard Webhooks format would use: the two differ, and only the first is this header's.
  const BODY = Buffer.from('{"type":"t","data":{"s":"é😀"}}', "utf8");
  it("is sha256= and the hex HMAC of '<timestamp>.<delivery id>.<body bytes>' keyed with the whole secret as UTF-8", () => {
    assert.equal(signBody(OPENBOT_SECRET, "1700000000", "gd1.vector", BODY), "sha256=28b1db366a9f4fc6d80e5aa11ebc0552786b96f619a31cd5cdd99c3b99526cf6");
    const decodedKey = Buffer.from(OPENBOT_SECRET.slice(6), "base64url");
    const wrong = createHmac("sha256", decodedKey).update("1700000000.gd1.vector.").update(BODY).digest("hex");
    assert.equal(wrong, "d30f31368ad9f01af7f35b0036ad0f1bc7beb9b369cd426ca38bbfd47ef59583");
    assert.notEqual(signBody(OPENBOT_SECRET, "1700000000", "gd1.vector", BODY), `sha256=${wrong}`);
  });

  it("changes with the secret, the timestamp, the delivery id and the body", () => {
    const base = signBody(OPENBOT_SECRET, "1", "a", BODY);
    for (const other of [signBody(OTHER_OPENBOT_SECRET, "1", "a", BODY), signBody(OPENBOT_SECRET, "2", "a", BODY), signBody(OPENBOT_SECRET, "1", "b", BODY), signBody(OPENBOT_SECRET, "1", "a", Buffer.from("{}"))]) {
      assert.notEqual(other, base);
    }
  });
});

describe("openbot request", () => {
  it("POSTs the envelope with the three headers, signed over exactly the bytes sent", async () => {
    const { fetch, calls } = fakeFetch(202);
    const wake = wakeOf({ title: "Fix login é😀" });
    const res = await openbotNotifier.deliver(wake, ENTRY, { fetch, now: () => NOW_S * 1000 + 999 });
    assert.deepEqual(res, { ok: true, status: 202 });
    assert.equal(calls.length, 1);
    const [{ url, init }] = calls;
    assert.equal(url, OPENBOT_URL);
    assert.equal(init.method, "POST");
    assert.equal(init.headers["Content-Type"], "application/json");
    assert.equal(header(calls[0], "x-openbot-timestamp"), String(NOW_S));
    assert.match(header(calls[0], "x-openbot-delivery-id"), /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/);
    // The body handed to fetch is bytes, and the signature is over those very bytes.
    assert.ok(Buffer.isBuffer(init.body));
    const expected = createHmac("sha256", OPENBOT_SECRET).update(`${NOW_S}.${header(calls[0], "x-openbot-delivery-id")}.`).update(init.body).digest("hex");
    assert.equal(header(calls[0], "x-openbot-signature"), `sha256=${expected}`);
    assert.ok(init.body.includes(Buffer.from("é😀", "utf8")));
  });

  it("the body is the event: a stable type, occurredAt, and the dispatcher's whole wake payload as data", async () => {
    const { fetch, calls } = fakeFetch(202);
    const wake = wakeOf({ question: { questions: [{ question: "Which?" }] }, resend: 2 });
    await openbotNotifier.deliver(wake, ENTRY, { fetch });
    const sent = JSON.parse(calls[0].init.body.toString("utf8"));
    assert.deepEqual(Object.keys(sent), ["type", "occurredAt", "data"]);
    assert.equal(sent.type, "grokbot-dispatcher.wake.v1");
    assert.equal(sent.type, openbotEventType(wake.version));
    assert.equal(sent.occurredAt, AT);
    assert.deepEqual(sent.data, wake.payload, "everything the wake carries, its hints included");
    assert.ok("readNeeded" in sent.data && "next" in sent.data);
    assert.ok(!("version" in sent.data), "the version is in the type, not in the data");
  });

  it("leaves occurredAt out when the wake has no usable time (OpenBot uses the receipt time)", async () => {
    const { fetch, calls } = fakeFetch(202);
    await openbotNotifier.deliver(wakeOf({ at: "not a time" }), ENTRY, { fetch });
    await openbotNotifier.deliver(wakeOf({ at: undefined }), ENTRY, { fetch });
    for (const c of calls) assert.ok(!("occurredAt" in JSON.parse(c.init.body.toString("utf8"))));
  });

  it("never follows a redirect with the signed body, and bounds the wait", async () => {
    const { fetch, calls } = fakeFetch(302);
    const res = await openbotNotifier.deliver(wakeOf(), ENTRY, { fetch });
    assert.equal(calls[0].init.redirect, "manual");
    assert.ok(calls[0].init.signal instanceof AbortSignal);
    assert.deepEqual(res, { ok: false, retryable: false, status: 302, error: "HTTP 302" });
  });

  it("puts the secret nowhere in the request but the signature", async () => {
    const { fetch, calls } = fakeFetch(202);
    await openbotNotifier.deliver(wakeOf(), ENTRY, { fetch });
    const { init } = calls[0];
    const everything = JSON.stringify(init.headers) + init.body.toString("utf8") + calls[0].url;
    assert.ok(!everything.includes(OPENBOT_SECRET.slice(8)));
  });
});

describe("openbot delivery id", () => {
  it("is the same for every attempt and rebuild of a wake: usage, result and hints may differ", () => {
    const a = wakeOf();
    const b = wakeOf({ usage: { left: 12 }, result: { text: "Different text" }, title: "Renamed", foldedEnds: [{ status: "failed" }] });
    assert.equal(deliveryIdFor(a), deliveryIdFor(b));
    assert.equal(deliveryIdFor(a), deliveryIdFor(structuredClone(a)));
  });

  it("differs for another bot, thread, status or time, a re-send, a final wake and each job-cap wake", () => {
    const ids = new Set([
      deliveryIdFor(wakeOf()),
      deliveryIdFor(wakeOf({ bot: "KitBot" })),
      deliveryIdFor(wakeOf({ threadId: "th_2" })),
      deliveryIdFor(wakeOf({ status: "failed" })),
      deliveryIdFor(wakeOf({ reason: "other" })),
      deliveryIdFor(wakeOf({ at: "2026-10-30T09:00:01.000Z" })),
      deliveryIdFor(wakeOf({ resend: 1 })),
      deliveryIdFor(wakeOf({ resend: 2 })),
      deliveryIdFor(wakeOf({ final: true })),
      deliveryIdFor(wakeOf({ capWake: 1 })),
      deliveryIdFor(wakeOf({ capWake: 2 })),
      deliveryIdFor(wakeOf({ merge: { repo: "r", pr: 7, headSha: "abc", outcome: "merged" } })),
      deliveryIdFor(wakeOf({ merge: { repo: "r", pr: 8, headSha: "abc", outcome: "merged" } })),
      deliveryIdFor(wakeOf({ merge: { repo: "r", pr: 7, headSha: "abc", outcome: "queued" } })),
    ]);
    assert.equal(ids.size, 14);
  });

  it("is valid for OpenBot: a letter or digit first, then letters, digits and . _ : -, at most 256", () => {
    const id = deliveryIdFor(wakeOf());
    assert.match(id, /^gd1\.[0-9a-f]{64}$/);
    assert.ok(id.length <= 256);
    assert.equal(deliveryIdFor({}), deliveryIdFor({ version: undefined, payload: undefined }));
    assert.match(deliveryIdFor({}), /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/);
  });

  it("a wake with no time of its own is told from another by its other plain values, not merged with it", () => {
    const bare = (extra) => ({ version: 1, payload: { bot: "CoreBot", status: "merge-result", reason: "merge", ...extra } });
    assert.notEqual(deliveryIdFor(bare({ x: 1 })), deliveryIdFor(bare({ x: 2 })));
    assert.notEqual(deliveryIdFor(bare({ reason: "a" })), deliveryIdFor(bare({ reason: "b" })));
    assert.equal(deliveryIdFor(bare({ title: "One", next: "a", readNeeded: true })), deliveryIdFor(bare({ title: "Two", next: "b", readNeeded: false })), "title and hints are not identity");
    assert.equal(deliveryIdFor(bare({ x: 1, usage: { left: 1 } })), deliveryIdFor(bare({ x: 1, usage: { left: 9 } })), "nested blocks are not identity");
  });

  it("a scope gives a different id for the same wake (notify test never uses up the real delivery's)", () => {
    const wake = wakeOf();
    assert.notEqual(deliveryIdFor(wake, "notify-test:1"), deliveryIdFor(wake));
    assert.notEqual(deliveryIdFor(wake, "notify-test:1"), deliveryIdFor(wake, "notify-test:2"));
    assert.equal(deliveryIdFor(wake, "notify-test:1"), deliveryIdFor(structuredClone(wake), "notify-test:1"));
    assert.match(deliveryIdFor(wake, "notify-test:1"), /^gd1\.[0-9a-f]{64}$/);
  });

  it("deliver uses the scope it is given", async () => {
    const { fetch, calls } = fakeFetch(202);
    await openbotNotifier.deliver(wakeOf(), ENTRY, { fetch });
    await openbotNotifier.deliver(wakeOf(), ENTRY, { fetch, deliveryScope: "notify-test:7" });
    assert.notEqual(header(calls[0], "x-openbot-delivery-id"), header(calls[1], "x-openbot-delivery-id"));
    assert.equal(header(calls[1], "x-openbot-delivery-id"), deliveryIdFor(wakeOf(), "notify-test:7"));
  });

  it("carries no readable thread, bot or title", () => {
    const id = deliveryIdFor(wakeOf());
    assert.ok(!/th_1|CoreBot|Fix login/.test(id));
  });
});

describe("openbot retries (the watcher's loop, not the connector's)", () => {
  it("each attempt is signed afresh (new timestamp) and keeps the delivery id", async () => {
    const { fetch, calls } = fakeFetch(503, 503, 202);
    const res = await deliverWake(ENTRY, wakeOf(), { fetch, now: clock(), sleep: async () => {}, retryDelaysMs: [1, 1] });
    assert.deepEqual(res, { ok: true, status: 202, attempts: 3 });
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map((c) => header(c, "x-openbot-timestamp")), [String(NOW_S), String(NOW_S + 1), String(NOW_S + 2)]);
    assert.equal(new Set(calls.map((c) => header(c, "x-openbot-delivery-id"))).size, 1);
    assert.equal(new Set(calls.map((c) => header(c, "x-openbot-signature"))).size, 3, "a new timestamp signs differently");
    for (const c of calls) {
      const ts = header(c, "x-openbot-timestamp");
      assert.equal(header(c, "x-openbot-signature"), signBody(OPENBOT_SECRET, ts, header(c, "x-openbot-delivery-id"), c.init.body));
    }
  });

  it("a later round (the watcher rebuilds the payload) keeps the delivery id, so a delivery that landed is a duplicate", async () => {
    const first = fakeFetch(202);
    const again = fakeFetch(200);
    await deliverWake(ENTRY, wakeOf(), { fetch: first.fetch });
    const res = await deliverWake(ENTRY, wakeOf({ usage: { left: 3 }, result: { text: "rebuilt" } }), { fetch: again.fetch });
    assert.equal(header(first.calls[0], "x-openbot-delivery-id"), header(again.calls[0], "x-openbot-delivery-id"));
    assert.deepEqual(res, { ok: true, status: 200, attempts: 1 }, "200 (duplicate) counts as delivered");
  });
});

describe("openbot answers", () => {
  const answer = async (status) => openbotNotifier.deliver(wakeOf(), ENTRY, { fetch: fakeFetch(status).fetch });

  it("retries the statuses Grok Bot's connector retries: one rule for both", async () => {
    for (const status of [400, 401, 404, 408, 413, 415, 425, 429, 500, 502, 503, 504]) {
      const grok = await grokbotNotifier.deliver(wakeOf(), { url: OPENBOT_URL, key: "k", header: "Authorization" }, { fetch: fakeFetch(status).fetch });
      assert.equal((await answer(status)).retryable, grok.retryable, String(status));
    }
  });

  it("202 accepted and 200 duplicate are delivered, and so is any other 2xx a proxy may answer", async () => {
    assert.deepEqual(await answer(202), { ok: true, status: 202 });
    assert.deepEqual(await answer(200), { ok: true, status: 200 });
    assert.deepEqual(await answer(201), { ok: true, status: 201 });
    assert.deepEqual(await answer(204), { ok: true, status: 204 });
  });

  it("429 and 5xx (503: host offline or busy) are tried again later", async () => {
    for (const status of [429, 500, 503, 408]) assert.deepEqual(await answer(status), { ok: false, retryable: true, status, error: `HTTP ${status}` }, String(status));
  });

  it("400, 401, 404, 413 and 415 are final: the wake is not sent again as it is", async () => {
    for (const status of [400, 401, 404, 413, 415]) assert.deepEqual(await answer(status), { ok: false, retryable: false, status, error: `HTTP ${status}` }, String(status));
    const { fetch, calls } = fakeFetch(401, 202);
    const res = await deliverWake(ENTRY, wakeOf(), { fetch, sleep: async () => {}, retryDelaysMs: [1, 1] });
    assert.deepEqual(res, { ok: false, status: 401, attempts: 1, error: "HTTP 401", permanent: true });
    assert.equal(calls.length, 1);
  });

  it("lets go of the answer's body, whatever the status", async () => {
    for (const status of [202, 200, 401, 503]) {
      let cancelled = 0;
      const { fetch } = fakeFetch(() => ({ ok: status < 300, status, body: { cancel: async () => cancelled++ } }));
      await openbotNotifier.deliver(wakeOf(), ENTRY, { fetch });
      assert.equal(cancelled, 1, String(status));
    }
    const { fetch } = fakeFetch(() => ({ ok: true, status: 202, body: { cancel: async () => Promise.reject(new Error("closed")) } }));
    assert.deepEqual(await openbotNotifier.deliver(wakeOf(), ENTRY, { fetch }), { ok: true, status: 202 });
  });

  it("a 401 is final, unless the answer's Date shows this computer's clock is outside the host's 5 minute window: then it is tried again", async () => {
    const now = () => Date.parse("2026-10-30T09:00:00Z");
    const with401 = (date) => ({ ok: false, status: 401, headers: { get: (k) => (k === "date" && date ? date : null) } });
    const deliver = (date) => openbotNotifier.deliver(wakeOf(), ENTRY, { fetch: fakeFetch(() => with401(date)).fetch, now });
    assert.deepEqual(await deliver("Fri, 30 Oct 2026 09:00:30 GMT"), { ok: false, retryable: false, status: 401, error: "HTTP 401" }, "30 s off: a wrong secret");
    assert.deepEqual(await deliver(undefined), { ok: false, retryable: false, status: 401, error: "HTTP 401" }, "no Date");
    assert.deepEqual(await deliver("garbage"), { ok: false, retryable: false, status: 401, error: "HTTP 401" });
    assert.deepEqual(await deliver("Fri, 30 Oct 2026 09:04:00 GMT"), { ok: false, retryable: false, status: 401, error: "HTTP 401" }, "4 minutes off: the host accepts that, so the secret is wrong");
    assert.deepEqual(await deliver("Fri, 30 Oct 2026 09:10:00 GMT"), { ok: false, retryable: true, status: 401, error: "HTTP 401 (clock)" });
    assert.deepEqual(await deliver("Fri, 30 Oct 2026 08:50:00 GMT"), { ok: false, retryable: true, status: 401, error: "HTTP 401 (clock)" });
    // Through the watcher's loop: retried, then delivered once the clock is right.
    let calls = 0;
    const fetch = async () => (++calls < 3 ? with401("Fri, 30 Oct 2026 09:10:00 GMT") : { ok: true, status: 202 });
    assert.deepEqual(await deliverWake(ENTRY, wakeOf(), { fetch, now, sleep: async () => {}, retryDelaysMs: [1, 1] }), { ok: true, status: 202, attempts: 3 });
  });

  it("a network failure and a timeout are retryable, with short fixed errors", async () => {
    const boom = () => {
      throw new Error(`connect failed for ${OPENBOT_URL} using ${OPENBOT_SECRET}`);
    };
    const net = await openbotNotifier.deliver(wakeOf(), ENTRY, { fetch: fakeFetch(boom).fetch });
    assert.deepEqual(net, { ok: false, retryable: true, error: "network error" });
    const slow = () => {
      throw Object.assign(new Error("slow"), { name: "TimeoutError" });
    };
    assert.deepEqual(await openbotNotifier.deliver(wakeOf(), ENTRY, { fetch: fakeFetch(slow).fetch }), { ok: false, retryable: true, error: "timeout" });
  });

  it("the setup test says what each answer means", () => {
    const say = (res) => openbotNotifier.failureMessage(res);
    assert.match(say({ status: 401 }), /secret is wrong, or .*clock/);
    assert.match(say({ status: 403 }), /refused the request \(HTTP 403\): check the signing secret/);
    assert.match(say({ status: 404 }), /doesn't know this URL/);
    assert.match(say({ status: 503 }), /offline or busy/);
    assert.match(say({ status: 413 }), /too large/);
    assert.match(say({ status: 401, error: "HTTP 401 (clock)" }), /clock is more than 5 minutes off/);
    assert.match(say({ status: 418 }), /HTTP 418/);
  });
});

describe("openbot size limit (64 KiB)", () => {
  const big = (n) => "x".repeat(n);

  it("a wake that fits is sent whole, with no trim marks", () => {
    const built = buildBody(wakeOf());
    assert.deepEqual(built.omitted, []);
    assert.ok(built.body.length <= MAX_BODY_BYTES);
    assert.equal("omitted" in sentData(built), false);
    assert.equal(sentData(built).readNeeded, wakeOf().payload.readNeeded, "its own hints stand");
  });

  it("over the limit, bulky blocks are left out, in a fixed order, and `omitted` says which", async () => {
    const wake = wakeOf({ result: { text: big(40_000) }, pooled: [{ threadId: "th_2", result: { text: big(30_000) } }] });
    const built = buildBody(wake);
    assert.deepEqual(built.omitted, ["pooled"]);
    const data = sentData(built);
    assert.deepEqual(data.omitted, ["pooled"]);
    assert.equal(data.result.text.length, 40_000, "what could stay, stays");
    assert.ok(built.body.length <= MAX_BODY_BYTES);
    const { fetch, calls } = fakeFetch(202);
    assert.equal((await openbotNotifier.deliver(wake, ENTRY, { fetch })).ok, true);
    assert.ok(calls[0].init.body.length <= MAX_BODY_BYTES);
    assert.equal(header(calls[0], "x-openbot-signature"), signBody(OPENBOT_SECRET, header(calls[0], "x-openbot-timestamp"), header(calls[0], "x-openbot-delivery-id"), calls[0].init.body));
  });

  it("a wake with something left out always tells the bot to read, even when its hints said it need not", () => {
    const wake = wakeOf({ readNeeded: false, result: { text: big(70_000) } });
    assert.equal(wake.payload.readNeeded, wakeOf({}).payload.readNeeded);
    for (const extra of [{ jobs: [{ x: big(70_000) }] }, { pooled: [{ x: big(70_000) }] }, { group: { members: [{ threadId: "th_2", result: { text: big(70_000) } }] } }, { foldedEnds: [{ x: big(70_000) }] }]) {
      const built = buildBody(wakeOf(extra));
      const data = sentData(built);
      assert.equal(built.omitted.length, 1, JSON.stringify(Object.keys(extra)));
      assert.equal(data.readNeeded, true, JSON.stringify(Object.keys(extra)));
      const own = wakeOf(extra).payload;
      assert.equal(data.readReason, own.readNeeded ? own.readReason : READ_REASONS.trimmed, "a reason it already had stands");
      assert.equal(READ_REASONS.trimmed, "payload-trimmed");
    }
  });

  it("the id does not change when blocks are left out", () => {
    assert.equal(deliveryIdFor(wakeOf({ result: { text: big(70_000) } })), deliveryIdFor(wakeOf()));
  });

  it("a wake carrying a different set of other threads' ends has its own id; the same set in any order keeps it", () => {
    const b = { threadId: "th_2", status: "completed", at: AT, runId: "r2" };
    const c = { threadId: "th_3", status: "failed", at: AT, runId: "r3" };
    const one = deliveryIdFor(wakeOf({ pooled: [b] }));
    assert.notEqual(one, deliveryIdFor(wakeOf()), "carrying an end is not the bare wake");
    assert.notEqual(deliveryIdFor(wakeOf({ pooled: [b, c] })), one, "a newly pooled end is not the earlier delivery's duplicate");
    assert.equal(deliveryIdFor(wakeOf({ pooled: [b, c] })), deliveryIdFor(wakeOf({ pooled: [c, b] })));
    assert.equal(deliveryIdFor(wakeOf({ pooled: [{ ...b, result: { text: "rebuilt" } }] })), one, "what a retry rebuilds is not identity");
    const member = (state) => ({ threadId: "th_4", state, status: state === "carried" ? "completed" : null });
    assert.notEqual(deliveryIdFor(wakeOf({ group: { name: "g", members: [member("working")] } })), deliveryIdFor(wakeOf({ group: { name: "g", members: [member("carried")] } })));
  });

  it("only what is needed is left out: a big block alone goes, the small blocks stay", () => {
    const built = buildBody(wakeOf({ foldedEnds: [{ status: "failed", x: big(70_000) }], jobs: [{ cmd: "sleep" }] }));
    assert.deepEqual(built.omitted, ["foldedEnds"]);
    const data = sentData(built);
    assert.deepEqual(data.usage, { left: 80 });
    assert.deepEqual(data.jobs, [{ cmd: "sleep" }]);
  });

  it("the step that loses least while fixing the excess goes; when none does alone, the one that saves most", () => {
    const member = (n) => ({ threadId: "th_2", state: "carried", result: { text: big(n) } });
    // 4 x 25 KB: no block alone is enough, so the biggest saving (a whole block) goes, then the least of those that fix the rest.
    const wake = wakeOf({ pooled: [{ threadId: "th_3", result: { text: big(25_000) } }], group: { name: "g", members: [member(25_000)] }, foldedEnds: [{ status: "failed", x: big(26_000) }], result: { text: big(25_000) } });
    assert.deepEqual(buildBody(wake).omitted, ["foldedEnds", "group"]);
    // Both enough alone: the one that loses less goes (the carried wake's 20 KB, not this thread's 40 KB result).
    assert.deepEqual(buildBody(wakeOf({ pooled: [{ threadId: "th_3", result: { text: big(25_000) } }], result: { text: big(45_000) } })).omitted, ["pooled"]);
  });

  it("what marking a cut adds is counted: a step that only just covers the excess is not taken for enough", () => {
    // Over by 100 bytes; cutting the carried wake saves a little more than that, but not once `omitted` and the read
    // hints are added, so the earlier turns' ends (which do fix it) go alone and the carried wake is left whole.
    const pooled = [{ threadId: "th_2", status: "completed", at: AT, result: { text: big(120) } }];
    const sized = (pad) => wakeOf({ pooled, foldedEnds: [{ status: "failed", x: big(3_000) }], extra: big(pad) });
    const bytesOf = (w) => Buffer.byteLength(JSON.stringify({ type: openbotEventType(1), occurredAt: AT, data: w.payload }));
    const wake = sized(MAX_BODY_BYTES + 100 - bytesOf(sized(0)));
    assert.equal(bytesOf(wake), MAX_BODY_BYTES + 100);
    const built = buildBody(wake);
    assert.deepEqual(built.omitted, ["foldedEnds"]);
    assert.equal(sentData(built).pooled[0].result.text.length, 120);
  });

  it("of the steps enough alone, the one that loses least goes: a small usage block before the run's result", () => {
    const sized = (pad) => wakeOf({ usage: { left: 80, detail: big(6_000) }, result: { text: big(60_000) }, extra: big(pad) });
    const bytesOf = (w) => Buffer.byteLength(JSON.stringify({ type: openbotEventType(1), occurredAt: AT, data: w.payload }));
    const wake = sized(MAX_BODY_BYTES + 2_000 - bytesOf(sized(0)));
    const built = buildBody(wake);
    assert.deepEqual(built.omitted, ["usage"]);
    assert.equal(sentData(built).result.text.length, 60_000, "the final message goes out whole");
  });

  it("in the last resorts a big question is shortened, not dropped, and the wake says its question is incomplete", () => {
    const built = buildBody(wakeOf({ status: "question-pending", question: { questions: [{ question: big(70_000) }] }, result: undefined }));
    const data = sentData(built);
    assert.ok(built.body.length <= MAX_BODY_BYTES);
    assert.ok(built.omitted.includes("question"));
    assert.ok(data.question.questions[0].question.length > 0 && data.question.questions[0].question.length <= 2_000);
    assert.equal(data.readNeeded, true);
    assert.equal(data.readReason, READ_REASONS.question);
  });

  it("an untitled thread's line is not taken for a cut one", () => {
    const pooled = [{ threadId: "th_2", status: "completed", at: AT }];
    const wake = wakeOf({ title: null, pooled, question: { q: big(70_000) } });
    assert.equal(wake.payload.threads[0].title, null);
    const built = buildBody(wake);
    assert.equal(built.omitted.includes("threads"), false, JSON.stringify(built.omitted));
  });

  it("a block kept whole in the last resorts is not named in omitted", () => {
    const members = [{ threadId: "th_2", title: "Docs", state: "carried", status: "completed", at: AT }, { threadId: "th_3", title: "API", state: "working" }];
    const built = buildBody(wakeOf({ group: { name: "g", complete: false, members }, question: { q: big(70_000) } }));
    const data = sentData(built);
    assert.ok(built.omitted.includes("question"));
    assert.equal(built.omitted.includes("group"), false, JSON.stringify(built.omitted));
    assert.deepEqual(data.group, { name: "g", complete: false, members });
  });

  it("a carried block is judged by what cutting it saves, not by its size: carried wakes with small results are left whole", () => {
    // The pooled block is big (its own small blocks) but its results are small, so cutting it would not fix the excess.
    const pooled = Array.from({ length: 4 }, (_, i) => ({ threadId: `th_p${i}`, status: "completed", question: { q: big(2_500) }, result: { text: "small" } }));
    const built = buildBody(wakeOf({ pooled, foldedEnds: [{ status: "failed", x: big(60_000) }] }));
    assert.deepEqual(built.omitted, ["foldedEnds"]);
    const data = sentData(built);
    assert.ok(data.pooled.every((e) => e.result?.text === "small" && e.readReason !== READ_REASONS.trimmed));
  });

  it("the last resorts keep a line for every thread a wake covers and every group member, however many", () => {
    const huge = big(70_000);
    const pooled = Array.from({ length: 30 }, (_, i) => ({ threadId: `th_p${i}`, status: "completed", at: AT, question: { q: big(3_000) } }));
    const members = Array.from({ length: 12 }, (_, i) => ({ threadId: `th_m${i}`, state: "carried", status: "failed", at: AT, result: { text: "r" } }));
    const built = buildBody(wakeOf({ pooled, group: { name: "g", complete: true, members }, question: { q: huge } }));
    const data = sentData(built);
    assert.ok(built.body.length <= MAX_BODY_BYTES);
    assert.equal(data.threads.length, 31, "its own line and one per pooled wake");
    assert.deepEqual(data.threads.slice(1).map((t) => t.threadId), pooled.map((p) => p.threadId));
    assert.equal("threadsCut" in data, false);
    assert.deepEqual(data.group.members.map((m) => [m.threadId, m.state]), members.map((m) => [m.threadId, "carried"]));
    assert.equal(data.group.name, "g");
  });

  it("with more carried threads than fit, as many lines as fit and threadsCut says how many are missing", () => {
    const id = (i) => `th_${String(i).padStart(90, "0")}`;
    const pooled = Array.from({ length: 1500 }, (_, i) => ({ threadId: id(i), status: "completed" }));
    const built = buildBody(wakeOf({ pooled, result: { text: big(10) } }));
    const data = sentData(built);
    assert.ok(built.body.length <= MAX_BODY_BYTES);
    assert.ok(data.threads.length > 0 && data.threadsCut > 0);
    assert.equal(data.threads.length + data.threadsCut, 1501);
    // The most that fit, not the first halving that does (1501 halved twice is 375).
    assert.ok(data.threads.length > 400, `${data.threads.length} lines`);
    assert.ok(MAX_BODY_BYTES - built.body.length < 200, `${MAX_BODY_BYTES - built.body.length} bytes to spare`);
    assert.equal(data.readNeeded, true);
  });

  it("other threads' wakes are cut to their routing fields, not lost: the bot still learns which ended and how", () => {
    const pooled = [{ threadId: "th_2", title: "Docs", status: "failed", reason: "run-ended", at: AT, next: "failed: read", result: { text: big(40_000) } }, { threadId: "th_3", status: "completed", at: AT, question: { questions: [{ question: "Which?" }] }, result: { text: big(40_000) } }];
    const wake = wakeOf({ pooled, result: { text: "main" } });
    const data = sentData(buildBody(wake));
    assert.deepEqual(data.omitted, ["pooled"]);
    assert.deepEqual(data.pooled.map((e) => [e.threadId, e.status]), [["th_2", "failed"], ["th_3", "completed"]]);
    assert.equal(data.pooled[0].title, "Docs");
    assert.deepEqual(data.pooled[1].question, { questions: [{ question: "Which?" }] }, "a small question stays");
    assert.ok(data.pooled.every((e) => !("result" in e) && e.readNeeded === true));
    // A carried wake that already needed a read keeps its own reason; one that did not says it was trimmed.
    assert.deepEqual(data.pooled.map((e) => e.readReason), wake.payload.pooled.map((e) => (e.readNeeded ? e.readReason : READ_REASONS.trimmed)));
    assert.ok(data.pooled.some((e) => e.readReason !== READ_REASONS.trimmed), "this case has a reason of its own to keep");
    assert.equal(data.result.text, "main", "this thread's own result stays");
  });

  it("a pooled wake's threads list stays first, whole when other blocks are cut and cut down only in the last resorts", () => {
    const pooled = [{ threadId: "th_2", title: "Docs", status: "failed", at: AT, result: { text: big(40_000) } }];
    const trimmed = sentData(buildBody(wakeOf({ pooled, result: { text: big(30_000) } })));
    assert.equal(Object.keys(trimmed)[0], "threads");
    assert.deepEqual(trimmed.threads.map((t) => t.threadId), ["th_1", "th_2"]);
    assert.ok(!trimmed.omitted.includes("threads"));
    // Every block too big to keep: the routing level keeps the threads list, its own line first.
    const huge = big(70_000);
    const built = buildBody(wakeOf({ pooled, title: huge, question: { q: huge }, result: { text: huge } }));
    const data = sentData(built);
    assert.ok(built.body.length <= MAX_BODY_BYTES);
    assert.equal(Object.keys(data)[0], "threads");
    assert.deepEqual(data.threads.map((t) => [t.threadId, t.status]), [["th_1", "completed"], ["th_2", "failed"]]);
    assert.ok(data.threads.every((t) => (t.title ?? "").length <= 500));
    assert.match(data.next, /covers 2 threads/);
  });

  it("group members lose their results, not their place", () => {
    const members = [{ threadId: "th_2", title: "Docs", state: "carried", status: "completed", result: { text: big(70_000) } }, { threadId: "th_3", state: "working" }];
    const data = sentData(buildBody(wakeOf({ group: { name: "g", complete: false, members } })));
    assert.deepEqual(data.omitted, ["group"]);
    assert.deepEqual(data.group.members, [{ threadId: "th_2", title: "Docs", state: "carried", status: "completed", readNeeded: true, readReason: READ_REASONS.trimmed }, { threadId: "th_3", state: "working" }]);
    assert.equal(data.group.name, "g");
  });

  it("what is not the problem is left whole: a big block goes alone, small pooled wakes and group members stay", () => {
    const pooled = [{ threadId: "th_2", status: "failed", result: { text: "small" }, extra: "kept whole" }];
    const group = { name: "g", members: [{ threadId: "th_3", result: { text: "small" } }] };
    const built = buildBody(wakeOf({ pooled, group, foldedEnds: [{ status: "failed", x: big(70_000) }] }));
    assert.deepEqual(built.omitted, ["foldedEnds"]);
    const data = sentData(built);
    assert.equal(data.pooled[0].extra, "kept whole");
    assert.deepEqual(data.pooled[0].result, { text: "small" });
    assert.notEqual(data.pooled[0].readReason, "not cut, so not marked");
    assert.deepEqual(data.group.members[0].result, { text: "small" });
  });

  it("a group member that is not an object, or has nothing to cut, never stops a wake being trimmed", () => {
    const members = [null, "x", 7, { threadId: "th_2", foldedEnds: [], result: {} }, { threadId: "th_3", result: { text: big(70_000) } }];
    const built = buildBody(wakeOf({ group: { name: "g", members } }));
    assert.deepEqual(built.omitted, ["group"]);
    assert.deepEqual(sentData(built).group.members, [null, "x", 7, { threadId: "th_2", foldedEnds: [], result: {} }, { threadId: "th_3", readNeeded: true, readReason: READ_REASONS.trimmed }], "a cut member says so; the others are left as they were");
    assert.deepEqual(buildBody(wakeOf({ group: { members: [null, { threadId: "th_2", foldedEnds: [], result: {} }] }, foldedEnds: [{ x: big(70_000) }] })).omitted, ["foldedEnds"], "nothing to cut in the group: it is not named");
  });

  it("an empty block is not counted as cut: only what is really left out is named", () => {
    const built = buildBody(wakeOf({ pooled: [], foldedEnds: [], jobs: [], usage: { x: big(70_000) } }));
    assert.deepEqual(built.omitted, ["usage"]);
    assert.deepEqual(sentData(built).omitted, ["usage"]);
  });

  it("every attempt of a wake sends the same bytes, built once", () => {
    const wake = wakeOf({ result: { text: big(70_000) } });
    assert.equal(buildBody(wake), buildBody(wake));
    assert.equal(buildBody(wake).body, buildBody(wake).body);
  });

  it("a wake no JSON can hold is a final failure, not a retry of the same bytes", async () => {
    const { fetch, calls } = fakeFetch(202);
    const res = await openbotNotifier.deliver(wakeOf({ n: 10n }), ENTRY, { fetch });
    assert.deepEqual(res, { ok: false, retryable: false, error: "wake not encodable" });
    assert.equal(calls.length, 0);
  });

  it("a question or approval too big for any of that is still delivered: routing fields and small blocks, the rest named", async () => {
    const wake = wakeOf({ status: "question-pending", question: { questions: [{ question: big(70_000) }] }, approval: { kind: "command", detail: "ls" }, title: big(80_000), merge: { pr: 7, repo: "r", outcome: "queued" }, plan: { text: "p" } });
    const built = buildBody(wake);
    assert.ok(built.body.length <= MAX_BODY_BYTES);
    const data = sentData(built);
    assert.equal(data.status, "question-pending");
    assert.equal(data.threadId, "th_1");
    assert.equal(data.title.length, 500, "a long string is cut");
    assert.deepEqual(data.approval, { kind: "command", detail: "ls" }, "a small block stays");
    assert.deepEqual(data.merge, { pr: 7, repo: "r", outcome: "queued" });
    assert.ok(data.question.questions[0].question.length <= 2_000, "the one too big to fit is shortened, not dropped");
    assert.ok(data.omitted.includes("question") && data.omitted.includes("result") && data.omitted.includes("plan"));
    assert.ok(!data.omitted.includes("approval") && !data.omitted.includes("threadId"));
    assert.equal(data.readNeeded, true);
    assert.equal(data.readReason, READ_REASONS.question, "a shortened question says so");
    assert.ok("next" in data, "the hint stays");
    const { fetch, calls } = fakeFetch(202);
    assert.equal((await openbotNotifier.deliver(wake, ENTRY, { fetch })).ok, true);
    assert.equal(calls.length, 1);
    assert.equal(header(calls[0], "x-openbot-delivery-id"), deliveryIdFor(wake));
  });

  it("the minimal form fits however much is thrown at it: multi-byte text, control characters that grow six-fold, every field huge", () => {
    const worst = { multibyte: "é😀日".repeat(30_000), control: "\u0001\"\\".repeat(30_000) };
    for (const [kind, text] of Object.entries(worst)) {
      const payload = { bot: text, threadId: text, title: text, projectId: text, status: text, reason: text, at: text, resend: 3, final: true, capWake: 2, next: text, question: { q: text }, approval: { d: text }, merge: { m: text }, auth: { a: text }, result: { text }, pooled: Array.from({ length: 200 }, () => ({ threadId: text, status: text, at: text, next: text })), threads: Array.from({ length: 201 }, () => ({ threadId: text, title: text, status: text, next: text })) };
      const built = buildBody({ version: 1, payload });
      assert.ok(built.body.length <= MAX_BODY_BYTES, `${kind}: ${built.body.length} bytes`);
      const data = sentData(built);
      assert.equal(data.readNeeded, true, kind);
      for (const name of ["question", "approval", "merge", "auth", "result"]) assert.ok(built.omitted.includes(name), `${kind}: ${name}`);
    }
  });
});
