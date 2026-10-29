import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createPollLoop, POLL_CONNECTED_MS, POLL_DISCONNECTED_MS } from "../lib/watcher/poll-loop.js";
import { fakeTimers, flush } from "./helpers/fake-timers.js";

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
