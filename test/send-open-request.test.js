// `send` into a thread waiting on a question or an approval: refused with awaiting-input, naming the answer or approve
// command that resolves it, unless --despite-request; a thread with nothing open is sent into as before.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { run as send } from "../lib/cli/commands/send.js";
import { failureFields } from "../lib/cli/failure.js";
import { KNOWN_ERROR_CODES } from "../lib/cli/output.js";
import { parseArgv } from "../lib/cli/parse-args.js";
import { awaitingInputError } from "../lib/request-guard.js";
import { openRequests } from "../lib/backend/t3/thread-read.js";
import { codexBackend } from "../lib/backend/codex/backend.js";
import { threadIdOf } from "../lib/backend/codex/ids.js";
import { requestEvents } from "../lib/backend/codex/feed.js";
import { applyHookEvent, ingestHookEvents } from "../lib/sessions/session-feed.js";
import { writeHookEvent } from "../lib/sessions/hook-events.js";
import { recordSession, updateSessions } from "../lib/state/session-registry.js";
import { setBotName } from "../lib/state/bots.js";
import { upsertThread } from "../lib/state/thread-store.js";
import { withHome } from "./cli-env.js";
import { BOT_ID, codexUuid } from "./fixtures.js";

const QUESTION = { type: "question", requestId: "req_q" };
const APPROVAL = { type: "approval", requestId: "req_a", kind: "command", decisions: ["accept", "decline"] };
const DEFAULT_DECISIONS = ["accept", "acceptForSession", "decline", "cancel"];

/** A backend whose thread's open requests the test sets (`state.open`), logging what reached it. `requests: false` leaves the group out. */
function fakeBackend(state, { requests = true } = {}) {
  const calls = [];
  const backend = {
    name: requests ? "askable" : "askless",
    connect: async () => ({}),
    threads: {
      list: async () => [],
      get: async (_s, id) => ({ id, settled: false }),
      snapshot: async () => ({}),
      resolveId: async (_s, id) => id,
      owns: (_s, id) => String(id).startsWith("th_"),
    },
    turns: {
      launchOptions: () => ({ required: [] }),
      launch: async () => ({}),
      send: async (_s, threadId, _text, opts) => {
        calls.push(["send", threadId]);
        opts.beforeDispatch?.("m_1");
        return { messageId: "m_1", followUpMode: "steer" };
      },
      landing: async () => ({ landed: "steered" }),
      wait: async () => ({}),
    },
  };
  if (requests) {
    backend.requests = {
      answer: async () => ({}),
      approve: async () => ({}),
      pending: async (_s, threadId) => {
        calls.push(["pending", threadId]);
        if (state.pendingError) throw new Error("unreachable");
        if (state.pendingHangs) return new Promise(() => {});
        return state.open;
      },
    };
  }
  return { backend, calls };
}

async function inHome(open, fn, opts = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), "gd-open-request-"));
  const state = { open };
  const fake = fakeBackend(state, opts);
  const unregister = registerBackend(fake.backend);
  try {
    return await withHome(home, async () => {
      process.env[BACKEND_ENV] = fake.backend.name;
      setBotName(BOT_ID, "CoreBot");
      upsertThread({ bot: BOT_ID, threadId: "th_1", backend: fake.backend.name, title: "CoreBot · Fix", createdAt: new Date().toISOString() });
      return await fn(fake, state);
    });
  } finally {
    unregister();
    rmSync(home, { recursive: true, force: true });
  }
}

const sendTo = (flags = {}, values = {}, deps = {}) => send({ values: { bot: BOT_ID, thread: "th_1", prompt: "Yes, go ahead", ...values }, flags, lists: {} }, "send", deps);
const refusal = (p) =>
  p.then(
    () => assert.fail("sent"),
    (e) => e,
  );

