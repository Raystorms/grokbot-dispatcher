import { guard as credentialPrint } from "./credential-print.js";
import { guard as discardChanges } from "./discard-changes.js";
import { guard as forcePush } from "./force-push.js";
import { guard as killByName } from "./kill-by-name.js";
import { guard as leadMerges } from "./lead-merges.js";
import { guard as machinePower } from "./machine-power.js";
import { guard as newWorktree } from "./new-worktree.js";
import { guard as sharedStash } from "./shared-stash.js";
import { guard as workerCheckout } from "./worker-checkout.js";

/**
 * The fleet's guards: what no thread on any device does without saying why. Each is its own file,
 * `lib/harness/guards/<id>.js`, exporting `guard`, and a row here:
 * - `id`: its name, which is also its file's, and what `harness allow` takes;
 * - `about`: one line for `harness status`;
 * - `allow`: who may let it pass. `self`: the thread itself, with its reason. `owner`: only when the user or the lead
 *   asked for exactly this;
 * - `check(ctx)`: null to let the action on, else `{ reason, instead? }`. It decides and does nothing else. `ctx` is made by
 *   lib/harness/guard-context.js: `action` (lib/harness/input.js), `session`, `sessionId`, `checkout`, `git(args, dir)`, `merge`,
 *   `env`, `cli(args)`. A command whose folder is only known at run time (`cd "$DIR" && …`) has the `dir` null: it counts as
 *   run in `checkout`, the session's own.
 * A repository's own guards are entries of its rules file instead (lib/harness/rules-file.js).
 */
export const GUARDS = [discardChanges, sharedStash, forcePush, newWorktree, workerCheckout, leadMerges, credentialPrint, killByName, machinePower];
