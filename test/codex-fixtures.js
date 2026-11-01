// Messages recorded from the real Codex CLI's app-server daemon (test/fixtures/codex-<version>/), with each
// `<uuid:N>` placeholder filled in from test/fixtures.js (the only file allowed to hold UUIDs).
import { readFileSync } from "node:fs";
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
