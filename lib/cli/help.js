/** The CLI's --help text (flags as lib/cli/parse-args.js reads them). */

export function commandHelp() {
  return `grokbot-dispatcher — T3 Code helper for bots (orchestration protocol 2)

A thread <id> may be the full id or the start of its own id (after the last ":"), e.g. f00dcafe.

--bot <id> is the bot's Grok Bot agent ID (a UUID; it never changes, and it is not a secret).
--bot-name <name> (with --bot, on any command) keeps the bot's display name, used in thread
titles ("<name> · <title>"), the threads/sessions output and the setup page; launch and fork
need one, given once. A rename is the same flag with the new name.

Commands:
  auth [--bot <id>] [--renew]     (the one T3 API key all bots share; --renew replaces it now)
  projects
  project add --bot <id> --path <absolute folder> [--title <text>]
  project upstream --path <repository folder> [--upstream <remote name | owner/name> | --off]
       The repository's upstream, for a checkout whose origin is a fork: new worktrees start
       from its default branch (fetched first), and --pr fetches pull requests from it.
       Without --upstream or --off, shows it.
  project instance [--bot <id> --project <id|title|path>] [--instance <id> | --off]
       The project's default provider instance, which launch uses when --instance is left out
       (T3). Set with --instance, cleared with --off, shown with neither; with no --project,
       every project's default. Without a default, launch takes the instance of the bot's
       latest thread in that project.
  threads [--bot <id>] [--active] [--compact]
       --active: only threads neither settled nor archived. --compact: one short row each, its id
       first (what --thread takes), then title, status and only what marks it out (branch, group,
       takeover, snoozed, settled, a busy thread's current step).
  thread <id>                       (full snapshot, ~170 KB; prefer read)
  sessions [--bot <id>] [--backend <name>] [--json]
       Every bot-run thread or session across backends (every configured bot, or one
       with --bot): bot, backend, title, status (running | waiting | idle |
       taken-over | unknown), last activity, and the exact command that opens it
       live (T3: none yet; claude: claude attach <id>; codex: codex resume --remote
       unix:// <id>). --json is accepted; the output is always JSON.
  store [--check]
       What the thread store holds: Active and Settled threads in total, per backend
       and per bot, its files and the migration that filled it.
  store --search [<text>] [--state active|settled] [--bot <id>] [--backend <name>]
        [--branch <name>] [--pr <link|number>] [--id <prefix>] [--title <words>] [--limit <n>]
       The stored threads matching every filter, newest first (no backend is asked).
  read <id> --bot <id> [--last <n> | --all] [--role assistant|user|all | --assistant-only]
       [--steps] [--settle [--any-thread]]
       New user/assistant messages since this bot's last read, plus status and
       anything waiting on an answer (approvals with a risk hint), awaiting
       (plan-ready / asked-you), limit and pause. Works on any thread; changes nothing in T3.
       --role keeps only that side's messages (default all); --last <n> then counts only
       them, so --last 3 --role assistant is the agent's last 3 replies. --assistant-only is
       --role assistant. Messages a role hides count as read (hiddenByRole says how many).
       --settle settles the thread right after the read, in the same call (what settle does,
       same checks: your own thread unless --any-thread). The output has the read plus
       settle: {ok: true, ...} or settle: {ok: false, error} (the read stands either way).
  launch --bot <id> --project <id|title|path> [--instance <id>] --model <id|auto>
         [--difficulty <1-5> [--min-session <percent>] [--long | --short]] [--force]
         --title <text> (--prompt <text> | --prompt - | --prompt-file <path>)
         [--effort <id>] [--runtime <mode>] [--allow-full-access]
         [--local | --worktree] [--branch <name>] [--base <ref> | --pr <n>]
         [--repo-path <path> | --worktree-path <path>]
         (--model auto --difficulty <1-5> with --instance left out: picks instance,
          model and effort from usage pacing as \`pick\` does and puts instance, model,
          effort and reason in the output; an explicit --instance or --model still wins.
          If every candidate (or an explicit model's relevant window) is under its floor,
          the launch is held (held: true, blockedBy, expectedStartAt) and started
          automatically when the first relevant window resets, with a non-pooling
          held-launch wake; --force starts it anyway, and with no low-usage pause unless
          --pause-at / --pause-at-weekly is given too, or --keep-pause (a held launch's
          own start keeps its thresholds that way).
          --instance left out with an explicit --model: the project's default, see project
          instance, else the instance of this bot's latest thread in the project.
          --worktree without either: a worktree of the project's folder. --pr <n>: its
          branch, pr-<n> unless --branch, starts from that pull request's head, fetched
          from the project's upstream, else origin; a contributor fork's PR works too.
          With --worktree-path, --pr checks that worktree already has the PR's head (at it
          or ahead; worktree-not-on-pr otherwise) and uses it as it is.
          A --worktree-path a cleanup removed is made again on --branch (without LFS
          content with --skip-lfs; one that is there is used as it is).)
         [--skip-lfs] [--attach <path|https-url>]... [--wait] [--timeout <sec>]
         [--review auto|off]          (the review loop appended to the prompt: create
                                       the PR; before each round run pick --role review
                                       (this machine's reviewer, picked afresh); fix, at
                                       most 3 rounds; run the full suite once at the end
                                       (sha, counts, failures shared with main); stop at
                                       "PR ready, review clean", never merge. Default:
                                       on for a launch in a worktree or on a branch,
                                       off otherwise. review in the output (and
                                       --dry-run) names who would review now.)
         [--dry-run]                  (check flags, project, instance, model/effort,
                                       worktree and branch without creating a thread,
                                       worktree or branch; reports what it would do, or
                                       every problem at once with a fix for each)
         [--pause-at <percent|off>]   (5-hour window: percent of usage LEFT; default
                                       10% for every bot unless overridden by notify
                                       pause-at --percent or settings.json
                                       defaultPauseAt; 10 = wrap up, compact and resume
                                       after reset once under 10% is left; also any
                                       window that is neither 5-hour nor weekly;
                                       --pause-at off or --pause-at --off turns it off
                                       (the 5-hour one only: add --pause-at-weekly off
                                       to turn pausing off altogether); above 50 only
                                       as <n>left)
         [--pause-at-weekly <percent|off>]
                                      (the same for the weekly window; default 2%
                                       unless overridden by notify pause-at --weekly
                                       or settings.json defaultPauseAtWeekly; off or
                                       --off turns it off; above 50 only as <n>left)
         [--no-pause]                 (no low-usage pause on either window: both
                                       thresholds off; takes no --pause-at of its own)
         [--group <name>]             (wake group: woken once, when every thread
                                       in it is done; see group)
         [--keep-open]                (kept open after T3 settles it on its PR's
                                       merge; see keep-open)
         [--key <id>]                 (a retry with the same key returns the first
                                       launch's output instead of a second thread;
                                       a new key also replays a launch without one
                                       with the same title, prompt and attachments,
                                       last hour)
         [--remote-control]           (claude backend: also show the session in
                                       the Claude apps; off by default unless the
                                       Remote Control setting is turned on)
         --attach takes a file on this computer or an https:// address (downloaded first, up to
         10 MiB for an image and 50 MiB for any other file, images and common files only; removed
         after sending). Public addresses only: nothing on this machine or network.
         --runtime: full-access (needs --allow-full-access) | auto | auto-accept-edits |
         approval-required; it wins. Left out: on T3 the mode of the T3 thread running the
         launch (T3CODE_THREAD_ID), else the default runtime mode in T3's own settings (the
         project's, else T3's), else full-access (auto when T3's default can't be
         read); on claude and codex auto. On T3, a
         mode the provider doesn't offer runs in the widest one it offers below it
         (warnings says so). runtimeMode in the output is the mode the thread got,
         runtimeFrom where it came from (flag | parent | t3-project | t3-settings | default).
         --effort sets the model's reasoning level (on Antigravity its thought_level).
         With GROKBOT_DISPATCHER_BACKEND=codex: no --project or --instance, and
         --worktree is required; the output's session.open is the command that opens
         the thread live (codex resume --remote unix:// <id>).
  send --bot <id> --thread <id> (--prompt <text> | --prompt - | --prompt-file <path>)
       [--attach <path|https-url>]... [--wait] [--timeout <sec>] [--key <id>] [--any-thread]
       [--despite-takeover]   (into a taken-over T3 thread: only if you must)
       [--despite-request] [--force-context]   (into a thread waiting on input / cold and large; below)
       [--keep-open]   (marks the thread as keep-open does; your own thread only)
       [--pause-at <percent|off>] [--pause-at-weekly <percent|off>] [--no-pause]
                       (changes the thread's own pause thresholds as pause-at does, checked
                       like launch's, before anything is sent; --no-pause turns both off)
       [--fold]   (T3, text only: appended to your own message still queued in the thread, so
                  both run as one turn with one wake: landed: folded; with none queued, with
                  --attach, or refused by T3 (foldRefused), sent as usual)
       Reports landed: started | steered | queued | held | stuck | folded. A retry with the
       same --key returns the first send's output (replayed: true), never sends twice.
       A settled thread is unsettled by the send itself: no unsettle first. A thread whose
       worktree folder is gone gets it made again on its branch first (worktreeRecreated);
       nothing is deleted or reset. --attach takes an https:// address too, as launch does.
       A thread waiting on a question or approval is refused (awaiting-input: send doesn't resolve
       it; run the answer or approve command its resolveWith names). A thread whose prompt cache
       is cold (no model activity for longer than its provider's cache lifetime, 60 min by default)
       AND whose context is over 200k tokens is refused (context-cold-large: start a fresh thread with
       next and the handoff it wrote, which settles this one; never ask the old thread for a handoff).
       notify.json's contextGuard sets maxTokens and cacheMinutes. Not checked on the codex backend.
       --prompt - (launch, send, next) reads the prompt from stdin, UTF-8. On Windows a
       multi-line prompt goes in that way (or --prompt-file): grokbot-dispatcher.cmd
       would cut an inline one at its first line break, and refuses (args-cut-by-cmd).
  compact --bot <id> --thread <id> [--any-thread] [--wait] [--timeout <sec>] [--despite-takeover]
  interrupt --bot <id> --thread <id> [--any-thread] [--despite-takeover]
  stop --bot <id> --thread <id> [--any-thread] [--despite-takeover]
       Ends a run that is going (T3: interrupted, then the provider sessions detached;
       if it still goes: runActive, nothing detached, a note to run interrupt). On the
       bot's own thread, the failed or stalled wake of the run it stopped says
       stopped-on-purpose.
  answer --bot <id> --thread <id> (--answer <text> | --answers <json>)
         [--request <id>] [--any-thread] [--despite-takeover]      (reply to a question)
  approve --bot <id> --thread <id> --decision <accept|acceptForSession|
          acceptAlways|decline|cancel> [--request <id> | --all] [--any-thread] [--despite-takeover]
       --all: the same decision for every approval pending on the thread (an approval
       wake that lists several in its approvals).
  model --bot <id> --thread <id> --model <id> [--instance <id>]
        [--effort <id>] [--any-thread]        (between turns only)
  settle | unsettle --bot <id> --thread <id> [--thread <id>]... [--any-thread]
       Several threads in one call: --thread for each (or the ids after the command); each is
       done in turn, one failing not stopping the rest: results (each { thread, ok, ... }),
       done, failed; exit 1 when one failed. archive and unarchive take several too.
       settle: done (the watcher stops tracking it; a turn whose end never reached you still
       gets its final wake; a takeover of it ends).
       unsettle: back to Active (the setup page's Settle and Reactivate run the same).
       On codex, settle also archives the thread in the ChatGPT app; unsettle unarchives it.
       unsettle of your own archived thread unarchives it first (unarchived: true).
       On claude, the watcher also turns a settled session's Remote Control off once it is idle.
       On T3, an approval whose agent (provider session) is gone is cleared first: its run is
       interrupted, then the thread settles (clearedRequests). If T3 won't, code
       provider-session-gone: archive the thread instead.
  archive | unarchive --bot <id> --thread <id> [--any-thread]   (not on codex: settle archives)
  snooze | unsnooze --bot <id> --thread <id> [--any-thread]   (T3 only)
       snooze: on hold until unsnoozed (T3's own snooze, no wake time), settled threads too.
       While snoozed the watcher sends no wake for it and arms no limit resume; threads
       and read show snoozed: true. unsnooze, or a send into it, takes it off; what
       happened meanwhile is not replayed. T3 refuses it while an approval waits or a
       run is queued, and settling a thread ends its snooze.
  rename --bot <id> --thread <id> --title <text> [--any-thread]
  fork --bot <id> --thread <id> [--title <text>] [--from-run <runId>] [--no-pause] [--any-thread]
       The fork takes the thread's own pause thresholds; --no-pause gives it none.
  group --bot <id> --thread <id> (--name <name> | --off)
       Links the bot's thread into a wake group (or takes it out). A member's completed
       wake waits while another member still works; the last one's wake carries every
       held result (group.members). Questions, approvals and failures still wake at once.
  keep-open --bot <id> --thread <id> [--off]
       Keeps your own thread open: when T3 settles it because its PR merged, the watcher
       sends its final wake as usual, then unsettles it, so it keeps auto-compacting and
       waking you. --off takes the mark off; settle (and next, read --settle) does too, and
       the thread stays settled. merge and merge-when-green leave a marked thread
       unsettled (keptOpen). Not undone: a settle of a snoozed, archived or taken-over
       thread. Marking a settled thread doesn't reopen it (unsettle does). threads and
       read show keepOpen: true.
  pause-at --bot <id> --thread <id> [--percent <1-99> | --off] [--weekly <1-99|off>]
           [--reset] [--no-pause] [--any-thread]
       Changes a live thread's own low-usage pause thresholds without relaunching it or
       sending it anything: --percent / --off the 5-hour window's (as launch --pause-at),
       --weekly the weekly one's (as --pause-at-weekly); --reset drops both first, so the
       bot's or the dispatcher's apply; --no-pause (alone) turns both off. Checked like
       launch's (above 50 only as <n>left).
       The watcher uses them on its next look, a paused thread's included. With none,
       shows them; pauseThresholds is what is in effect and where each comes from.
  auto-resume --bot <id> --thread <id> [--off] [--any-thread]
       On by default: a thread stopped by a usage limit is resumed by T3 when the limit
       resets (the watcher arms it). --off opts the thread out, for later limit stops too;
       without --off it is back in (and armed now if it is stopped).
  takeover --bot <id> --thread <id> [--any-thread]
       The user has the thread (run it when they say so): every wake of it is held, those
       already planned or pooled too. Until handback, send, compact, interrupt, stop, answer,
       approve and next refuse it (session-taken-over), checked right before they post;
       --despite-takeover on any of them posts anyway (T3 only: a CLI session is never
       forced). To end the run as the user takes it, stop it before the takeover. The user
       typing in it pauses it the same way, silently (read shows takeover with what they typed).
  handback --bot <id> --thread <id> [--any-thread]
       The bot has it again: notifications resume from the current state, nothing replayed.
  worktree --bot <id> --repo-path <path> [--branch <name>] [--base <ref> | --pr <n>] [--skip-lfs] [--explain]
       A branch is used as it is (one only on origin is tracked), and only ever fast-forwarded,
       in a clean tree, to --base (else origin/<branch>, else the project's upstream default
       branch, else origin/<default>). The branch's own worktree whose folder is gone is made
       again there. With no origin remote nothing is fetched and the local default branch is used.
  gate --pr <n> [--repo-path <path>] [--test-timeout <min>]
       Read only: is the PR ready to merge? In the checkout of its head branch: fetched,
       HEAD is the PR's head, has origin/<base>, clean tree, privacy scan, the full test
       run (default 30 min), no leftover test processes, GitHub says mergeable. Pass/fail
       per check, test counts and the head sha; exit 1 (gate-failed) when one fails.
  sync --repo-path <path> [--branch <name>] [--restart-watcher]
       Fetch, then fast-forward the checkout (main or a worktree) to origin/<branch>; --branch
       switches to it when clean (tracking origin's). Refuses when dirty, diverged, or a thread
       that isn't settled holds the checkout. Never resets, cleans or deletes anything.
       --restart-watcher restarts this install's watcher (old and new pid and HEAD).
  merge --bot <id> --pr <n> [--method merge|squash|rebase] [--repo-path <path>] [--sync <path>]...
        [--restart-watcher] [--test-timeout <min>]
       The lead bot's one call: gate (refuses on any failure), gh pr merge --match-head-commit,
       settle the bot's thread that owns the branch, then sync. The method: --method, else the
       mergeMethod setting (setup page, Config tab), else a merge commit; one the repository
       turned off is refused (merge-method-not-allowed), never swapped. Refuses inside a
       dispatched thread's session or worktree: threads never merge their own PR.
  pr-status --pr <n> [--repo <owner/name> | --repo-path <path>] [--bot <id>]
       Read only, one answer for a wake: state, mergeable, base, head ref and sha, every check
       (required or not), a redacted log excerpt for each failed one and how it did on the
       base's last 5 commits (flaky hint); with --bot, the thread that owns the branch (full id)
       and whether its branch tip is the PR's head.
  merge-when-green --bot <id> --pr <n> [--repo <owner/name> | --repo-path <path>]
        [--method merge|squash|rebase] [--body <text>] [--thread <id>] [--sync <path>]...
        [--restart-watcher] [--rerun-failed-once] [--no-rerun-cancelled] [--no-update-branch]
        [--timeout <min>] [--repin]
       Only after the user approved the merge. Pins the PR's head and returns at once; the
       watcher waits for the required GitHub checks (default 180 min), merges that exact head,
       settles the thread, syncs, and sends one merge-result wake (or says why it didn't merge:
       a failed check with its log, head moved, conflict, timeout). Same method rules as merge.
       Retries once by itself instead of waking: checks only cancelled are re-run (off with
       --no-rerun-cancelled); a merge that lost a race to its base gets the base merged in by
       GitHub and merges once that head's checks pass (off with --no-update-branch).
       Again for the same head: updates the queued merge. The head moved since it was pinned:
       refused (head-moved, nothing changed); --repin pins the new head, only once the user
       approved the new commits.
  merge-when-green --cancel --bot <id> --pr <n> [--repo <owner/name>]
  next --bot <id> --thread <finished id> --title <text> (--prompt <text> | --prompt - | --prompt-file <path>)
       [--branch <name>] [--pr <n>] [--attach <path|https-url>]... [launch flags...] [--dry-run] [--despite-takeover]
       Settle a finished thread and launch the next one: its project, instance (else as launch), model, worktree
       and branch unless given (a different --branch, or --pr, gets a worktree of the same repository, the
       finished thread settled first; --pr without --branch is the branch pr-<n>, the thread's own when it
       worked on that PR). --attach goes to the next thread's first message, as launch's. With --model auto
       --difficulty <1-5> and no --instance, picks instance, model and effort from usage pacing instead of reusing
       the finished thread's. --dry-run checks everything without settling, recreating, or launching.
       --no-pause and --force work as on launch.
  batch [--file <path>] [--keep-going] [--dry-run] [--bot <id>] [--any-thread]
       Several commands in one call, in order: one per line from --file or stdin, written as after
       grokbot-dispatcher (quotes as in a shell), or a JSON array of its words; # comments. Each
       is checked as if run alone (its own --bot; a step without one takes the batch's --bot, and
       its --any-thread where the step takes it; listings too: threads, sessions and store --search
       then list the bot's own). One JSON object: ok, and each step's result in
       order. Stops at the first failure (the rest are skipped) unless --keep-going; exit 1 when a
       step failed. With --dry-run, checks every step (launch/next in full, other steps syntax-only,
       nothing executed or created) and reports all of them. Not batch, watch, setup or hook.
  usage
  pick (--difficulty <1-5> | --role <review>) [--min-session <percent>] [--long | --short] [--force] [--compact] [--explain]
       --compact: just the pick (instance, model, effort, reviewMethod, reviewWith: how to run the
       review with it). --force: the best under its floor rather than none. --explain: also every
       account here and every candidate, with its pacing and why it lost. Read only.
       Choose an account (provider instance), model and effort from weekly usage pacing (no --bot,
       nothing secret). Each tier's candidate runs on every account of its provider on this machine
       (two Claude sign-ins: both), each paced on its own. Coding uses --difficulty 1-5; reviews
       --role review (also reviewMethod; nothing usable: selfReview, /code-review in the thread).
       Takes only accounts set up, enabled and signed in here, never a pick.blocked model.
       Drops candidates below the 5-hour session floor (default 15%; --long 20%, --short 10%;
       --min-session overrides) or without limits data (unless the only option left), and picks
       the most weekly slack (actual left minus expected left). Within 7 points, tie-breaks by
       fewest threads running, starting or queued on that account across all bots.
       Tiers live in config/pick.json; override in settings.json under pick (blocked, accounts).
  hook --backend <name> --event <turn-ended|approval-requested|approval-resolved|prompt-submitted|session-ended>
       [--session <id>] [--kind <command|file-change|file-read|other>] [--outcome <completed|interrupted|failed>]
       Run by a CLI session's own hook (its JSON on stdin): queues the event for the watcher.
  watch [--status | --stop | --restart] [--dry-run]
  watch --login <on|off>
       Start the watcher (and its tray) when you log in, or no longer: Windows and macOS,
       per user, no admin rights. --status shows it as loginStart.
  doctor
       Each backend (T3 Code, Claude Code, Codex): ready, not installed, needs login or
       unreachable, with a hint on how to fix it; and the watcher's status. Starts no model.
  notify set --bot <id> [--connector <grokbot|openbot>] [--header <name>]
                                              (paste URL, then key or signing secret, at the
                                              prompt; --header is grokbot's; default grokbot)
  notify set --gui --bot <id> [--connector <grokbot|openbot>] [--header <name>] [--open] [--timeout <min>]
                                              (same as setup ui)
  notify list
  notify user --name <your name>              (kept in notify.json; no wake shows it now)
  notify pause-at --bot <id> [--percent <1-99> | --off] [--weekly <1-99|off>]
                                              (default --pause-at / --pause-at-weekly for
                                               the bot's threads, at least one: percent of
                                               usage LEFT on the 5-hour window (default 10%
                                               dispatcher-wide; --off disables it for this
                                               bot) and on the weekly one (default 2%;
                                               --weekly off disables it))
  notify wake --bot <id> [--policy <act|all>] [--settle <seconds>] [--pool <seconds>]
              [--approval-pool <seconds>] [--cap <wakes>] [--cap-window <seconds>]
              [--resend <input-only|all|off>] [--settle-after-work on|off]
              [--hold-queued on|off] [--nudge-early-end on|off] [--drop-after-stop on|off]
              [--settled-final drop|send] [--group-merges on|off] [--reset]
                                              (how eagerly the bot is woken; default act;
                                              --pool: wait this long so wakes of several
                                              threads go out as one wake; default
                                              settings.json wakePoolSeconds, else 30; 0 off;
                                              --approval-pool: wait this long so a thread's
                                              approvals go out as one wake; default 5;
                                              --cap/--cap-window: at most this many wakes per
                                              thread per window, the rest held and sent as one
                                              wake when it ends; default 3 per 300 s; 0 off;
                                              filters, on under act, off under all: settle
                                              again after background work ends, hold while a
                                              follow-up is queued, nudge a turn that ended
                                              mid-step once, drop wakes of a thread you
                                              stopped, drop a settled thread's final wake,
                                              fold a wake group's merges into its one wake)
  notify remove --bot <id>
  notify test --bot <id> [--thread <id>] [--dry-run]
  setup ui [--bot <id>] [--connector <grokbot|openbot>] [--header <name>] [--open] [--timeout <min>]
       Start a local setup page (127.0.0.1 only) and return at once with a one-time link
       (valid 10 minutes, single use) for the user to paste the webhook URL and key (openbot:
       its signing secret) into. --connector fixes the connector; without it the page offers both.
       Opens the browser only with --open (never over SSH). The page stops after a save,
       2 minutes idle, or 30 minutes (--timeout, 1-120). The key is never printed.
       Without --bot, it is the status page: Active and Settled Sessions tabs (with row
       and bulk actions) and a Config tab (the watcher, the merge method, Remote Control).
  setup ui --stop                             (stop the setup page)
  bot list
       Every bot with its ID, display name and whether its webhook is set, plus
       data still kept under an old name (\`legacy\`) that bot migrate moves.
  bot migrate --name <old name> --id <agent id>
       One-time move of a bot set up by name (its data files, notify.json entry,
       wake settings, sessions, watcher state) to its agent ID. Stops the watcher
       first, keeps a copy of every file it changes, refuses to overwrite data the
       ID already has, and does nothing when run again.

--attach <path> (launch, send; repeat it for several files) gives the turn real attachments, the
way T3's app does: images up to 10 MiB (80 MiB together), other files up to 50 MiB, at most 100.
A missing path or a file T3 refuses fails the command before the turn starts.

Backends: t3 (default) runs threads in T3 Code; claude runs each thread as a Claude Code
background session (GROKBOT_DISPATCHER_BACKEND=claude; launch then needs no --project or
--instance). Open one with \`claude agents\`, or \`claude attach <id>\` as launch prints it.
codex runs each thread in the Codex CLI's app-server daemon (GROKBOT_DISPATCHER_BACKEND=codex;
no --project or --instance either); open one with \`codex resume --remote\` as launch prints it.

Thread commands other than read act only on the bot's own threads (the ones it started,
kept in the thread store: threads.active.json and threads.settled.json in the data folder,
~/.grokbot-dispatcher by default) unless --any-thread is passed.

Global: --help, or help <command> (--help <command>) for one command's help as plain text.
The thread watcher (wakes bots via their routine webhook) starts on demand from
the thread commands (projects, threads, thread, read, launch, send, ...).`;
}

/** A "Commands:" line that starts a command's entry: `  name ...` or `  a | b ...`; continuation lines are indented further. */
const ENTRY_RE = /^ {2}([a-z][a-z-]*(?: \| [a-z][a-z-]*)*)(?:\s|$)/;

/**
 * The help of one command, as plain text: every entry of the "Commands:" section it heads (a command may have several,
 * `notify set`, `notify list` …). Null when the help has no such command.
 */
export function commandHelpFor(name, text = commandHelp()) {
  const want = String(name ?? "").trim().toLowerCase();
  if (!want) return null;
  const lines = text.split("\n");
  const blocks = [];
  let current = null;
  for (const line of lines.slice(lines.indexOf("Commands:") + 1)) {
    // The section ends at its first blank line.
    if (line.trim() === "") break;
    const m = ENTRY_RE.exec(line);
    if (m) {
      current = m[1].split(" | ").includes(want) ? [] : null;
      if (current) blocks.push(current);
    }
    current?.push(line.replace(/^ {2}/, ""));
  }
  return blocks.length ? blocks.map((b) => b.join("\n")).join("\n") : null;
}
