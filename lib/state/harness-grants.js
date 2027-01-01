import { mkdirSync, renameSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { harnessDir } from "../paths.js";
import { readJsonSafe, writeJsonAtomic } from "../json-store.js";

/**
 * Allowances for a guard, given with `harness allow`: one file per session and guard in `harness/grants/`. One is good
 * for the next matching call, within GRANT_MS; one given `minutes` is good for every matching call until it runs out.
 * A hook takes a single-use one by renaming it, so two hooks running at once can't both use it.
 */

/** How long a single-use allowance waits for its call. */
export const GRANT_MS = 10 * 60_000;

const dir = () => path.join(harnessDir(), "grants");
const safe = (id) => String(id).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);
const fileOf = ({ session, guard }) => path.join(dir(), `${safe(session)}.${safe(guard)}.json`);

/** Records an allowance; returns it as stored. */
export function giveGrant({ session, guard, reason, minutes = null }, now = Date.now()) {
  const grant = { guard, session, reason, givenAt: new Date(now).toISOString(), until: new Date(now + (minutes ? minutes * 60_000 : GRANT_MS)).toISOString(), once: !minutes };
  mkdirSync(dir(), { recursive: true });
  writeJsonAtomic(fileOf(grant), grant);
  return grant;
}

/** The session's allowance for `guard`, or null when there is none or it ran out. */
export function findGrant(who, now = Date.now()) {
  const grant = readJsonSafe(fileOf(who));
  return grant && Date.parse(grant.until) > now ? grant : null;
}

/** Uses up a single-use allowance; false when another call had it first. */
export function useGrant(who, grant) {
  if (!grant.once) return true;
  const file = fileOf(who);
  const taken = `${file}.${randomBytes(4).toString("hex")}.used`;
  try {
    renameSync(file, taken);
  } catch {
    return false;
  }
  unlinkSync(taken);
  return true;
}
