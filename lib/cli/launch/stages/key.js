import { attachmentsDigest, claimKey, failKey, launchRunningError, recordLaunch } from "../../../state/command-keys.js";
import { buildLaunchKeySpec, unsureLaunchError } from "../check.js";
import { finish, problem } from "../result.js";

/**
 * With --key, a retry of a launch whose reply was lost gets the first one's output (`replayed: true`), before any
 * worktree is prepared (lib/state/command-keys.js). That first launch may have had no key: every launch is kept with
 * its intent (title, prompt, attachments), and a new key adopts a launch without one that has the same intent (the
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

export const stage = { name: "key", run };
