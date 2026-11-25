import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pendingWorkSummary } from "../lib/wake/payload.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { redactSecrets, redactStrict } from "../lib/redact.js";
import { formatLogLine } from "../lib/watcher/logger.js";
import { withTimeout } from "../lib/timeouts.js";
import {
  buildWakeResult,
  headCommit,
  pullRequestUrls,
  RESULT_PR_MAX,
} from "../lib/wake/result.js";
import { cutText, RESULT_TEXT_MAX, RESULT_TEXT_MAX_BYTES } from "../lib/text.js";
import { cutMarker } from "../lib/wake/message.js";
import { T_DONE, at, MIN, RUN, flush, shell, projection, setup, BS, timed } from "./wake-helpers.js";

describe("watcher: result block in the wake", () => {
  it("a completed wake carries the run's last message, PR URLs, branch, commit and diff stats", async () => {
    const { core, posts } = setup();
    core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [], pullRequests: [{ url: "https://github.com/o/r/pull/9" }] })] });
    await core.evaluate();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].reason, "completed");
    assert.deepEqual(posts[0].result, {
      reason: "completed",
      runId: RUN,
      lastMessage: { text: "Opened https://github.com/o/r/pull/9 for this.", truncated: false, complete: true, chars: 46, at: T_DONE },
      prUrls: ["https://github.com/o/r/pull/9"],
      branch: "corebot/feature",
      commit: "abc1234def5678abc1234def5678abc1234def56",
      diff: { files: 2, additions: 11, deletions: 2 },
    });
  });

  it("a completed wake carries the thread's active plan only when it awaits it (plan-ready)", async () => {
    const plans = [{ kind: "proposed_plan", status: "active", markdown: "1. Add the test\n2. Ship it" }];
    const send = async (o) => {
      const { core, posts } = setup({ fetchResultProjection: async () => projection({ plans }) });
      core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [], ...o })] });
      await core.evaluate();
      await flush();
      return posts[0];
    };
    const awaiting = await send({ hasActionableProposedPlan: true });
    assert.deepEqual([awaiting.awaiting, awaiting.result.plan], ["plan-ready", { text: "1. Add the test\n2. Ship it", truncated: false }]);
    const other = await send({});
    assert.deepEqual([other.awaiting, other.result.plan], [undefined, undefined]);
  });

  it("an error wake carries the redacted error; a lookup that fails still sends a partial block", async () => {
    const { core, posts, logs } = setup({
      fetchResultProjection: async () => {
        throw new Error("socket closed");
      },
      headCommitImpl: async () => {
        throw new Error("git missing");
      },
    });
    core.applyHttpSnapshot({ threads: [shell({ status: "failed", pendingBackgroundTasks: [], lastError: "Provider said: Bearer sk-live-abcdefghijklmnopqrstuvwxyz0123" })] });
    await core.evaluate();
    assert.equal(posts.length, 1);
    const r = posts[0].result;
    assert.equal(posts[0].reason, "error");
    assert.equal(r.partial, true);
    assert.equal(r.lastMessage, null);
    assert.equal(r.commit, null);
    assert.equal(r.branch, "corebot/feature");
    assert.match(r.error, /Bearer \[redacted\]/);
    assert.ok(!JSON.stringify(posts[0]).includes("sk-live"));
    assert.equal(logs.filter((l) => l.event === "result-lookup-failed").length, 2);
  });

  it("a huge message is cut, flagged and keeps the whole payload small", async () => {
    const big = `${"word ".repeat(30_000)}https://github.com/o/r/pull/1`;
    const { core, posts } = setup({
      fetchResultProjection: async () => projection({ visibleTurnItems: [{ position: 1, item: { id: "m", type: "assistant_message", runId: RUN, text: big } }] }),
    });
    core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [] })] });
    await core.evaluate();
    const r = posts[0].result;
    assert.equal(r.lastMessage.truncated, true);
    assert.equal(r.lastMessage.complete, false);
    // The guard's cut, then a plain line saying so and how much is missing.
    assert.equal(r.lastMessage.text.slice(0, RESULT_TEXT_MAX), big.slice(0, RESULT_TEXT_MAX));
    assert.equal(r.lastMessage.missingChars, big.length - RESULT_TEXT_MAX);
    assert.ok(r.lastMessage.text.endsWith(cutMarker(big.length - RESULT_TEXT_MAX)));
    assert.equal(r.lastMessage.chars, big.length);
    assert.deepEqual(r.prUrls, ["https://github.com/o/r/pull/1"], "links past the cut are still found");
    // The cut message and a little else.
    assert.ok(Buffer.byteLength(JSON.stringify(posts[0])) < RESULT_TEXT_MAX + 4_000);
  });

  it("a settle while the result is being built stops the wake as planned; the end goes out as the final wake instead", async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    const { core, posts } = setup({ fetchResultProjection: () => gate.then(() => projection()) });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ pendingBackgroundTasks: [] })] });
    const sent = core.evaluate();
    await flush();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ pendingBackgroundTasks: [], settledAt: at(MIN) }) }]);
    release();
    await sent;
    await flush();
    assert.deepEqual(posts.map((p) => [p.status, p.final]), [["completed", true]]);
  });

  it("the result lookup as a whole is bounded, ticket request included", async () => {
    // withTimeout's timer is unref'd (it must not keep the CLI alive), so with a promise that never settles
    // and nothing else open, Node sees an empty loop and cancels the test; hold the loop open like a socket does.
    const keepAlive = setInterval(() => {}, 1000);
    try {
      const started = Date.now();
      await assert.rejects(withTimeout(new Promise(() => {}), 50, "result lookup timed out"), /result lookup timed out/);
      assert.ok(Date.now() - started < 2000);
      assert.equal(await withTimeout(Promise.resolve(7), 50), 7);
    } finally {
      clearInterval(keepAlive);
    }
  });

  it("a hidden run's end found after a newer run's state was recorded doesn't overwrite it (no second send)", async () => {
    const r7 = "run:thread:a:ordinal:7";
    const r8 = "run:thread:a:ordinal:8";
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: { a: { bot: "CoreBot", key: `stalled:${r8}`, outcome: "notified" } } };
    const runs = [{ id: r7, status: "completed", completedAt: T_DONE }];
    const { core, posts, logs } = setup({ state, fetchProjection: async () => ({ runs, messages: [] }) });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: r7, activeRunId: r7, latestRunCompletedAt: null, pendingBackgroundTasks: [] })] });
    await core.evaluate();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "queued", latestRunId: r8, activeRunId: r7, latestRunCompletedAt: null, latestRunRequestedAt: T_DONE }) }]);
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "queued", latestRunId: r8, activeRunId: null, latestRunCompletedAt: null, latestRunRequestedAt: T_DONE }) }]);
    await core.evaluate();
    await flush();
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
    assert.equal(state.threads.a.key, `stalled:${r8}`);
    assert.ok(logs.some((l) => l.event === "hidden-end-superseded"));
  });

  it("a state recorded for the run while its result is built (a handback) is not sent", async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    const { core, posts, logs, state, clock } = setup({ fetchResultProjection: () => gate.then(() => projection()) });
    clock.now = Date.parse(T_DONE) + 30 * MIN;
    core.applyHttpSnapshot({ threads: [shell()] });
    const sent = core.evaluate();
    await flush();
    state.threads.a = { bot: "CoreBot", key: `completed:${RUN}`, outcome: "handed-back" };
    release();
    await sent;
    assert.equal(posts.length, 0);
    assert.ok(logs.some((l) => l.event === "skip-absorbed"));
  });
});

