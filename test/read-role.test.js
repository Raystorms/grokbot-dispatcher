// `read --role assistant|user|all` (and `--assistant-only`), and `read --settle`: the flags, T3's view builder, and the
// command with a stand-in backend. The Claude Code and Codex view builders' role is tested with their own backends.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CAPABILITIES, registerBackend } from "../lib/backend/index.js";
import { buildReadView } from "../lib/backend/t3/thread-read.js";
import { commandHelp } from "../lib/cli/help.js";
import { run as read } from "../lib/cli/commands/read.js";
import { parseArgv } from "../lib/cli/parse-args.js";
import { filterByRole, parseReadRole } from "../lib/read-role.js";
import { readReadState } from "../lib/state/read-state-store.js";
import { getThread, upsertThread } from "../lib/state/thread-store.js";
import { BOT_ID, OTHER_BOT_ID } from "./fixtures.js";
import { withHome } from "./cli-env.js";

const item = (id, type, extra = {}) => ({ id, type, status: "completed", startedAt: "2026-10-21T00:00:00Z", completedAt: "2026-10-21T00:00:01Z", ...extra });
const projection = (items) => ({
  thread: { title: "T", modelSelection: { model: "m" }, providerInstanceId: "i", settledAt: null, settledOverride: null, archivedAt: null },
  runs: [{ id: "r1", ordinal: 1, status: "completed" }],
  runtimeRequests: [],
  turnItems: [],
  visibleTurnItems: items.map((it, position) => ({ position, item: it })),
});
/** user, assistant, user, assistant, assistant, user: the agent's last 2 replies are not the last 2 messages. */
const talk = [
  item("u1", "user_message", { text: "first ask" }),
  item("a1", "assistant_message", { text: "reply 1" }),
  item("u2", "user_message", { text: "second ask" }),
  item("c1", "command_execution", { input: "git status" }),
  item("a2", "assistant_message", { text: "reply 2" }),
  item("a3", "assistant_message", { text: "reply 3" }),
  item("u3", "user_message", { text: "third ask" }),
];
const texts = (view) => view.items.filter((i) => i.role).map((i) => i.text);

