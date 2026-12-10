// Messages recorded from the real Codex CLI's app-server daemon (test/fixtures/codex-<version>/), with each
// `<uuid:N>` placeholder filled in from test/fixtures.js (the only file allowed to hold UUIDs).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { codexUuid } from "./fixtures.js";

export const CODEX_VERSION = "0.165.0";

/** One fixture file, its placeholders filled in. */
export function codexFixture(name) {
  const text = readFileSync(new URL(`./fixtures/codex-${CODEX_VERSION}/${name}.json`, import.meta.url), "utf8");
  return JSON.parse(text.replace(/<uuid:(\d+)>/g, (_m, n) => codexUuid(Number(n))));
}

/** The fixture's notifications and server requests, in order (responses left out). */
export const streamOf = (fixture) => fixture.messages.filter((m) => m.notification || m.request);

/** The result of the fixture's first answer to `method`. */
export const responseOf = (fixture, method) => fixture.messages.find((m) => m.response?.method === method)?.response.result;

/** About when the fixtures were recorded (their turns, and the ones the tests make up next to them, end by then). */
export const RECORDED_AT_MS = Date.parse("2026-10-29T10:00:00.000Z");

/**
 * The real clock, set back to a minute after the fixtures were recorded: a watcher core on it sees their turns as
 * just ended, whatever today's date (on the real clock they age into the idle-for-a-day reminder).
 */
export function recordedClock() {
  const start = Date.now();
  return () => RECORDED_AT_MS + 60_000 + (Date.now() - start);
}

/** A short wait, for a test that polls. */
export const tick = () => new Promise((r) => setTimeout(r, 5));

/** Polls `cond` (every `step`, up to 400 times) until it holds; fails the test with `what` when it never does. */
export async function until(cond, what, step = tick) {
  for (let i = 0; i < 400 && !(await cond()); i++) await step();
  assert.ok(await cond(), what);
}

/** CODEX_HOME at the fake daemon, and no real `codex` to start (a test never reaches the user's daemon). */
export async function withCodexHome(daemon, fn) {
  const saved = { home: process.env.CODEX_HOME, bin: process.env.GROKBOT_DISPATCHER_CODEX_BIN };
  process.env.CODEX_HOME = daemon.home;
  process.env.GROKBOT_DISPATCHER_CODEX_BIN = path.join(daemon.home, "no-codex-here");
  try {
    return await fn();
  } finally {
    for (const [k, v] of [["CODEX_HOME", saved.home], ["GROKBOT_DISPATCHER_CODEX_BIN", saved.bin]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
