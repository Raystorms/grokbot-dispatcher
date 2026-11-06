// The openbot connector: the signed request OpenBot's host verifies, what a retry keeps, what each answer means.
// No test sends a request: `fetch` is a fake that records what it was given.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { deliverWake } from "../lib/notify-send.js";
import { MAX_BODY_BYTES, buildBody, deliveryIdFor, openbotEventType, openbotNotifier, signBody, validateSecret } from "../lib/notifiers/openbot.js";
import { redactSecrets, redactStrict } from "../lib/redact.js";
import { toWake } from "../lib/wake/format.js";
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

describe("openbot signing secret", () => {
  it("accepts a routine's secret (whsec_ and 43 base64url characters) and trims it", () => {
    assert.equal(validateSecret(OPENBOT_SECRET), OPENBOT_SECRET);
    assert.equal(validateSecret(`  ${OPENBOT_SECRET}\n`), OPENBOT_SECRET);
  });

  it("refuses anything else without ever naming the value", () => {
    const bad = [
      "",
      "   ",
      "Bearer abc",
      OPENBOT_SECRET.slice(0, -1),
      `${OPENBOT_SECRET}x`,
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
      const out = fn(`secret was ${OPENBOT_SECRET} here`);
      assert.ok(!out.includes(OPENBOT_SECRET.slice(8)), out);
      assert.match(out, /\[redacted\]/);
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
    assert.deepEqual(d, { urlHost: "openbot.example.com", secretSet: true, eventType: "grokbot-dispatcher.wake.v1" });
    const text = JSON.stringify(d);
    assert.ok(!text.includes("routine_fake_route") && !text.includes(OPENBOT_SECRET.slice(8)));
  });

  it("the setup page and prompt use the connector's own words", () => {
    assert.equal(openbotNotifier.setup.label, "OpenBot");
    assert.throws(() => openbotNotifier.fromSetup({ url: OPENBOT_URL, key: OPENBOT_SECRET, header: "Authorization" }), /--header/);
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
    assert.equal(ids.size, 13);
  });

  it("is valid for OpenBot: a letter or digit first, then letters, digits and . _ : -, at most 256", () => {
    const id = deliveryIdFor(wakeOf());
    assert.match(id, /^gd1\.[0-9a-f]{64}$/);
    assert.ok(id.length <= 256);
    assert.equal(deliveryIdFor({}), deliveryIdFor({ version: undefined, payload: undefined }));
    assert.match(deliveryIdFor({}), /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/);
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

  it("202 accepted and 200 duplicate are delivered", async () => {
    assert.deepEqual(await answer(202), { ok: true, status: 202 });
    assert.deepEqual(await answer(200), { ok: true, status: 200 });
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
    const say = (res) => openbotNotifier.failureMessage(res, { timeoutMs: 10_000 });
    assert.match(say({ status: 401 }), /secret is wrong, or .*clock/);
    assert.match(say({ status: 404 }), /doesn't know this URL/);
    assert.match(say({ status: 503 }), /offline or busy/);
    assert.match(say({ status: 413 }), /too large/);
    assert.match(say({ error: "payload too large" }), /64 KiB/);
    assert.match(say({ error: "timeout" }), /within 10 s/);
    assert.match(say({ error: "network error" }), /could not be reached/);
    assert.match(say({ status: 418 }), /HTTP 418/);
  });
});

describe("openbot size limit (64 KiB)", () => {
  const big = (n) => "x".repeat(n);

  it("a wake that fits is sent whole", () => {
    const built = buildBody(wakeOf());
    assert.deepEqual(built.omitted, []);
    assert.ok(built.body.length <= MAX_BODY_BYTES);
  });

  it("over the limit, bulky blocks are left out, in a fixed order, and `omitted` says which", async () => {
    const wake = wakeOf({ result: { text: big(40_000) }, pooled: [{ threadId: "th_2", result: { text: big(30_000) } }] });
    const built = buildBody(wake);
    assert.deepEqual(built.omitted, ["pooled"]);
    const sent = JSON.parse(built.body.toString("utf8"));
    assert.deepEqual(sent.data.omitted, ["pooled"]);
    assert.equal(sent.data.result.text.length, 40_000, "what could stay, stays");
    assert.ok(built.body.length <= MAX_BODY_BYTES);
    // And the delivery goes out with a signature over the reduced bytes.
    const { fetch, calls } = fakeFetch(202);
    assert.equal((await openbotNotifier.deliver(wake, ENTRY, { fetch })).ok, true);
    assert.ok(calls[0].init.body.length <= MAX_BODY_BYTES);
    assert.equal(header(calls[0], "x-openbot-signature"), signBody(OPENBOT_SECRET, header(calls[0], "x-openbot-timestamp"), header(calls[0], "x-openbot-delivery-id"), calls[0].init.body));
  });

  it("the id does not change when blocks are left out", () => {
    assert.equal(deliveryIdFor(wakeOf({ result: { text: big(70_000) } })), deliveryIdFor(wakeOf()));
  });

  it("only what is needed is left out: a big result alone goes, the small blocks stay", () => {
    const reduced = buildBody(wakeOf({ result: { text: big(70_000) }, jobs: [{ cmd: "sleep" }] }));
    assert.deepEqual(reduced.omitted, ["result"]);
    const sent = JSON.parse(reduced.body.toString("utf8"));
    assert.deepEqual(sent.data.usage, { left: 80 });
    assert.deepEqual(sent.data.jobs, [{ cmd: "sleep" }]);
  });

  it("carried wakes, then folded ends, then the result go in that order", () => {
    const wake = wakeOf({ pooled: [{ x: big(25_000) }], group: { members: [{ x: big(25_000) }] }, foldedEnds: [{ x: big(25_000) }], result: { text: big(25_000) } });
    assert.deepEqual(buildBody(wake).omitted, ["pooled", "group"]);
    assert.deepEqual(buildBody(wakeOf({ pooled: [{ x: big(40_000) }], foldedEnds: [{ x: big(40_000) }], result: { text: big(40_000) } })).omitted, ["pooled", "foldedEnds"]);
  });

  it("what cannot be made to fit is a final failure that sends nothing", async () => {
    const wake = wakeOf({ title: big(80_000) });
    assert.equal(buildBody(wake), null);
    const { fetch, calls } = fakeFetch(202);
    assert.deepEqual(await openbotNotifier.deliver(wake, ENTRY, { fetch }), { ok: false, retryable: false, error: "payload too large" });
    assert.equal(calls.length, 0);
  });
});
