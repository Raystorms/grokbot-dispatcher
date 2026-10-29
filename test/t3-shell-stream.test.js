import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createShellStream, PING_MS, RECONNECT_MS, SUBSCRIBE_TIMEOUT_MS } from "../lib/backend/t3/shell-stream.js";
import { fakeTimers } from "./helpers/fake-timers.js";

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
    await timers.advance(RECONNECT_MS);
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
