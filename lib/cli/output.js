import { redactedError, redactSecrets } from "../redact.js";

/** Error codes a command may put on its failure JSON (`code`), so a caller can branch on them; any other error carries only its message. */
export const KNOWN_ERROR_CODES = new Set([
  "auth-required",
  "merge-method-not-allowed",
  "auth-renew-failed",
  "already-answered",
  "thread-gone",
  "thread-archived",
  "thread-owned",
  "provider-session-gone",
  "not-limited",
  "no-reset-time",
  "no-eligible-candidate",
  "unsupported-capability",
  "unknown-backend",
  "session-taken-over",
  "context-cold-large",
  "awaiting-input",
  "session-busy",
  "session-in-use",
  "session-archived",
  "workspace-not-trusted",
  "not-installed",
  "bad-hook-event",
  "hook-inbox-full",
  "codex-unsupported-platform",
  "codex-not-installed",
  "codex-unreachable",
  "codex-rejected",
  "codex-timeout",
  "bad-base",
  "worktree-branch-busy",
  "worktree-branch-checked-out",
  "worktree-branch-mismatch",
  "worktree-dirty",
  "worktree-held",
  "worktree-not-fast-forward",
  "worktree-missing",
  "worktree-branch-gone",
  "pr-not-found",
  "upstream-unreachable",
  "bot-id-invalid",
  "command-key-reused",
  "command-key-running",
  "command-key-unfinished",
  "bot-name-invalid",
  "bot-name-missing",
  "bot-migrate-conflict",
  "watcher-starting",
  "gate-failed",
  "merge-failed",
  "merge-in-thread",
  "merge-already-pending",
  "pr-not-open",
  "head-moved",
  "sync-held",
  "sync-dirty",
  "sync-diverged",
  "sync-detached",
  "sync-branch-missing",
  "login-start-unsupported",
  "login-start-failed",
  "args-cut-by-cmd",
  "prompt-not-utf8",
  "prompt-empty",
  "pause-at-ambiguous",
  "launch-invalid",
  "invalid-branch",
  "harness-home-unknown",
  "harness-settings-unreadable",
  "harness-from-worktree",
  "harness-action-unknown",
  "dry-run-ancestry-unverified",
  "worktree-not-on-pr",
  "compute-wait-timeout",
  "compute-disk-low",
  "compute-unknown-kind",
  "compute-not-started",
  "compute-command-failed",
  "compute-memory-stopped",
  "no-verify-policy",
  "verify-policy-invalid",
  "verify-no-base",
  "verify-no-commit",
  "verify-failed",
]);

export function printJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

/** A `fail` inside captureFailures: the JSON it would have printed (`payload`) and its exit code. */
export class CommandFailure extends Error {
  constructor(payload, exitCode = 1) {
    super(payload.error);
    this.payload = payload;
    this.exitCode = exitCode;
  }
}

let capturing = 0;

/**
 * Run `fn` with `fail` throwing a CommandFailure instead of printing and exiting, so one command of several (batch)
 * fails alone.
 */
export async function captureFailures(fn) {
  capturing++;
  try {
    return await fn();
  } finally {
    capturing--;
  }
}

export function fail(error, code = 1, extra = {}) {
  const message =
    typeof error === "string"
      ? redactSecrets(error)
      : redactedError(error);
  const payload = { ok: false, error: message, ...extra };
  if (capturing) throw new CommandFailure(payload, code);
  printJson(payload);
  process.exit(code);
}