describe("send into a thread waiting on input", () => {
  it("refuses an open question with awaiting-input, points at answer, and sends nothing", () =>
    inHome([QUESTION], async (fake) => {
      const err = await refusal(sendTo());
      assert.equal(err.code, "awaiting-input");
      assert.ok(KNOWN_ERROR_CODES.has("awaiting-input"));
      assert.match(err.message, /waiting on a question/);
      assert.match(err.message, /Resolve it with answer/);
      assert.doesNotMatch(err.message, /req_q/, "request ids stay out of the text");
      const out = failureFields(err);
      assert.equal(out.code, "awaiting-input");
      assert.deepEqual(out.waitingOn, [QUESTION]);
      assert.deepEqual(out.resolveWith, [`answer --bot ${BOT_ID} --thread th_1 --request req_q --answer <text>`]);
      assert.match(out.hint, /--despite-request/);
      assert.deepEqual(fake.calls, [["pending", "th_1"]]);
    }));

  it("refuses an open approval the same way, pointing at approve", () =>
    inHome([APPROVAL], async (fake) => {
      const err = await refusal(sendTo());
      assert.equal(err.code, "awaiting-input");
      assert.match(err.message, /waiting on an approval/);
      const out = failureFields(err);
      assert.deepEqual(out.waitingOn, [APPROVAL]);
      assert.deepEqual(out.resolveWith, [`approve --bot ${BOT_ID} --thread th_1 --request req_a --decision <accept|decline>`]);
      assert.ok(!fake.calls.some((c) => c[0] === "send"));
    }));

  it("names both commands when a question and an approval are open, and keeps --any-thread on them", () => {
    const bare = { type: "approval", requestId: "req_b" };
    const err = awaitingInputError([QUESTION, bare, { type: "other", requestId: "x" }], { bot: "CoreBot", threadId: "th_9", anyThread: true });
    assert.match(err.message, /a question and an approval/);
    assert.deepEqual(err.details.waitingOn, [QUESTION, { ...bare, decisions: DEFAULT_DECISIONS }]);
    assert.deepEqual(err.details.resolveWith, [
      "answer --bot CoreBot --thread th_9 --request req_q --any-thread --answer <text>",
      "approve --bot CoreBot --thread th_9 --request req_b --any-thread --decision <accept|acceptForSession|decline|cancel>",
    ]);
    // The send's --despite-takeover goes on the commands too: answer and approve refuse a taken-over thread without it.
    assert.match(awaitingInputError([QUESTION], { bot: "CoreBot", threadId: "th_9", despiteTakeover: true }).details.resolveWith[0], / --despite-takeover --answer <text>$/);
    // A request with several questions is answered by number; an approval names only the well-formed decisions it offers.
    const several = awaitingInputError([{ ...QUESTION, questions: 2 }, { ...bare, decisions: ["accept", "acceptAlways", "<bad>", 7] }], { bot: "CoreBot", threadId: "th_9" });
    assert.deepEqual(several.details.resolveWith, [
      `answer --bot CoreBot --thread th_9 --request req_q --answers '{"1": "<text>", "2": "<text>"}'`,
      "approve --bot CoreBot --thread th_9 --request req_b --decision <accept|acceptAlways>",
    ]);
    assert.equal(awaitingInputError([], { bot: "CoreBot", threadId: "th_9" }), null);
    assert.equal(awaitingInputError(null, { bot: "CoreBot", threadId: "th_9" }), null);
  });

  it("steers as before with --despite-request (a real flag of the CLI), without reading what is open", () =>
    inHome([QUESTION], async (fake) => {
      assert.equal(parseArgv(["send", "--despite-request"]).flags["despite-request"], true);
      const out = await sendTo({ "despite-request": true });
      assert.deepEqual(out, { ok: true, threadId: "th_1", messageId: "m_1", followUpMode: "steer", landed: "steered" });
      assert.deepEqual(fake.calls, [["send", "th_1"]]);
    }));

  it("sends into a thread with nothing open exactly as a backend with no requests group does", () =>
    inHome([], async (fake) => {
      const out = await sendTo();
      assert.deepEqual(fake.calls, [["pending", "th_1"], ["send", "th_1"]]);
      const without = await inHome(undefined, async (plain) => {
        const o = await sendTo();
        assert.deepEqual(plain.calls, [["send", "th_1"]]);
        return o;
      }, { requests: false });
      assert.deepEqual(out, without);
      assert.deepEqual(out, { ok: true, threadId: "th_1", messageId: "m_1", followUpMode: "steer", landed: "steered" });
    }));

  it("sends when what is open can't be read (an error or a slow read): the check never blocks on it", () =>
    inHome([QUESTION], async (fake, state) => {
      state.pendingError = true;
      assert.equal((await sendTo()).landed, "steered");
      state.pendingError = false;
      state.pendingHangs = true;
      assert.equal((await sendTo({}, {}, { requestGuard: { timeoutMs: 20 } })).landed, "steered");
      assert.equal(fake.calls.filter((c) => c[0] === "send").length, 2);
    }));

  it("frees a --key it claimed, so the same key goes out once the request is resolved", () =>
    inHome([QUESTION], async (_fake, state) => {
      await assert.rejects(sendTo({}, { key: "ask-1" }), (e) => e.code === "awaiting-input");
      state.open = [];
      const out = await sendTo({}, { key: "ask-1" });
      assert.equal(out.landed, "steered");
      assert.equal(out.replayed, undefined);
    }));
});