describe("buildWakeResult", () => {
  it("prefers the run's own message, redacts secrets, cleans PR URLs and caps them", () => {
    const p = projection({
      visibleTurnItems: [
        { position: 1, item: { type: "assistant_message", runId: RUN, text: "token=hunter2hunter2 and Bearer abc.def" } },
        { position: 2, item: { type: "assistant_message", runId: "other", text: "newer, other run" } },
      ],
    });
    const prs = Array.from({ length: 8 }, (_, i) => ({ url: `https://github.com/o/r/pull/${i}?access_token=x#frag` }));
    const r = buildWakeResult({ status: "completed", shellThread: shell({ pullRequests: prs }), projection: p, runId: RUN, commit: "not-a-sha" });
    assert.equal(r.lastMessage.text, "token=[redacted] and Bearer [redacted]");
    assert.equal(r.prUrls.length, RESULT_PR_MAX);
    assert.equal(r.prUrls[0], "https://github.com/o/r/pull/0", "query and fragment dropped");
    assert.equal(r.commit, null, "only a hex sha");
    assert.equal(r.error, undefined, "no error on a completed wake");
    // A run with no message of its own gets none (not an older run's).
    assert.equal(buildWakeResult({ status: "completed", shellThread: shell(), projection: p, runId: "run:none" }).lastMessage, null);
  });

  it("a completed turn that proposes a plan carries it, redacted and cut like the message; only the active one, only on completed", () => {
    const plans = [
      { kind: "proposed_plan", status: "superseded", markdown: "old plan" },
      { kind: "proposed_plan", status: "active", markdown: "1. Add the test\n2. Ship it with token=hunter2hunter2" },
    ];
    const p = projection({ plans });
    const r = buildWakeResult({ status: "completed", shellThread: shell({ hasActionableProposedPlan: true }), projection: p, runId: RUN });
    assert.deepEqual(r.plan, { text: "1. Add the test\n2. Ship it with token=[redacted]", truncated: false });
    const long = buildWakeResult({ status: "completed", shellThread: shell(), projection: projection({ plans: [{ kind: "proposed_plan", status: "active", markdown: "x".repeat(RESULT_TEXT_MAX + 10) }] }), runId: RUN });
    assert.equal(long.plan.truncated, true);
    assert.equal(buildWakeResult({ status: "stalled", shellThread: shell(), projection: p, runId: RUN }).plan, undefined);
    assert.equal(buildWakeResult({ status: "completed", shellThread: shell(), projection: projection({ plans: [plans[0]] }), runId: RUN }).plan, undefined);
  });

  it("finds PR links from the shell and the message, deduped", () => {
    const t = shell({ pullRequests: [{ url: "https://github.com/O/R/pull/3" }], branchPullRequest: { url: "https://github.com/o/r/pull/3" } });
    assert.deepEqual(pullRequestUrls(t, "see https://github.com/o/r/pull/3 and https://github.com/o/r/pull/4."), [
      "https://github.com/O/R/pull/3",
      "https://github.com/o/r/pull/4",
    ]);
  });

  it("cuts by characters and bytes without splitting a surrogate pair", () => {
    assert.deepEqual(cutText("short"), { text: "short", truncated: false });
    // One letter, then pairs: the character cap falls inside a pair.
    const emoji = `a${"😀".repeat(RESULT_TEXT_MAX / 2)}`;
    const c = cutText(emoji);
    assert.equal(c.truncated, true);
    assert.ok(Buffer.byteLength(c.text) <= RESULT_TEXT_MAX_BYTES);
    assert.ok(!/[\uD800-\uDBFF]$/.test(c.text));
    // Past the byte guard (4 bytes a pair) with a cap that allows the characters.
    const bytes = cutText("😀".repeat(RESULT_TEXT_MAX_BYTES / 4 + 10), Infinity);
    assert.equal(bytes.truncated, true);
    assert.ok(Buffer.byteLength(bytes.text) <= RESULT_TEXT_MAX_BYTES);
    assert.ok(!/[\uD800-\uDBFF]$/.test(bytes.text));
  });

  it("PR links: thousands of distinct ones cost no more than the cap, order kept", () => {
    const text = Array.from({ length: 20_000 }, (_, i) => `https://github.com/o/r/pull/${i + 1}`).join(" ");
    const { out, ms } = timed(() => pullRequestUrls(shell({ pullRequests: [{ url: "https://github.com/z/z/pull/7?x=1" }] }), text));
    assert.ok(ms < 200, `${Math.round(ms)} ms`);
    assert.equal(out.length, RESULT_PR_MAX);
    assert.deepEqual(out.slice(0, 3), ["https://github.com/z/z/pull/7", "https://github.com/o/r/pull/1", "https://github.com/o/r/pull/2"]);
  });

  it("the serialized wake body is bounded even when JSON escaping expands the text", async () => {
    const nul = String.fromCharCode(0).repeat(RESULT_TEXT_MAX);
    const projection2 = { visibleTurnItems: [{ item: { type: "assistant_message", runId: RUN, text: nul, completedAt: T_DONE } }] };
    const r = buildWakeResult({ status: "completed", shellThread: shell(), projection: projection2, runId: RUN });
    assert.ok(JSON.stringify(r.lastMessage.text).length - 2 <= RESULT_TEXT_MAX_BYTES);
    assert.equal(r.lastMessage.truncated, true);
    const { core, posts } = setup({ fetchResultProjection: async () => projection2 });
    core.applyHttpSnapshot({ threads: [shell({ title: "T".repeat(5000), pendingBackgroundTasks: [] })] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1);
    assert.ok(posts[0].title.length <= 300);
    assert.ok(JSON.stringify(posts[0]).length < RESULT_TEXT_MAX_BYTES + 8_000, String(JSON.stringify(posts[0]).length));
  });
});

describe("headCommit", () => {
  it("asks git for the tip of the thread's branch, and gives null when it can't", async () => {
    const calls = [];
    const execFile = (cmd, args, _opts, cb) => {
      calls.push(args);
      cb(null, "ABCDEF1234567890ABCDEF1234567890ABCDEF12\n");
    };
    assert.equal(await headCommit({ worktreePath: "C:/wt", branch: "b/x" }, { execFile, existsSync: () => true }), "ABCDEF1234567890ABCDEF1234567890ABCDEF12");
    assert.deepEqual(calls[0], ["-C", "C:/wt", "rev-parse", "--verify", "--quiet", "refs/heads/b/x^{commit}"]);
    await headCommit({ worktreePath: "C:/wt" }, { execFile, existsSync: () => true });
    assert.equal(calls[1].at(-1), "HEAD");
    const failing = (_c, _a, _o, cb) => cb(new Error("exit 1"), "");
    assert.equal(await headCommit({ worktreePath: "C:/wt", branch: "gone" }, { execFile: failing, existsSync: () => true }), null);
    assert.equal(await headCommit({ worktreePath: "C:/missing" }, { execFile, existsSync: () => false }), null);
    assert.equal(await headCommit({}, { execFile }), null);
  });
});

describe("wake text is redacted", () => {
  it("redacts env-style secrets, URL credentials, auth headers and private keys from the message and the error", () => {
    const text = [
      "DB_PASSWORD=hunter2",
      "clone https://deploy:letmein123@example.test/repo",
      "AWS_SECRET_ACCESS_KEY: abc/def",
      "Authorization: Basic dXNlcjpwYXNz",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----",
      "Tests passing: 354, author: Alex",
    ].join("\n");
    const p = projection({ visibleTurnItems: [{ position: 1, item: { type: "assistant_message", runId: RUN, text } }] });
    const r = buildWakeResult({ status: "failed", shellThread: shell({ lastError: "push to https://u:pw123@host/x failed" }), projection: p, runId: RUN });
    for (const leak of ["hunter2", "letmein123", "abc/def", "dXNlcjpwYXNz", "MIIabc", "pw123"]) {
      assert.ok(!JSON.stringify(r).includes(leak), `leaked ${leak}`);
    }
    assert.match(r.lastMessage.text, /Tests passing: 354, author: Alex/, "ordinary prose is kept");
  });

  it("quoted and JSON credentials are redacted whole, in the message and in stalled task descriptions", () => {
    const text = 'DB_PASSWORD="correct horse battery staple" {"Authorization":"Basic dXNlcjpwYXNz"} {"api_key": \'k1 2 3\'}';
    const p = projection({ visibleTurnItems: [{ position: 1, item: { type: "assistant_message", runId: RUN, text } }] });
    const r = buildWakeResult({ status: "completed", shellThread: shell(), projection: p, runId: RUN });
    for (const leak of ["horse", "battery", "dXNlcjpwYXNz", "k1 2 3"]) assert.ok(!r.lastMessage.text.includes(leak), `leaked ${leak}`);
    const tasks = pendingWorkSummary(
      pendingWork(shell({ pendingBackgroundTasks: [{ kind: "subagent", taskId: "t", description: "deploy with DB_PASSWORD=hunter2 to https://deploy:letmein123@example.test/repo" }] })),
    );
    assert.ok(!JSON.stringify(tasks).includes("hunter2"));
    assert.ok(!JSON.stringify(tasks).includes("letmein123"));
  });

  it("redaction stays fast on a huge message", () => {
    const started = Date.now();
    for (const big of ["a.".repeat(64_000), "password".repeat(20_000), "https://a:".repeat(30_000)]) {
      const p = projection({ visibleTurnItems: [{ position: 1, item: { type: "assistant_message", runId: RUN, text: big } }] });
      assert.equal(buildWakeResult({ status: "completed", shellThread: shell(), projection: p, runId: RUN }).lastMessage.truncated, true);
    }
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  });

  it("redaction time is linear: long hostile inputs finish fast", () => {
    const n = 100_000;
    const inputs = {
      "unbroken run": "a".repeat(n),
      "dotted run": `${"a".repeat(20)}.`.repeat(n / 21),
      "secret names": "token ".repeat(n / 6),
      "quoted names": `password": "`.repeat(n / 12),
      "bearer": "Bearer ".repeat(n / 7),
      "hex": "0123456789abcdef".repeat(n / 16),
      "spaces": `key${" ".repeat(n)}x`,
      "url userinfo": `https://${"a".repeat(n)}`,
      "private key": `-----BEGIN PRIVATE KEY-----${"A".repeat(n)}`,
      "authorization": `authorization: ${"x".repeat(n)}`,
    };
    for (const [name, text] of Object.entries(inputs)) {
      for (const fn of [redactStrict, redactSecrets]) {
        const { ms } = timed(() => fn(text));
        assert.ok(ms < 1500, `${name} via ${fn.name}: ${Math.round(ms)} ms`);
      }
    }
  });

  it("quoted secrets are redacted whole: escaped quotes and long values", () => {
    const r = redactStrict(`{"password":"alpha${BS}"bravo charlie","ok":1}`);
    assert.ok(!/alpha|bravo|charlie/.test(r), r);
    assert.ok(r.includes('"ok":1'), r);
    const long = `${"w ".repeat(400)}tail-word`;
    const r2 = redactStrict(`{"api_key": "${long}", "after": "kept"}`);
    assert.ok(!r2.includes("tail-word") && !r2.includes("w w w"), r2.slice(0, 80));
    assert.ok(r2.includes('"after": "kept"'), r2);
    const r3 = redactStrict(`password = 'it${BS}'s long secret' then more`);
    assert.ok(!r3.includes("long secret"), r3);
    assert.ok(r3.includes("then more"), r3);
  });

  it("a branch name is redacted like the message", () => {
    const r = buildWakeResult({ status: "completed", shellThread: shell({ branch: "fix/token=hunter2" }), projection: projection(), runId: RUN });
    assert.ok(!r.branch.includes("hunter2"), r.branch);
    assert.equal(buildWakeResult({ status: "completed", shellThread: shell({ branch: "corebot/stall-payload-review-fixes" }), projection: projection(), runId: RUN }).branch, "corebot/stall-payload-review-fixes");
  });

  it("log lines cut and redact a huge error quickly", () => {
    const { out, ms } = timed(() => formatLogLine("poll-failed", { error: "a".repeat(2_000_000) }, T_DONE));
    assert.ok(ms < 500, `${Math.round(ms)} ms`);
    assert.ok(out.length < 10_000);
  });
});

describe("redactStrict keeps full commit shas that are named as commits", () => {
  const sha1 = "0123456789abcdef0123456789abcdef01234567";
  const sha256 = sha1 + "89abcdef0123456789abcdef";
  const keep = (text) => assert.equal(redactStrict(text), text, text);

  it("keeps a 40- or 64-hex sha after a commit word or in a /commit/ URL", () => {
    keep(`Squash-merged as commit ${sha1} on main`);
    keep(`HEAD: ${sha1}`);
    keep(`merged ${sha1}`);
    keep(`reverted \`${sha1}\``);
    keep(`https://github.com/o/r/commit/${sha1}`);
    keep(`commit ${sha256}`);
  });

  it("still redacts the same hex when it is not named as a commit", () => {
    for (const t of [sha1, `api key ${sha1}`, `the digest ${sha1} of the file`, `sha256 ${sha1}`, `token: ${sha1}`, `commit-key ${sha1}`]) {
      assert.ok(!redactStrict(t).includes(sha1), t);
    }
    assert.equal(redactStrict(`secret=${sha1}`), "secret=[redacted]");
  });

  it("never exempts a non-sha-length run, and redactSecrets alone is unchanged", () => {
    const hex32 = sha1.slice(0, 32);
    assert.ok(!redactStrict(`commit ${hex32}`).includes(hex32));
    assert.ok(!redactSecrets(`commit ${sha1}`).includes(sha1));
  });

  it("reaches the wake result's message text", () => {
    const projection = {
      visibleTurnItems: [{ item: { type: "assistant_message", runId: RUN, text: `Merged as commit ${sha1}.`, completedAt: T_DONE } }],
    };
    const r = buildWakeResult({ status: "completed", shellThread: shell(), projection, runId: RUN });
    assert.ok(r.lastMessage.text.includes(sha1));
  });
});

describe("folded ends carry their own message (lib/wake/result.js foldedMessage, lib/wake/hints.js)", () => {
  const projectionOf = (runId, text) => ({ visibleTurnItems: [{ position: 1, item: { id: "m1", type: "assistant_message", runId, text, completedAt: "2026-10-21T08:00:00.000Z" } }] });

  it("the folded run's last message, redacted, whole as the wake's own result is; cut and marked only past the same guard", async () => {
    const { foldedMessage, FOLDED_TEXT_MAX } = await import("../lib/wake/result.js");
    const msg = foldedMessage(projectionOf("r1", "Pushed. Token was Bearer sk-live-abcdefghijklmnopqrstuvwxyz0123"), { status: "completed", runId: "r1" });
    assert.equal(msg.truncated, false);
    assert.match(msg.text, /Bearer \[redacted\]/);
    assert.ok(!msg.text.includes("sk-live"));
    assert.equal(FOLDED_TEXT_MAX, RESULT_TEXT_MAX, "an earlier turn's report goes out as whole as this one's");
    const report = foldedMessage(projectionOf("r1", "y".repeat(20_000)), { status: "completed", runId: "r1" });
    assert.deepEqual([report.text.length, report.truncated, report.complete], [20_000, false, true]);
    const long = foldedMessage(projectionOf("r1", "x".repeat(FOLDED_TEXT_MAX + 10)), { status: "completed", runId: "r1" });
    assert.equal(long.text, `${"x".repeat(FOLDED_TEXT_MAX)}${cutMarker(10)}`);
    assert.equal(long.truncated, true);
    assert.equal(long.missingChars, 10);
    assert.equal(long.chars, FOLDED_TEXT_MAX + 10);
  });

  it("none for an end with nothing of its own: unstarted, a compaction, a limit or pause notice, another run's message", async () => {
    const { foldedMessage } = await import("../lib/wake/result.js");
    const p = projectionOf("r1", "Done.");
    for (const e of [{ status: "cancelled", runId: "r1", unstarted: true }, { status: "completed", runId: "r1", compaction: true }, { status: "limit", runId: "r1" }, { status: "paused-low-usage", runId: "r1" }, { status: "completed", runId: "r2" }]) {
      assert.equal(foldedMessage(p, e), null, JSON.stringify(e));
    }
  });

  it("readNeeded stays false when every folded turn's message is in the wake whole; true when one is cut or missing", async () => {
    const { wakeHints, READ_REASONS } = await import("../lib/wake/hints.js");
    const result = { lastMessage: { text: "Done.", truncated: false }, prUrls: [] };
    const whole = { status: "completed", result, foldedEnds: [{ status: "completed", runId: "r1", at: null, lastMessage: { text: "Started.", truncated: false } }] };
    assert.equal(wakeHints(whole).readNeeded, false);
    const cut = { ...whole, foldedEnds: [{ status: "completed", runId: "r1", at: null, lastMessage: { text: "Sta", truncated: true } }] };
    assert.equal(wakeHints(cut).readReason, READ_REASONS.folded);
    const missing = { ...whole, foldedEnds: [{ status: "completed", runId: "r1", at: null }] };
    assert.equal(wakeHints(missing).readReason, READ_REASONS.folded);
    // A failed or stopped run's last message is often a progress note that doesn't say why it ended: still a read.
    for (const status of ["failed", "interrupted"]) {
      const ended = { ...whole, foldedEnds: [{ status, runId: "r1", at: null, lastMessage: { text: "Running the tests now…", truncated: false } }] };
      assert.equal(wakeHints(ended).readReason, READ_REASONS.folded, status);
    }
  });
});
