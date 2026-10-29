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