describe("what a backend says is open (requests.pending)", () => {
  it("codex's feed marks an ask for input, which approve can't answer, and the registry keeps the mark", () => {
    const ask = (method) => requestEvents(method, { threadId: "s_1" }).candidates[0].event.approval;
    assert.equal(ask("item/tool/requestUserInput").input, true);
    assert.equal(ask("mcpServer/elicitation/request").input, true);
    assert.equal(ask("item/permissions/requestApproval").input, undefined);
    assert.equal(ask("item/commandExecution/requestApproval").input, undefined);
    const event = (method) => ({ id: method, event: "approval-requested", at: new Date().toISOString(), approval: ask(method) });
    assert.equal(applyHookEvent({ threadId: "th_c" }, event("item/tool/requestUserInput")).activity.approval.input, true);
    assert.equal(applyHookEvent({ threadId: "th_c" }, event("item/permissions/requestApproval")).activity.approval.input, undefined);
  });

  it("t3: the pending requests answer or approve can resolve, with an approval's decisions", () => {
    const projection = {
      providerSessions: [{ id: "ps_1" }],
      runtimeRequests: [
        { id: "req_q", kind: "user_input", status: "pending", responseCapability: { type: "live", providerSessionId: "ps_1" } },
        { id: "req_a", kind: "command", status: "pending" },
        { id: "req_old", kind: "user_input", status: "resolved" },
        // A plain message answers it: send is the way to answer it, so it isn't open for the check.
        { id: "req_msg", kind: "user_input", status: "pending", responseCapability: { type: "message" } },
        // No one can answer these any more: answer would fail, so they don't hold the send.
        { id: "req_dead", kind: "user_input", status: "pending", responseCapability: { type: "not_resumable", reason: "restarted" } },
        { id: "req_gone", kind: "command", status: "pending", responseCapability: { type: "live", providerSessionId: "ps_gone" } },
      ],
      turnItems: [
        { type: "user_input_request", requestId: "req_q", questions: [{ id: "q1", question: "Which?" }, { id: "q2", question: "And?" }] },
        { type: "approval_request", requestId: "req_a", options: [{ decision: "accept" }, { decision: "decline" }] },
      ],
    };
    assert.deepEqual(openRequests(projection), [{ ...QUESTION, questions: 2 }, APPROVAL]);
    assert.deepEqual(openRequests({}), []);
  });

  it("codex: the session's pending decision approval while it waits on one, from the registry", () =>
    withHome(mkdtempSync(path.join(os.tmpdir(), "gd-open-request-codex-")), async () => {
      const threadId = threadIdOf(codexUuid(1));
      recordSession({ bot: BOT_ID, backend: "codex", threadId, sessionId: codexUuid(1), state: "waiting-approval" });
      const setApproval = (approval, state = "waiting-approval") =>
        updateSessions((sessions) => {
          sessions[threadId].activity = { approval };
          sessions[threadId].state = state;
        });
      setApproval({ id: "req_a", kind: "command", detail: "npm test" });
      assert.deepEqual(await codexBackend.requests.pending({}, threadId), [{ ...APPROVAL, decisions: DEFAULT_DECISIONS }]);
      // A permissions ask is a decision approve gives; an ask for input (a question, an elicitation) is the user's, in the session.
      setApproval({ id: "req_p", kind: "other" });
      assert.deepEqual(await codexBackend.requests.pending({}, threadId), [{ type: "approval", requestId: "req_p", kind: "other", decisions: DEFAULT_DECISIONS }]);
      setApproval({ id: "req_x", kind: "other", input: true });
      assert.deepEqual(await codexBackend.requests.pending({}, threadId), []);
      // Through the event file, as the live feed reports it: the input mark survives the write and the read.
      for (const [n, method] of [[2, "item/tool/requestUserInput"], [3, "item/permissions/requestApproval"]]) {
        recordSession({ bot: BOT_ID, backend: "codex", threadId: threadIdOf(codexUuid(n)), sessionId: codexUuid(n), state: "busy" });
        writeHookEvent({ backend: "codex", event: "approval-requested", sessionId: codexUuid(n), approval: requestEvents(method, { threadId: codexUuid(n) }).candidates[0].event.approval });
      }
      ingestHookEvents("codex");
      assert.deepEqual(await codexBackend.requests.pending({}, threadIdOf(codexUuid(2))), []);
      assert.equal((await codexBackend.requests.pending({}, threadIdOf(codexUuid(3)))).length, 1);
      // The session moved on (an approval the registry still names, but it no longer waits on one).
      setApproval({ id: "req_a", kind: "command" }, "busy");
      assert.deepEqual(await codexBackend.requests.pending({}, threadId), []);
    }));
});