describe("--role and --assistant-only", () => {
  const parse = (...argv) => {
    const p = parseArgv(["read", "th_1", ...argv]);
    return parseReadRole(p.values, p.flags);
  };

  it("default to all; --assistant-only is --role assistant", () => {
    assert.equal(parse(), "all");
    assert.equal(parse("--role", "user"), "user");
    assert.equal(parse("--assistant-only"), "assistant");
    assert.equal(parse("--assistant-only", "--role", "assistant"), "assistant");
  });

  it("refuse an unknown role, and --assistant-only with another role", () => {
    assert.throws(() => parse("--role", "bot"), /Invalid --role "bot" \(expected all, assistant, user\)/);
    assert.throws(() => parse("--assistant-only", "--role", "user"), /--assistant-only means --role assistant/);
    assert.throws(() => parse("--assistant-only", "--role", "all"), /can't be combined with --role all/);
  });

  it("are in --help", () => {
    const help = commandHelp();
    assert.match(help, /read <id> --bot <id>[^\n]*--role assistant\|user\|all \| --assistant-only/);
    assert.match(help, /--settle \[--any-thread\]/);
  });

  it("filterByRole keeps steps for every role but user, and counts what it hid", () => {
    const rows = ["user", null, "assistant", "user"];
    assert.deepEqual(filterByRole(rows, (r) => r, "assistant"), { kept: [null, "assistant"], hidden: 2 });
    assert.deepEqual(filterByRole(rows, (r) => r, "user"), { kept: ["user", "user"], hidden: 1 });
    assert.deepEqual(filterByRole(rows, (r) => r, "all"), { kept: rows, hidden: 0 });
  });
});

describe("T3's read view with a role", () => {
  it("keeps the whole view for role all, with no role fields (what read always returned)", () => {
    const { view } = buildReadView(projection(talk), undefined, { role: "all", all: true });
    assert.deepEqual(texts(view), ["first ask", "reply 1", "second ask", "reply 2", "reply 3", "third ask"]);
    assert.equal("role" in view, false);
    assert.equal("hiddenByRole" in view, false);
  });

  it("--last N --role assistant is the agent's last N replies, not counting user messages", () => {
    const last2 = buildReadView(projection(talk), undefined, { last: 2, role: "assistant" }).view;
    assert.deepEqual(texts(last2), ["reply 2", "reply 3"]);
    assert.deepEqual([last2.role, last2.count, last2.mode], ["assistant", 2, "last"]);
    // Without a role the last 2 messages are a reply and the user's next ask.
    assert.deepEqual(texts(buildReadView(projection(talk), undefined, { last: 2 }).view), ["reply 3", "third ask"]);
    assert.deepEqual(texts(buildReadView(projection(talk), undefined, { last: 99, role: "assistant" }).view), ["reply 1", "reply 2", "reply 3"]);
  });

  it("--role user is the messages sent into the thread", () => {
    assert.deepEqual(texts(buildReadView(projection(talk), undefined, { last: 2, role: "user" }).view), ["second ask", "third ask"]);
  });

  it("applies to what is new since the last read too, and says how many messages it hid", () => {
    const first = buildReadView(projection(talk.slice(0, 2)), undefined, {});
    const more = buildReadView(projection(talk), first.cursor, { role: "assistant" }).view;
    assert.deepEqual(texts(more), ["reply 2", "reply 3"]);
    assert.deepEqual([more.mode, more.hiddenByRole], ["new", 2]);
    // The count is there when a message was hidden, and left out when none was.
    assert.equal("hiddenByRole" in buildReadView(projection(talk.slice(0, 2)), undefined, { role: "assistant", all: true }).view, true);
    assert.equal("hiddenByRole" in buildReadView(projection([talk[1], talk[4]]), undefined, { role: "assistant", all: true }).view, false);
  });

  it("moves the read position to the end, hidden messages included", () => {
    const { cursor } = buildReadView(projection(talk), undefined, { role: "assistant" });
    assert.equal(cursor.itemId, "u3");
    assert.deepEqual(texts(buildReadView(projection(talk), cursor, {}).view), []);
  });

  it("steps come with assistant and all, not with user", () => {
    const steps = (role) => buildReadView(projection(talk), undefined, { all: true, steps: true, role }).view.items.filter((i) => i.step);
    assert.equal(steps("assistant").length, 1);
    assert.equal(steps("all").length, 1);
    assert.equal(steps("user").length, 0);
  });
});

/** A backend with one thread's messages (the T3 builder over `talk`), and a settle that is recorded or refused. */
function readBackend() {
  const calls = [];
  let refuse = null;
  const backend = { name: "readable", connect: async () => ({}) };
  backend.threads = Object.fromEntries(CAPABILITIES.threads.map((m) => [m, async () => null]));
  backend.threads.owns = (_s, id) => String(id).startsWith("rd_");
  backend.threads.resolveId = async (_s, raw) => raw;
  backend.messages = {
    read: async (_s, _id, opts) => {
      calls.push(["read", { last: opts.last, all: opts.all, role: opts.role }]);
      return buildReadView(projection(talk), opts.local?.().cursor, opts);
    },
  };
  backend.organize = Object.fromEntries(
    CAPABILITIES.organize.map((m) => [
      m,
      async (_s, id) => {
        calls.push([m, id]);
        if (refuse) throw refuse;
        return m === "settle" ? { settled: true } : {};
      },
    ]),
  );
  return { backend, calls, refuseWith: (e) => (refuse = e) };
}

const parsed = (argv) => parseArgv(["read", ...argv]);

describe("the read command", () => {
  const T0 = "2026-10-20T08:00:00.000Z";
  async function inHome(fn) {
    const home = mkdtempSync(path.join(tmpdir(), "gd-read-role-"));
    mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
    const fake = readBackend();
    const unregister = registerBackend(fake.backend);
    try {
      await withHome(home, async () => {
        upsertThread({ bot: BOT_ID, threadId: "rd_1", backend: "readable", title: "CoreBot · one", createdAt: T0 });
        upsertThread({ bot: OTHER_BOT_ID, threadId: "rd_other", backend: "readable", title: "GuideBot · two", createdAt: T0 });
        await fn(fake);
      });
    } finally {
      unregister();
    }
  }

  it("passes the role to the backend: --last 2 --assistant-only is the agent's last 2 replies", () =>
    inHome(async (fake) => {
      const out = await read(parsed(["rd_1", "--bot", BOT_ID, "--last", "2", "--assistant-only"]));
      assert.equal(out.ok, true);
      assert.deepEqual(texts(out), ["reply 2", "reply 3"]);
      assert.equal(out.role, "assistant");
      assert.deepEqual(fake.calls, [["read", { last: 2, all: false, role: "assistant" }]]);
      assert.equal("settle" in out, false, "no settle unless asked");
      const all = await read(parsed(["rd_1", "--bot", BOT_ID, "--all"]));
      assert.equal(texts(all).length, 6, "role all by default: both sides");
      await assert.rejects(read(parsed(["rd_1", "--bot", BOT_ID, "--role", "robot"])), /Invalid --role/);
      await assert.rejects(read(parsed(["rd_1", "--bot", BOT_ID, "--assistant-only", "--role", "user"])), /--assistant-only/);
    }));

  it("--settle reads, then settles in the same call, and returns both", () =>
    inHome(async (fake) => {
      const out = await read(parsed(["rd_1", "--bot", BOT_ID, "--last", "1", "--assistant-only", "--settle"]));
      assert.deepEqual(texts(out), ["reply 3"]);
      assert.deepEqual(out.settle, { ok: true, threadId: "rd_1", action: "settle", settled: true });
      assert.deepEqual(fake.calls.map((c) => c[0]), ["read", "settle"], "read first, settle after");
      assert.ok(readReadState(BOT_ID).threads.rd_1, "the read position was kept");
    }));

  it("--settle on a thread that is not the bot's: the read stands, the settle says why it was refused; --any-thread allows it", () =>
    inHome(async (fake) => {
      const out = await read(parsed(["rd_other", "--bot", BOT_ID, "--last", "1", "--settle"]));
      assert.equal(out.ok, true);
      assert.equal(texts(out).length, 1);
      assert.equal(out.settle.ok, false);
      assert.match(out.settle.error, /not one of this bot's threads.*--any-thread/);
      assert.deepEqual(fake.calls.map((c) => c[0]), ["read"], "nothing was settled");
      const allowed = await read(parsed(["rd_other", "--bot", BOT_ID, "--last", "1", "--settle", "--any-thread"]));
      assert.equal(allowed.settle.ok, true);
      assert.deepEqual(fake.calls.map((c) => c[0]), ["read", "read", "settle"]);
    }));

  it("--settle refused by the backend: the read stands and the error carries its code, redacted", () =>
    inHome(async (fake) => {
      fake.refuseWith(Object.assign(new Error("the backend said no (token=Zx81Qp0LmN4vR7tY2wK9)"), { code: "unsupported-capability" }));
      const out = await read(parsed(["rd_1", "--bot", BOT_ID, "--last", "1", "--settle"]));
      assert.equal(out.ok, true);
      assert.deepEqual(texts(out), ["third ask"]);
      assert.equal(out.settle.ok, false);
      assert.equal(out.settle.code, "unsupported-capability");
      assert.doesNotMatch(JSON.stringify(out.settle), /Zx81Qp0LmN4vR7tY2wK9/);
      assert.equal(getThread("rd_1").settledAt, undefined, "the store is untouched by a refused settle");
    }));

  it("--settle of a thread the backend says is deleted succeeds, as settle does", () =>
    inHome(async (fake) => {
      fake.refuseWith(Object.assign(new Error("Thread is deleted."), { code: "thread-gone" }));
      const out = await read(parsed(["rd_1", "--bot", BOT_ID, "--last", "1", "--settle"]));
      assert.deepEqual([out.settle.ok, out.settle.alreadyDeleted], [true, true]);
    }));
});

describe("--settle is read's flag only", () => {
  it("is on/off for read, and still takes its value for notify wake", () => {
    assert.equal(parseArgv(["read", "th_1", "--bot", "b", "--settle", "--last", "2"]).flags.settle, true);
    assert.equal(parseArgv(["read", "th_1", "--bot", "b", "--settle", "--last", "2"]).values.last, "2");
    const wake = parseArgv(["notify", "wake", "--bot", "b", "--settle", "60"]);
    assert.equal(wake.values.settle, "60");
    assert.equal(wake.flags.settle, undefined);
  });
});
