import { redactedError } from "../../../redact.js";
import { attachmentsDigest, claimKey, failKey, inspectKey, launchRunningError, recordLaunch } from "../../../state/command-keys.js";
import { buildLaunchKeySpec, makeProblem, unsureLaunchError } from "../check.js";
import { finish, problem } from "../result.js";

/**
 * With --key, a retry of a launch whose reply was lost gets the first one's output (`replayed: true`), before any
 * worktree is prepared (lib/state/command-keys.js). That first launch may have had no key: every launch is kept with
 * its intent (title, prompt, attachments and model toggles), and a new key adopts a launch without one with that intent (the
 * `adopt` stage looks again right before the thread is made).
 * Its patch: `key`, `digest` and `intent` for that later look, `track(fn)`, which notes this launch's progress under
 * its key (or under its record without one, whose writes never fail the launch), and `keyFailed(e)`: a failure before
 * the thread exists frees the key; one after the request went out leaves the retry to look.
 */
function run({ bot, values, flags, parsed, attachments, title }) {
  const { key } = parsed;
  const { intent, digest: computedDigest } = buildLaunchKeySpec({ values, flags, parsed, attachmentsSum: attachmentsDigest(attachments) });
  let digest = null;
  /** The name a launch without --key is kept under (recordLaunch), so a retry with a key can find it. */
  let anon = null;
  if (key) {
    digest = computedDigest;
    const claim = claimKey({ bot, key, command: "launch", digest, intent });
    if (claim.replay) return finish({ ...claim.replay, replayed: true });
    if (claim.waiting) return problem(launchRunningError(key, claim.waiting));
    if (claim.unsure) return problem(unsureLaunchError(bot, key, title, claim.unsure));
  } else {
    // Kept only so a retry with a key can adopt it: a launch never fails for want of that record.
    try {
      anon = recordLaunch({ bot, intent });
    } catch {
      anon = null;
    }
  }
  const track = (fn) => {
    if (key) return fn(key);
    if (!anon) return undefined;
    try {
      return fn(anon);
    } catch {
      return undefined;
    }
  };
  return { key, digest, intent, track, keyFailed: (e) => track((k) => failKey(bot, k, e)) };
}

/** What the key would find, in a dry run: a problem, a warning, or (`replay`) the output a retry would replay. */
function inspected(ctx) {
  const { bot, values, flags, parsed, attachments, title, found } = ctx;
  // A URL attachment isn't downloaded in a dry run, so its digest (and the launch's) is unknown.
  const attachmentsSum = attachments.every((a) => typeof a.path === "string" && a.path) ? attachmentsDigest(attachments) : null;
  const { intent, digest } = buildLaunchKeySpec({ values, flags, parsed, attachmentsSum });
  const key = parsed.key;
  try {
    const got = inspectKey({ bot, key, command: "launch", digest, intent });
    if (got.unverified) {
      found.warnings.push(
        `--key "${key}" already exists (${got.existingState}), but digest verification requires downloading URL attachments; live launch will replay if identical or reject with command-key-reused if different.`,
      );
      return { keyUnverified: true };
    }
    if (got.replay) return { replay: got };
    if (got.waiting) {
      const err = launchRunningError(key, got.waiting);
      found.problems.push(makeProblem("key", err.message, "Wait for the in-flight launch to finish, then retry with the same --key.", { code: err.code }));
    } else if (got.unsure) {
      const err = unsureLaunchError(bot, key, title ?? values.title?.trim() ?? "", got.unsure);
      found.problems.push(makeProblem("key", err.message, "Inspect the earlier launch attempt before launching again with a new --key.", { code: err.code }));
    }
  } catch (e) {
    const fix =
      e?.code === "command-key-reused"
        ? "Use a new --key for a different launch, or re-run with the original flags to replay."
        : "Wait for the in-flight launch to finish before retrying with the same --key.";
    found.problems.push(makeProblem("key", redactedError(e), fix, { code: e.code }));
  }
  return {};
}

/**
 * `--dry-run`: the key read, never claimed. A retry that would replay (and nothing found wrong so far) ends the dry
 * run with what it would replay, before the backend is asked anything, as a real launch's replay does.
 */
function dryRun(ctx) {
  const { bot, parsed, attachmentsValid, worker, found } = ctx;
  if (!parsed.key || !bot || !attachmentsValid) return undefined;
  const { replay, keyUnverified } = inspected(ctx);
  if (keyUnverified) return { keyUnverified };
  if (!replay || found.problems.length) return undefined;
  const { warnings } = found;
  return finish({
    ok: true,
    dryRun: true,
    wouldReplay: true,
    ...(replay.wouldAdopt ? { wouldAdopt: true } : {}),
    key: parsed.key,
    replay: replay.replay,
    backend: worker.backend,
    ...(warnings.length ? { warnings } : {}),
  });
}

export const stage = { name: "key", run, dryRun };
