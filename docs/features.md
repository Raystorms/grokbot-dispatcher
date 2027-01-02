# Features

What grokbot-dispatcher does, in more detail than the [README](../README.md). Every command, flag and wake field is in the [reference](reference.md).

## How it works

```mermaid
flowchart LR
    You["You<br/>(product owner)"] -->|goals, decisions| Lead["Grok Bot<br/>(lead)"]
    Lead -->|"launch / send / answer<br/>via grokbot-dispatcher"| Workers["Worker threads/sessions<br/>(T3, Claude Code, Codex)"]
    Workers -->|state changes| Watcher["Watcher<br/>(on your computer)"]
    Watcher -->|"webhook wake:<br/>completed, question,<br/>approval, limit, ..."| Lead
    Lead -->|reports, asks when needed| You
```

Your bot runs short `grokbot-dispatcher` commands on your computer. Each prints one small JSON object. A background watcher follows the bot's threads and posts to the bot's webhook routine when one of them finishes or needs something, so the bot never has to poll.

## Features

**Launching threads and worktrees**
- Start a T3 Code thread on any T3 project, with the account (instance), model and effort you choose; the bot's name is put in front of the title. Bots are known by their fixed Grok Bot agent ID (`--bot <id>`, not a secret), so renaming a bot keeps its threads, webhook and settings; its name is only shown.
- Work in the project folder (optionally on a branch) or in a worktree of the bot's own. A bot can reuse its own idle T3 thread's clean worktree once the branch is pushed, even before settlement. Sending to the old thread gives it a checkout on its original branch. Free worktrees are reused when they are clean, merged (squash merges included) and no thread holds them, or when every thread that worked there is settled: then what was never committed is saved to a git ref and reverted, and committed work stays on a branch. Otherwise nothing is force-cleaned, reset or discarded: a `--branch` that already exists is used as it is (a branch only on `origin` is tracked, as for a PR) and only ever fast-forwarded, in a clean tree, to `--base` or `origin/<branch>`; the output says what was done. A project with no `origin` remote works too: nothing is fetched and a new branch starts from the local commits (`launch --local --branch` from `HEAD`).
- `--skip-lfs` worktrees for reading big repos without downloading LFS files.
- A project can have a default provider instance (`project instance`), so `launch` needs no `--instance`: without one it uses that default, else the instance the bot's latest thread there ran on. An explicit `--instance` always wins.
- A pull request in one step: `launch --worktree --pr <n>` bases the worktree on the PR's head, also one from a contributor's fork. For a checkout whose `origin` is a fork that lags behind, `project upstream` names the repository it came from: new worktrees start from its default branch, and PRs are fetched from it.
- A worktree a cleanup deleted is made again on its branch the next time the thread gets a message (`send`, `next`); nothing is deleted or reset to do it.
- Unfinished work isn't lost: before a thread is stopped, paused, hits a usage limit or is replaced, what it left uncommitted is saved to a git ref, without touching its files or making a commit. The next thread on that branch is told how to take it. See [Saved work](reference.md#saved-work).
- On a Mac, a new worktree shares the main checkout's disk blocks, so it is made fast and takes almost no space until files change.
- The bot hears once when two of its threads or workers edit the same lines, before they have to be merged, in repositories with Git LFS too (`worktree --overlaps` lists them).
- When a thread or worker finishes, its work is merged in memory with what has landed meanwhile. A real conflict goes back to it once, while it still knows the work, and the bot sees how that went. See [The landing check](reference.md#landing-check).
- Register a folder as a T3 project.

**Follow-ups and answering questions**
- Send follow-ups; the output says where the message landed (started, steered into the running turn, queued, held or stuck). A second message while the bot's first is still queued can be folded into it (`send --fold`), so both run as one turn with one wake.
- `batch --bot <id>` runs several commands with one `--bot` for every line that gives none (listings included).
- A launch that writes code (in a worktree or on a branch) carries the review loop: create the PR, before each round the thread runs `pick --role review` and reviews with what it returns (picked afresh, from this computer's signed-in instances, else its own review), fix, at most 2 rounds, run the full test suite once on the final commit, or what the repository's verification policy says (sha, pass/fail counts, failures shared with main), stop at "PR ready, review clean", never merge. `--review off` leaves it out, `--review auto` adds it anywhere.
- `settle` (and `unsettle`, `archive`, `unarchive`) takes several threads in one call; `threads --active --compact` is a short list of the open ones, id first.
- `read --role assistant` (or `--assistant-only`) returns the agent's replies only, and `--last 3 --role assistant` the last three of them; `read --settle` reads a finished thread and settles it in the same call.
- `read` returns only what's new since the bot last looked, who wrote each message, and anything waiting: questions, approvals with a coarse risk hint, a plan ready for review.
- Answer questions and approvals as separate commands, so answering a question can never approve something. Already-answered requests are detected and not answered twice.
- Turn [Fast mode and Ultracode](reference.md#fast-mode) on or off independently when the T3 model and account offer them.
- Switch model between turns, compact, interrupt, stop, rename, fork, settle and archive.
- A bot can take on a T3 thread it didn't start, yours or another bot's, with `claim` (or `send --claim`, to prompt it in the same call): from then on that thread wakes this bot, and only this bot. Another bot's thread moves only when asked to (`--force`), and `--title` renames it on the way. See [`claim`](reference.md#claim---bot-id---thread-id---title-text---force----any-thread).

**Heavy jobs and verification**
- Unity runs, player builds, renders, GPU tools, Docker, full test suites and installs on one computer take turns in one queue: a thread puts `compute run --` in front of the command. Short jobs run beside long ones instead of behind them, only one Unity editor runs at a time, a timed benchmark gets the machine to itself, and GPU work waits while you are using the computer. There is no extra service to keep running, and `compute status` shows who waits for what. Each job is told how many cores it may use, cores that running jobs leave idle go to the next one, and when memory runs out (GPU memory too) only the job that took more than it said is stopped. See [The compute queue](reference.md#the-compute-queue-compute).
- A repository can say how its work is verified, in `.grokbot-dispatcher/verify.json`: which checks a change gets, and where the full suite runs (on each change's final commit, only at landing, or only when asked). `verify` runs what the change calls for and never repeats a check that already passed on the same code; the gate follows the same policy. A repository without the file keeps its own way. See [Give a repository its policy](reference.md#verify-policy).
- A repository can also list its build and log folders there, so worktrees don't fill the disk: old output goes when newer is there, and nothing git tracks is ever touched.

**Landing pull requests**
- `merge --bot <id> --pr <n>` is the lead bot's one call to land a thread's PR: it runs a read-only gate (head pushed, up to date with the base, clean tree, privacy scan, the full test run, no leftover test processes, GitHub says mergeable), merges exactly the gated commit (a merge commit by default; `--method squash|rebase`, or set the default on the setup page; a method the repository turned off is refused, never swapped), settles the thread that owned the branch and fast-forwards the checkouts you name. `gate` and `sync` run those parts alone. Nothing deletes a branch or a worktree, and a thread can never merge its own PR. See [Landing a PR](reference.md#landing-a-pr-gate-sync-merge).
- For a repository whose checks run on GitHub, `pr-status` gives the bot the PR's checks, each failure's log excerpt and whether that check also fails on the base branch, and its thread, in one answer; `merge-when-green` (after your go) has the watcher wait for the required checks, merge exactly the commit you approved, settle the thread, sync and wake the bot once with the result, or with why it didn't merge. See [`merge-when-green`](reference.md#merge-when-green).
- `next` settles a finished thread and launches the next one on the same worktree and branch in one call.

**Wake-ups through the watcher and webhooks**
- A T3 lead can send its bot a [progress update with screenshot paths](reference.md#update---file-absolute-path---bot-id---thread-id---dry-run) as soon as it writes the report, including while helpers are still running.
- The watcher posts to the bot's Grok Bot webhook routine when a thread completes, fails, is interrupted, asks a question, waits on an approval, hits a usage limit, or sits idle and unsettled for a day without its last turn ever reaching the bot. Each finished turn wakes the bot once, also across a watcher restart or a reboot, and a turn the bot was told of gets no idle reminder.
- The watcher (and its tray icon) start when you log in, on Windows and macOS, once `watch --login on` has been run (the bot's setup does it; `watch --login off` removes it).
- Each wake carries the turn's result (its whole final message, never the agent's thinking; PR links, branch, diff size), the questions or approval waiting, and the usage left on each account. When the thread has a PR, the wake also has its status (open or merged, head commit, mergeable, checks passed, failed and pending), questions and approvals included. `readNeeded` says whether the bot still has to `read` the thread (and why), and `readNote` says it in a plain sentence (`Complete: … No read is needed.`, or, for a message too big to send whole, which is left out rather than cut, the threads to read and the one `read` command), `threadStatus`, `running`, `queued` and `pendingWork` whether the thread still works, will carry on by itself or waits on work it handed off, an earlier turn listed in the wake carries its own last message, a proposed plan comes whole in the result, and `next` hints at what to do (`pr-ready: review and merge`, `pr-checks-failed: …`, `question: answer`, …). For automatic wakes, see [why each wake goes out](reference.md#why-each-wake).
- A completed wake waits while work the turn started is still out (a delegated task, a background command such as a test run or a pipeline, a watch reporting the tests' progress into the turn, a pull-request watch for up to 10 minutes) or its background jobs (tests, builds) are still running, with a `stalled` or `job-running` wake if they take too long; neither goes out while that work's processes are still busy. A final report can go out while T3 still lists a command the agent isn't waiting on. The watcher also checks worktree processes. A dev server the turn left running (`npm run dev`, `wrangler dev`, `vite`) doesn't hold it once it sits idle: the wake goes out listing it as still running. A thread waiting on purpose until a known time (a timed sleep, a low-usage pause, a usage-limit or account reset) gets no `stalled` before that time; one still quiet well after it does. A wake that comes late, behind one the bot already has about a later point, is dropped; a turn's end after a `stalled` wake still goes out, since the stall wasn't the end.
- When you type into a bot's thread yourself, its notifications pause until you hand the thread back, silently: the bot sees it next time it looks at the thread (with what you typed). When you tell the bot in chat that you have a thread, it runs `takeover`, which holds every wake of that thread at once, those already on their way too. From then until you hand it back, the bot can't post into the thread (no messages, answers, approvals or stops), even from a run that started before you took it over. Typing into a thread the bot already settled wakes it for nothing: the thread stays settled until the bot itself sends into it or reactivates it.
- A bot is woken only when it has something to act on: a turn's end goes out once it has settled (45 s by default), and ends the agent moved past by itself, a compaction the bot asked for, and a usage-limit stop or low-usage pause that resumes by itself are listed in the next wake (`foldedEnds`) instead of waking the bot for each. A thread whose PR merge settles it in its last turn still wakes the bot once for that turn (a `final` wake, carrying any ends listed for it), however its end was being held, unless nothing in it waits on the bot (then it is dropped). A finished turn isn't sent while the thread is about to carry on (a follow-up queued, background work just ended); a turn that stopped mid-step is told `Continue where you left off.` once instead of waking the bot; and a thread the bot stopped no longer wakes it with finished turns. Each of these is a [wake filter](reference.md#wake-filters) the bot can turn off. `notify wake --bot <id> --policy all` keeps every wake (see [Wake policy](reference.md#wake-policy-per-bot)).
- Threads whose next step needs all of them done (parallel parts of one change, a fix and its review, PRs that land together) can be linked into a wake group (`launch --group <name>`, or `group`). The bot is then woken once, when the last of them finishes and their queued merges are in, with every result and merge in that one wake, instead of once per thread; a thread the bot already `read` since it finished is listed without its result, and is never sent again. Questions, approvals and failures still wake it at once, and a thread held for an hour goes out anyway. See [Wake groups](reference.md#wake-groups).
- Wakes of a bot's threads that come within 30 seconds of each other go out as one wake, whatever they are about (a finished run, a failure, a question, an approval, a limit, a stall), each whole (`pooled`; a finished turn the bot already `read` is listed without its result) and listed first (`threads`, so none is missed), so two threads finishing together cost the bot one turn, not two. The window is per bot (`notify wake --bot <id> --pool <seconds>`, 0 for off), with a default for all bots in `settings.json` (`wakePoolSeconds`); see [Wake pool](reference.md#wake-pool). Approvals one thread asks for close together go out as one wake listing them all, answered with one `approve --all`. A thread that wakes its bot more than 3 times in 5 minutes has the rest held and sent as one wake when the window ends ([Wake cap](reference.md#wake-cap)), and a wake about something the bot already stopped, settled or archived is dropped ([Stale wakes](reference.md#stale-wakes)).
- `threads --bot` shows what each busy thread is doing (the step running now, the delegated tasks still out, the first line of its latest message), so the bot can say how far along work is without opening each thread. `send` and `launch` take a `--key`, so a bot that retries a command whose reply it lost never sends the message twice or starts a second thread. `batch` runs several commands in one call (settle then launch, send then compact, several launches with their prompts written inline as `--prompt <<P1` … `P1` blocks), each checked as if run alone, with one combined result (`batch --dry-run`, `launch --dry-run` and `next --dry-run` check flags, project, model, effort, worktree and branch without creating anything); see [`batch`](reference.md#batch---file-path---keep-going---dry-run).
- Unread questions and approvals are re-sent, and a restarted watcher catches up on what it missed.
- A helper a T3 thread delegated work to (T3's `delegate_task`) that waits on an approval or a question wakes the bot as the thread itself would, once per request, naming the helper; the thread's `read` lists it and its `approve` or `answer` answers it. A helper started in a narrower runtime mode than its thread, the reason it stops to ask at all, comes with a warning ([details](reference.md#delegated-helpers)).
- `send` refuses a thread waiting on a question or an approval (`awaiting-input`), since a follow-up would only be steered into the turn and leave the request stuck, and names the `answer` or `approve` command that resolves it ([details](reference.md#awaiting-input)).

**Usage limits**
- `pick --difficulty <1-5>` (and `pick --role review`, or `--role creative` for creative tasks, `gpt-6.3-astra` on Codex first) picks the account, model and effort with the most weekly pace slack whose 5-hour session window (when present) clears the floor (tie-breaking near-ties by fewest active threads on that account across all bots; tier table in `config/pick.json`). Every signed-in account of a provider on this computer is a candidate (two Claude sign-ins: both, each paced on its own), models on the `blocked` list are never picked, nor is an instance T3 has turned off, everywhere or for the target project (`pick --project`, else the calling thread's; it falls through to the next candidate, see [the reference](reference.md#pick-disabled)), and `pick --explain` shows each account and how it fared. `launch`, `next` and `batch` launch steps accept `--model auto --difficulty <1-5>` with `--instance` left off to launch straight on the winner; threads can also run `pick --role review` from their own shell without `--bot` to pick a reviewer and review method.
- No expensive restarts: `send` refuses a thread whose prompt cache has gone cold (no model activity for longer than the provider's cache lifetime, an hour by default) and whose context is over 200k tokens, since its next turn would re-read all of it uncached. The bot gets a handoff built from the branch, the PR, the first prompt and the last reply, and starts a fresh thread with `next` instead. Only both together refuse; both limits are set in `notify.json` ([details](reference.md#context-cold-large)).
- Pre-launch floor check: if every candidate (or an explicit model's relevant window) is under its floor, `launch` holds the launch instead of starting a turn that would pause right away, reports which windows are under which floors and the expected start time, and the watcher starts it automatically on reset (sending a non-pooling `held-launch` wake). `--force` starts it anyway, with no low-usage pause unless it also gives `--pause-at` / `--pause-at-weekly` (or `--keep-pause`).
- A thread that stops on a usage limit is resumed by T3 when the limit resets (auto-resume, on by default, can be turned off per thread).
- Graceful pause (on by default at **10%** left on the 5-hour window and **2%** on the weekly one, for every bot, each configurable dispatcher-wide or per bot/thread: `--pause-at` and `--pause-at-weekly`; `off` disables either, and `--no-pause` both, for one thread): when the usage left on one of the thread's model windows drops below its threshold, a running thread—or an idle thread whose main turn completed while active background subagents or tasks are still running—is asked once to wrap up at a safe point, then compacted and resumed after the reset. Nothing is force-stopped, and a thread that finishes on its own first is reported as finished, as usual.

**Rules and guards in the threads themselves**
- [Harness rules and guards](harness.md): hooks in Claude Code and Codex give a thread a rule when it applies (it edits that folder, opens a pull request) instead of every brief carrying the whole list, and stop the actions that do damage: throwing away uncommitted work, a force push, printing a credential, killing every Node process. Each stop says why and how to go on when it was meant. Every repository owns its rules in `.grokbot-dispatcher/rules.json`.
- Subagents and delegated tasks that need a checkout of their own get a free, warm worktree from the same pool launches use, and a new one only when none is free ([workers' checkouts](harness.md#workers-checkouts)).

**Attachments**
- Pass screenshots, logs or other files to `launch` and `send` as real T3 attachments, from a path on your computer or an `https://` link (downloaded first, size and type checked, and removed afterwards; never an address on your own machine or network). Files are checked first, so a bad file fails the command before any message goes out.

**Watching sessions**
- Nothing a bot runs is hidden: `sessions` and the local setup page's **Active Sessions** and **Settled Sessions** tabs list every thread or session your bots run, on any backend, with the command to open it live (see [Watching sessions](backends.md#watching-sessions)). Each row can be settled or reactivated, taken over or handed back, exactly as the CLI's `settle`, `unsettle`, `takeover` and `handback` do, and many stale threads settled at once (select, then confirm: every thread is tried, a thread its app has already deleted or archived counts as settled, and the message says how many were settled, how many were already deleted or already archived and which failed). Settling a Codex thread also archives it in the ChatGPT app, and Reactivate brings it back; Settling a Claude Code session has the watcher turn its Remote Control off once it is idle, so it stops showing as live at claude.ai and in the Claude app. Its **Config** tab holds the webhooks and settings, the merge method, and each backend's status.
- `doctor` says whether T3 Code, Claude Code and Codex are each ready, not installed, signed out or unreachable, with how to fix it. It reads each CLI's own login status, never a token, and starts no model.
- Every thread a bot started is kept in one thread store, Active or Settled, that `store --search` searches ([Watching sessions](backends.md#watching-sessions)). The first command after an update moves the threads older versions kept into it, with a backup (see [the thread store](reference.md#the-thread-store-store---check)).
- A T3 thread can be put on hold with `snooze`, using T3's own snooze with no wake time: it sits in T3's Snoozed list, the bot gets no wakes for it and nothing auto-resumes it, until `unsnooze` or a message sent into it brings it back (see [snooze](reference.md#snooze--unsnooze---bot-id---thread-id---any-thread)).
- A thread the bot keeps working in after its PR merges can be kept open (`keep-open`, or `--keep-open` on `launch` and `send`): when T3 settles it on the merge, the bot still gets the final wake, and the watcher then unsettles it, so it keeps auto-compacting instead of growing without bound. The bot's own `settle` ends it (see [keep-open](reference.md#keep-open---bot-id---thread-id---off)).
- See [Backends](backends.md) for how to watch, read and take over a session on each one.

**Safety**
- Session tokens, webhook keys and signing secrets are never printed. They are pasted at a hidden prompt, piped in or read from a file (`notify set --secret-file`), never accepted as command-line arguments. A Grok Bot routine with a sender secret gets [signed wakes](reference.md#notify-set-sign), which never carry the secret.
- All bots share one T3 API key (`~/.grokbot-dispatcher/t3-shared.token`). T3 keys last 30 days: the watcher renews it 5 days ahead, a command T3 refuses it for gets a new one and retries, and the old key is revoked only once the new one works. If renewal fails, one bot gets one `auth-failing` wake; `grokbot-dispatcher auth --renew` fixes it. Thread commands other than `read` act only on that bot's own threads unless `--any-thread` is passed.
- A T3 thread launched without `--runtime` from inside another T3 thread (a worker a lead thread delegates) runs in that thread's runtime mode, as T3's own delegated tasks do. Any other T3 thread launched without `--runtime` runs in the default runtime mode set in T3's own settings (per project too), and in full access when T3 says nothing, so setting T3 to full access means the agent never stops to ask for approval; every provider that offers full access gets it (Antigravity included). Full access also works on Claude Code (the `bypassPermissions` mode) and Codex (no sandbox) when asked for with `--runtime full-access --allow-full-access`. A bot passes `--runtime auto` or `--runtime approval-required` for a thread that should ask first.

## Quick example

The bot launches a review thread in a fresh worktree of its own:

```powershell
grokbot-dispatcher launch --bot <bot-id> --bot-name CoreBot --project myapp --instance claudeAgent --model claude-sonnet-5-6 `
  --title "Review PR 42" --prompt "I want a review of PR #42. Don't edit anything." `
  --worktree --repo-path C:\Users\me\dev\myapp --skip-lfs --review off
```

A few minutes later the watcher wakes the bot's routine:

```json
{
  "readNote": "Complete: result.lastMessage.text is the thread's whole final message (…), and this wake holds everything needed to act. No read is needed.",
  "bot": "<bot-id>", "threadId": "…", "title": "CoreBot · Review PR 42",
  "status": "completed", "reason": "completed",
  "result": { "lastMessage": { "text": "Two issues found: …", "truncated": false }, "prUrls": ["https://github.com/owner/repo/pull/42"] },
  "usage": { "…": "usage left per account" },
  "readNeeded": false, "next": "pr-ready: review and merge"
}
```

The bot reports back to you, then closes the thread:

```powershell
grokbot-dispatcher settle --bot <bot-id> --thread f00dcafe
```

## More

- [Backends](backends.md): T3 Code, Claude Code and Codex, and how to watch or take over a session on each.
- [Install](install.md) and [Bot setup](bot-setup.md).
- [Reference](reference.md): every command, flag and wake field.
