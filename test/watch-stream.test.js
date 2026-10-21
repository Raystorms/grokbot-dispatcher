import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createPollLoop,
  createShellStream,
  PING_MS,
  POLL_CONNECTED_MS,
  POLL_DISCONNECTED_MS,
  SUBSCRIBE_TIMEOUT_MS,
} from "../lib/watch-stream.js";

/** Manual clock: timers fire only when `advance` passes them. */
function fakeTimers() {
  let now = 0;
  let seq = 0;
  const pending = new Map();
  const add = (fn, ms, every) => {
    const id = ++seq;
    pending.set(id, { at: now + ms, fn, every });
    return id;
  };
  return {
    setTimeout: (fn, ms) => add(fn, ms, 0),
    setInterval: (fn, ms) => add(fn, ms, ms),
    clearTimeout: (id) => pending.delete(id),
    clearInterval: (id) => pending.delete(id),
    now: () => now,
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...pending.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        const [id, timer] = next;
        now = timer.at;
        if (timer.every) timer.at += timer.every;
        else pending.delete(id);
        timer.fn();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

class FakeSocket {
  static all = [];
  constructor() {
    this.sent = [];
    this.closed = false;
    FakeSocket.all.push(this);
  }
  send(text) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
  open() {
    this.onopen?.();
  }
  frame(msg) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

function setup() {
  FakeSocket.all = [];
  const timers = fakeTimers();
  const events = [];
  const drops = [];
  const values = [];
  const stream = createShellStream({
    openSocket: async () => new FakeSocket(),
    onValues: (v) => values.push(v),
    onDrop: (reason) => drops.push(reason),
    log: (event, fields) => events.push({ event, ...fields }),
    timers,
  });
  return { timers, stream, drops, values, events };
}

describe("shell stream", () => {
  it("treats a subscribe that never answers as a failed connection, even while pongs arrive", async () => {
    const { timers, stream, drops } = setup();
    await stream.start();
    const ws = FakeSocket.all[0];
    ws.open();
    assert.equal(ws.sent[0].tag, "orchestration.subscribeShell");
    // T3 answers pings but never the subscription.
    for (let i = 0; i < 3; i++) {
      await timers.advance(PING_MS / 4);
      ws.frame({ _tag: "Pong" });
    }
    assert.equal(stream.connected, false);
    await timers.advance(SUBSCRIBE_TIMEOUT_MS);
    assert.deepEqual(drops, ["no-subscription"]);
    assert.equal(ws.closed, true);
    await timers.advance(POLL_DISCONNECTED_MS);
    assert.equal(FakeSocket.all.length, 2, "reconnected");
  });

  it("also gives up on a socket that never opens", async () => {
    const { timers, stream, drops } = setup();
    await stream.start();
    await timers.advance(SUBSCRIBE_TIMEOUT_MS + 1);
    assert.deepEqual(drops, ["no-subscription"]);
  });

  it("stays up while subscribed, acks chunks, and drops once on close", async () => {
    const { timers, stream, drops, values } = setup();
    await stream.start();
    const ws = FakeSocket.all[0];
    ws.open();
    ws.frame({ _tag: "Chunk", requestId: "1", values: [{ kind: "snapshot" }] });
    assert.equal(stream.connected, true);
    assert.deepEqual(ws.sent.at(-1), { _tag: "Ack", requestId: "1" });
    assert.equal(values.length, 1);
    // Quiet but answering pings: alive well past the subscribe timeout.
    for (let i = 0; i < 6; i++) {
      await timers.advance(PING_MS);
      ws.frame({ _tag: "Pong" });
    }
    assert.deepEqual(drops, []);
    ws.close();
    assert.deepEqual(drops, ["closed"]);
    assert.equal(stream.connected, false);
  });
});

describe("poll loop", () => {
  it("polls at once when the stream drops instead of waiting out the 60 s interval", async () => {
    const timers = fakeTimers();
    let connected = true;
    const polls = [];
    const loop = createPollLoop({
      poll: async () => polls.push(timers.now()),
      isConnected: () => connected,
      timers,
    });
    await loop.start();
    await flush();
    assert.deepEqual(polls, [0]);
    await timers.advance(5_000);
    connected = false;
    loop.kick();
    await flush();
    assert.deepEqual(polls, [0, 5_000], "polled right away");
    await timers.advance(POLL_DISCONNECTED_MS);
    assert.deepEqual(polls, [0, 5_000, 15_000], "then fast");
    connected = true;
    await timers.advance(POLL_DISCONNECTED_MS);
    await timers.advance(POLL_CONNECTED_MS);
    assert.deepEqual(polls, [0, 5_000, 15_000, 25_000, 85_000], "slow again once connected");
  });

  it("never runs two polls at once; a kick during a poll runs one more after it", async () => {
    const timers = fakeTimers();
    let release;
    let calls = 0;
    const loop = createPollLoop({
      poll: () => {
        calls++;
        return calls === 1 ? new Promise((r) => (release = r)) : Promise.resolve();
      },
      isConnected: () => false,
      timers,
    });
    loop.start();
    loop.kick();
    loop.kick();
    assert.equal(calls, 1);
    release();
    await flush();
    assert.equal(calls, 2);
  });
});
