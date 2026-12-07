/** Timing and retry limits of the watcher core (lib/watcher/core/index.js re-exports the exported ones). */

/** Longest setTimeout delay (32-bit milliseconds); a stall window is far below it. */
export const MAX_TIMER_MS = 2_000_000_000;

/** Delivery rounds (each = deliverWake's own short retries) before a state is given up on. */
export const MAX_DELIVERY_ROUNDS = 3;
/** Wait before looking again at a user message the projection did not show yet. */
export const USER_RECHECK_MS = 5_000;
/** Look again this soon at a thread a bot is waiting on with `--wait`. */
export const BOT_WAIT_RECHECK_MS = 3_000;
/** A wake the bot hasn't `read` since is sent again this long after it was delivered… */
export const RESEND_FIRST_MS = 30 * 60_000;
/** …then this often… */
export const RESEND_EVERY_MS = 60 * 60_000;
/** …at most this many times. */
export const MAX_RESENDS = 6;
/** Look again this often at a hidden run that hasn't ended yet (e.g. still queued). */
export const HIDDEN_RUN_RECHECK_MS = 60_000;
/** Re-scan the processes of held background jobs this often (the exit watcher is the fast path). */
export const JOB_RESAMPLE_MS = 60_000;
/**
 * Work counts as busy (a stall or a job-running cap wake waits for it) only when its processes used at least this much
 * CPU per minute between two looks (5 s a minute, about 8% of one core): an idle dev server or file watcher (polling, a
 * few percent at most) ticks below it, a test run or a build far above.
 */
export const BUSY_CPU_MS_PER_MIN = 5_000;
/** A stall or a job-running cap wake waits for busy work at most this long: a process spinning in a loop is hung too. */
export const BUSY_DEFER_MAX_MS = 2 * 60 * 60_000;
/** A completed wake held only for dev servers goes once a look this long (or longer) saw them idle (a stray resample is shorter). */
export const DEV_SERVER_IDLE_SAMPLE_MS = 30_000;
/**
 * How long a completed thread with a worktree must be idle (no new runs) before its worktree is
 * scanned for uncommitted changes and a long-running process. If both are found, a `stalled` wake
 * is sent even though `completed` already went out (see lib/watcher/core/stall-worktree.js).
 */
export const DEFAULT_WORKTREE_STALL_MS = 10 * 60_000;
/** Worktree stall checks (git status, and the process scan for a dirty worktree) running at once. */
export const WORKTREE_CHECK_CONCURRENCY = 4;
/** A process in the worktree is considered long-running if its elapsed time exceeds this. */
export const WORKTREE_LONG_RUNNING_SEC = 5 * 60;
/** A job-running wake reports a sample at most this old (else it re-scans first). */
export const JOB_CAP_FRESH_MS = 15_000;
/**
 * One process-table scan (a PowerShell spawn on Windows, ~1 CPU-second) serves every hold check that
 * can use it for this long: it lists every pid, whichever thread asks. A check needing a scan that
 * started later than the cached one (see scanProcesses) scans again.
 */
export const JOB_SCAN_TTL_MS = 60_000;
/** A thread's projection read for a wake's result or approval block is reused for this long (while the thread is unchanged). */
export const RESULT_PROJECTION_TTL_MS = 5_000;
/** State changes this close together go to the state file as one write (see schedulePersist). */
export const PERSIST_COALESCE_MS = 150;
/** Wakes remembered per thread for the single-wake rule (see wakeId); the oldest go first, long past their run. */
export const WOKEN_PER_THREAD_MAX = 32;
/** Run ends kept per thread for its next wake's `foldedEnds`; the oldest go first. */
export const FOLDED_PER_THREAD_MAX = 10;
/** A folded limit or pause notice goes out after all once the thread still hasn't resumed this long after its `resumeAt` (notices.js). */
export const NOTICE_GRACE_MS = 15 * 60_000;
/** A kept-open thread whose unsettle failed (or that still shows settled after one) is tried again this long after (keep-open.js). */
export const KEEP_OPEN_RETRY_MS = 60_000;
/** Unsettles tried for one settle of a kept-open thread before it is left settled (keep-open.js). */
export const KEEP_OPEN_MAX_TRIES = 3;
/** Kept-open threads unsettled at most this many times per KEEP_OPEN_WINDOW_MS, whatever keeps settling them (keep-open.js). */
export const KEEP_OPEN_MAX_REOPENS = 5;
/** See KEEP_OPEN_MAX_REOPENS. */
export const KEEP_OPEN_WINDOW_MS = 60 * 60_000;
/**
 * A bot's own settle counts for the settle its thread shows when made at most this long before it (two clocks, one write
 * each, finals.js); a thread's settle this close to its last run's end is one it made in that turn (gates/settled-final.js).
 */
export const BOT_SETTLE_SLACK_MS = 60_000;
/** A merge's settle, and its own wake, come at most this long after it (its settle, syncs, fold waits and retries; settled-final.js). */
export const MERGE_REPORT_LAG_MS = 10 * 60_000;
/** GitHub's merge time (whole seconds, its clock) against a settle's (T3's clock), when telling which came first (settled-final.js). */
export const MERGE_CLOCK_SKEW_MS = 5_000;
