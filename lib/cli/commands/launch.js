import { withDownloads } from "../../attachment-download.js";
import { runLaunch } from "../launch/pipeline.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `launch --bot <id> --project <id|title|path> [--instance <id>] --model <id|auto>
       [--difficulty <1-5> [--min-session <percent>] [--long | --short]] [--force]
       --title <text> (--prompt <text> | --prompt - | --prompt-file <path>)
       [--effort <id>] [--fast | --no-fast] [--ultracode | --no-ultracode] [--runtime <mode>] [--allow-full-access]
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
        On T3, --worktree can reuse your idle thread's clean, pushed checkout
        before settlement (checkout.reusedIdle). Its branch stays for send.
        With --worktree-path, --pr checks that worktree already has the PR's head (at it
        or ahead; worktree-not-on-pr otherwise) and uses it as it is.
        A --worktree-path a cleanup removed is made again on --branch (without LFS
        content with --skip-lfs; one that is there is used as it is).)
       [--skip-lfs] [--attach <path|https-url>]... [--wait] [--timeout <sec>]
       [--review auto|off]          (the review loop appended to the prompt: create
                                     the PR; before each round run pick --role review
                                     (this machine's reviewer, picked afresh); fix, at
                                     most 2 rounds; run the full suite once at the end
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
                                     with the same title, prompt, attachments and model toggles,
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
       Fast and Ultracode require support in the T3 model and account catalog.
       Codex uses the Fast or Standard tier. Other models may offer boolean toggles.
       With GROKBOT_DISPATCHER_BACKEND=codex: no --project or --instance, and
       --worktree is required; the output's session.open is the command that opens
       the thread live (codex resume --remote unix:// <id>).`;

/**
 * `launch --bot <id> --model --title (--prompt | --prompt-file) ...` plus the options the backend needs
 * (`turns.launchOptions`; t3: --project --instance): a new thread with its first turn, titled
 * "<display name> · <title>" (the bot needs a display name: `--bot-name`, kept in bots.json). A `--instance` left out
 * is the project's default (`project instance`), else the instance of the bot's latest thread there
 * (lib/cli/default-instance.js); one given always wins. Its steps are the launch stages (lib/cli/launch/stages/),
 * run in order by lib/cli/launch/pipeline.js.
 */
export async function run(parsed, _cmd, deps = {}) {
  // What `--attach <https:// URL>` downloaded is removed as soon as the thread is made, and whatever else happens.
  return withDownloads((downloads) => runLaunch(parsed, downloads, deps));
}
