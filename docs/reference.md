# grokbot-dispatcher reference

The full command reference, wake format and notes on how each part was checked against T3 Code. For an overview and install steps, see the [README](../README.md); for bot setup, [BOT_SETUP.md](../BOT_SETUP.md).

## Contents

- [Install details](#install-details)
- [Rules for bots](#rules-for-bots)
- [Commands](#commands)
- [`watch`: wake bots when their threads settle](#watch---status----stop---dry-run--wake-bots-when-their-threads-settle)
- [`notify set`](#notify-set---bot-name---header-name)
- [`setup ui`: local setup page](#setup-ui---bot-name---open---timeout-min-local-setup-page)
- [Notifier connectors](#notifier-connectors)
- [Worker backends](#worker-backends)
- [`hook`](#hook---backend-name---event-kind---session-id---kind-kind) and [CLI sessions](#cli-sessions)
- [Claude Code backend](#claude-code-backend)
- [The `codex` backend](#the-codex-backend)
- [`usage`](#usage)
- [Source layout](#source-layout)
- [Tests](#tests)
- [Verified vs inferred](#verified-vs-inferred-no-live-t3-in-ci)

## Install details

Requires **Node 22+**. On the default [`t3` backend](#worker-backends), T3 Code must be running locally; the CLI reads `~/.t3/userdata/server-runtime.json` for the port. On [`claude`](#claude-code-backend) or [`codex`](#the-codex-backend), no T3 install is needed at all: only that backend's own CLI, signed in. It is a small Node ESM CLI with no dependencies, built against T3 Code server **v0.1.0**, orchestration protocol **2**. Designed for **PowerShell 5.1**: one approved wrapper command per action. Output is short JSON on stdout; tokens are never printed.

**Data folder.** The tool keeps its own state (the shared T3 API key, thread logs, sent logs, read positions, worktree claims and options, `notify.json`, takeover and the watcher's files, the CLI sessions the bots started (`cli-sessions.json`) and the event files their hooks drop (`hook-events/<backend>/`), plus the non-secret `settings.json`) in `~/.grokbot-dispatcher`, or in the folder named by `GROKBOT_DISPATCHER_HOME` (a relative path is taken from your home folder). It only reads T3's own files in `~/.t3` (`userdata`, `caches`), and, for the [Claude Code backend](#claude-code-backend), the transcripts of the sessions the bots started (`~/.claude/projects/…/<session id>.jsonl`, or under `CLAUDE_CONFIG_DIR`); it never writes Claude Code's files.

### Wrappers

From the clone directory:

```powershell
.\grokbot-dispatcher.ps1 auth
# or
.\grokbot-dispatcher.cmd projects
```

You can add the folder to `PATH` or define a single approved alias in your bot policy, e.g. `grokbot-dispatcher` → `powershell -File C:\Users\me\grokbot-dispatcher\grokbot-dispatcher.ps1`.

On macOS or Linux, run `./bin/grokbot-dispatcher.mjs` from the clone, or run `npm link` there once to put `grokbot-dispatcher` on your `PATH`.

### Update

From the clone directory:

```powershell
git pull
```

## Rules for bots

**Never kill Node processes by image name** (for example `taskkill /IM node.exe`, `Stop-Process -Name node` or `pkill node`). The thread watcher is a Node process shared by every bot, and killing it means every bot misses its wakes. Stop the watcher only with `watch --stop` (the next thread command starts it again), and stop any other process only by its pid.

## Commands

All commands print one JSON object. On failure, `ok` is false and `error` describes the problem. Session tokens, `Bearer` values and keys are redacted; ids, instance names and error tags stay readable. A command T3 rejects reads `T3 rejected <command>: <ErrorTag>: <message>`. If T3 refuses the shared T3 API key (HTTP 401/403; it expired or was revoked), the command first gets a new key itself (see [Key renewal](#key-renewal)) and tries once more. If that fails, `code` is `auth-renew-failed` and `error` says what T3 said and why no new key came; if T3 refuses the new key too, `code` is `auth-required`. Either way the fix is `grokbot-dispatcher auth --renew`. Some failures also carry a `hint` with what to do instead, and `worktreePath` when they are about one worktree (the codes of `worktree` and `launch`: `bad-base`, `worktree-branch-checked-out`, `worktree-branch-busy`, `worktree-branch-mismatch`, `worktree-dirty`, `worktree-not-fast-forward`). A command that would send into a [CLI session](#cli-sessions) the user has fails with `code: "session-taken-over"`; `hook` fails with `bad-hook-event` or `hook-inbox-full`. On the [Claude Code backend](#claude-code-backend), a follow-up into a session that is running a turn or waiting on the user fails with `session-busy`, a launch into a folder Claude Code was never allowed to work in with `workspace-not-trusted` (its `hint` says what to run once), and a missing `claude` binary with `not-installed`. The [`codex` backend](#the-codex-backend) adds `codex-unsupported-platform` (Windows), `codex-not-installed`, `codex-unreachable` (the daemon can't be reached or started), `codex-rejected` (the daemon refused a request) and `codex-timeout`.

Several grokbot-dispatcher commands for the same bot can run at once (a bot often runs them in parallel). The per-bot files in `~/.grokbot-dispatcher/` (`<bot>.threads.json`, `<bot>.sent.json`, `<bot>.read.json`, `<bot>.worktree-claims.json`, `<bot>.worktrees.json`) and the files shared by all bots (`notify.json`, `takeover.json`, `auto-resume.json`, `cli-sessions.json`) are each updated under a lock file (`<file>.lock`) and written to a temp file that is renamed over the old one, so no record is lost and nothing reads a half-written file. A file that is not valid JSON is left alone and the command fails with its path, rather than being overwritten empty.

### `auth [--bot <name>] [--renew]`

Make sure the one T3 API key all bots share exists: `~/.grokbot-dispatcher/t3-shared.token`, user-only ACL (`icacls` on Windows, `chmod 600` elsewhere). Reuses it if it holds a key that passes `GET /api/orchestration/shell`; else mints one (via `t3@latest auth session issue --base-dir ~/.t3 --json --label grokbot-dispatcher`, run without a shell through npm's `npx-cli.js` so that paths with spaces work). The minted key is verified before it is stored. The key is never printed. The output has `tokenPath`, `created`, `skipped` and `expiresAt` (when the key in use expires, ISO; `null` when neither T3 nor the key says), and `warnings` when it finished a renewal that was cut short (see *Crash-safe* below). Bots are told apart by `--bot`, not by the key; `--bot` here is optional. Set `GROKBOT_DISPATCHER_T3_CLI` to a JS file path to run that instead of npx (useful for installs without npx or for tests).

`auth --renew` replaces the key now, even one that still works, and prints `{ renewed, expiresAt, renewAt, lastRenewAt, warnings? }` (`renewAt`: when the watcher would renew it next; `warnings`: a revoke that failed, a renewal cut short and finished, a record that couldn't be saved). A key it replaces that still works is revoked 15 minutes later. It is the fix for an `auth-renew-failed` error or wake, once whatever it names (npx missing, no network, T3 not running) is fixed.

#### Key renewal

T3 keys last 30 days, and an expired or revoked key is refused: every command fails and the watcher can send no wake. So grokbot-dispatcher renews the key itself:

- **Ahead of expiry, in the watcher.** At start and then every hour the watcher asks when the key expires (T3's `GET /api/auth/session`, else the expiry inside the key, else the record of the mint), and with less than **5 days** left mints a new key, verifies it, stores it (the file is replaced whole) and then revokes the old one: 15 minutes later, so every command and watcher still holding it has reloaded the new one first. Only the session of the key being replaced is revoked (by the session id inside it, through `POST /api/auth/clients/revoke` or `t3 auth session revoke`), never other keys with the same label; a revoke that fails is retried on later checks and then left to expire.
- **When T3 refuses the key.** Any command (and the watcher) that T3 refuses the key for gets a new one the same way and tries its request once more. A 401/403 comes back before T3 does anything, so the retry is safe when it was the call's first request with the key, or the call only reads. A call that T3 accepted the key for earlier and then refused (the key expired half way, maybe after a change went through, e.g. `compact --wait`) is not repeated: the key is still renewed, and the error (`auth-required`) says to check what the command did and run it again if needed.
- **Bounded.** Each request to T3 during a renewal gives up after 20 s and the T3 CLI after 5 minutes, so a stalled T3 can't hold the key lock or the watcher's check.
- **One at a time.** Every renewal holds `t3-shared.token.lock` (a lock its holder refreshes every 30 s, so a slow `npx` download is not taken for a crashed holder) and reads the key file again inside it: when several processes find the same key refused, one mints and the others use its key. A minted key T3 refuses is not stored.
- **No mint storms.** After a try, the next one waits at least 10 minutes, twice as long after each failure in a row (up to 6 hours); `auth --renew` doesn't wait. A command that finds the key refused during that wait fails at once with `auth-renew-failed` (naming the last failure) instead of starting `npx`.
- **Crash-safe.** The new key is stored before anything is revoked, and the old key is left in place until the new one is verified, so there is always a working key in the file (or the old one, until it expires). Before the mint the renewal record notes the rotation (the session being replaced), and right after it the new session, each flushed to disk before the next step, so a renewal cut short at any step (a crash, a kill, a write that failed) is finished by the next step that takes the key lock (a renewal, `auth`, the watcher's check at start): the key in the file stays in use, a new session that never got stored is revoked at once, and when the new key did get stored the replaced one is revoked after the 15 minutes. The one gap is a renewal killed while the T3 CLI is issuing the key: T3 issues the session before it prints it, so that session is not known here and expires by itself (the next check says so: log `auth-renew-warning`). A record that can't be saved after the new key is stored doesn't fail the renewal (a warning); the next check finishes it.

What renewal last did is kept in `~/.grokbot-dispatcher/t3-shared.renew.json`: times, session ids, the last error, the revokes still due, a rotation under way (or cut short) and a short hash of the stored key, never a key. The watcher shows the key's state in `watch --status` (`auth`) and wakes every bot with an [`auth-failing`](#auth-failing-wake) wake when renewal fails or T3 refuses the key.

An install from before the key was shared has a `<bot>.token` per bot: with no shared key yet, any command copies the first of those that T3 accepts to `t3-shared.token` and uses that. The old files are left as they are (they can be deleted, and their T3 sessions revoked, by hand).

```powershell
.\grokbot-dispatcher.ps1 auth
```

### `projects`

List T3 projects from `GET /api/orchestration/shell`.

```powershell
.\grokbot-dispatcher.ps1 projects
```

Uses the shared T3 API key (`~/.grokbot-dispatcher/t3-shared.token`).

### `project add --bot <name> --path <absolute folder> [--title <text>]`

Register a folder as a T3 project. Sends the same `project.create` mutation as T3's own `t3 project add` (`projects.mutate` over the `/ws` RPC). Title defaults to the folder name. Refuses a relative path, a missing path, or a file. If an active project already has that workspace root (case-insensitive, `\` and `/` treated alike), returns it with `existing: true` instead of creating a duplicate.

```powershell
.\grokbot-dispatcher.ps1 project add --bot GuideBot --path D:\Projects\ExampleApp
# {"ok":true,"existing":false,"project":{"id":"…","title":"ExampleApp","workspaceRoot":"D:\\Projects\\ExampleApp"}}
```

### `threads [--bot <name>]`

Without `--bot`: all threads from the shell snapshot.

With `--bot`: merges your local thread log (`~/.grokbot-dispatcher/<bot>.threads.json`) with live status from the shell, plus `settled` and `archived` for each thread. Each record shows its `backend` (a record written before records named it shows `t3`); a thread on another backend gets its live status from that backend, and one that can't be read leaves its threads `unknown` with a line in `warnings`.

```powershell
.\grokbot-dispatcher.ps1 threads
.\grokbot-dispatcher.ps1 threads --bot GuideBot
```

### `thread <id>`

`GET /api/orchestration/threads/<id>`: the full snapshot, often 170 KB to 800 KB. Use `read` unless you really need it.

```powershell
.\grokbot-dispatcher.ps1 thread th_abc123 --bot GuideBot
```

### `sessions [--bot <name>] [--backend <name>] [--json]`

One list of every bot-run thread or session across every backend this install has ([`lib/sessions/overview.js`](../lib/sessions/overview.js)): without `--bot`, every bot `notify.json` has a webhook for (as the setup page's status view lists them); with it, just that bot's logged threads, whatever backend each runs on. `--backend` keeps only that backend's. Each row: `bot`, `backend`, `threadId`, `title`, `status` (`running`, `waiting` — an approval or question is pending —, `idle`, `taken-over` — the user has it, [takeover](#when-the-user-steps-in-takeover--handback---bot-name---thread-id---any-thread) or step-in —, or `unknown` when the backend couldn't be read), `lastActivityAt`, `worktreePath`, `branch`, and `open`: the exact command that opens it live with the tool that runs it (claude: `claude attach <id>`; codex: `cd <worktree> && codex resume --remote unix:// <id>`; T3 has no CLI "open" of its own, so `open` is `null` — find the thread by its title in T3 Code). A backend that can't be read leaves its threads' status `unknown` (and, separately, `open` unavailable if only the open-command read failed, or status unavailable if only the live-status read failed: the two never block each other), named in `warnings`. `title` is shown as every command shows a thread's title: never redacted (see [`docs/standards.md`](standards.md)). `open`, `worktreePath` and `branch` pass through `redactSecrets` before they're shown (they're the dispatcher's or the user's own choice of command, path and branch, not free text from a turn, but this is a page with a copy button, so anything that happens to look like a stray secret in one of them is still masked). `--json` is accepted (every command already prints one JSON object; it has no other effect). The same list, with copy buttons for `open`, is the setup page's Sessions section (see [`setup ui`](#setup-ui---bot-name---open---timeout-min-local-setup-page)).

```powershell
.\grokbot-dispatcher.ps1 sessions
.\grokbot-dispatcher.ps1 sessions --bot GuideBot --backend claude
```

### `read <id> --bot <name> [--last <n> | --all] [--steps]`

A small view of a thread. By default it returns only the **user and assistant messages since this bot last read the thread**, plus:

- `state` (the run: `running`, `completed`, `failed`, …, or `idle`), `settled`, `archived`, `model`, `instance`, `worktreePath`;
- `waiting`: anything the thread is waiting on. A question lists its `requestId`, each question's `id`, `header`, `question` and option labels. An approval lists its `requestId`, `kind` (`command`, `file-change`, …), a short `detail`, the `decisions` it accepts, and a risk hint: `risk` (`low`, `normal` or `high`) and `riskReasons` (see [Risk hint on approvals](#risk-hint-on-approvals));
- `awaiting` (only when it applies): `plan-ready` when the thread proposed a plan that waits for review (T3's active proposed plan), or `asked-you` when the run is over, nothing is waiting, and the last assistant reply ends with a question (then `question` is that last line, at most 200 characters). A user message after the reply clears it;
- `limit` (only when the latest run stopped on the account's usage limit): `resetAt` (when the limit resets, from T3's error; `null` if unknown) and `autoResume` (T3 resumes the thread then; on by default, see [`auto-resume`](#auto-resume---bot-name---thread-id---off---any-thread));
- `pause` (only while a [low-usage pause](#low-usage-pause---pause-at) is under way): `phase` (`asked`, `compacting`, `paused`), `pauseAt`, `percentLeft` (when it was asked), `askedAt`, `resetAt`, and once `paused` also `resumeAt` and `compacted`.

Options:

- `--last <n>`: the last n messages, whatever was read before.
- `--all`: every message.
- `--steps`: also include tool steps (commands, tool calls, file edits, searches, subagents) as **one-line titles only**, never their output.

**Who wrote each user message:** every user message has `from`: the bot's name when a bot sent it through grokbot-dispatcher (the watcher's low-usage pause messages count as the bot's), `user` when someone typed it in the T3 app (or anything else that isn't grokbot-dispatcher), `t3` for T3's own "Continue where you left off." after a usage limit resets, or T3's own label (e.g. `system`) for messages T3 created. T3 itself can't tell these apart (both are `createdBy: "user"`), so grokbot-dispatcher records the id of every message it sends: the launch prompt (grokbot-dispatcher picks its id, the optional `initialMessage.messageId` T3's own UI also uses), `send` and `compact`. Records are kept in `~/.grokbot-dispatcher/<bot>.sent.json`; every bot's file is checked, so a message from another bot shows that bot's name. Messages sent before this existed show as `user`.

**Answered while the bot was away:** `answered` lists questions and approvals that stopped waiting since this bot's last read (at most 5, newest first): `type`, `requestId`, `status` (`answered`, `cancelled`, `expired`), `resolvedAt`, `by` (the bot that answered through grokbot-dispatcher, otherwise `user`), and the `decision` or `answers`. When nothing is waiting any more, `note` says so in one line, e.g. `Nothing is waiting: the question was already answered by user at 2026-10-21T09:13:35Z.` A bot woken by a `question-pending` or `approval-pending` notify should `read` first and only answer if `waiting` still lists the request.

Reasoning, tool output and internal items are never included. Long user messages (often the bot's own prompt) are cut to 600 characters and marked `truncated`; assistant text is kept whole. A message still being written is shown with `streaming: true` and shown again, finished, on the next read.

The read position is stored per bot and per thread on this machine in `~/.grokbot-dispatcher/<bot>.read.json`. Every `read` (including `--last` and `--all`) moves it to the end and notes the time, which stops the watcher re-sending a wake for that thread. Reading changes nothing in T3, so `read` works on **any** thread, including ones you started yourself; it needs no `--any-thread`.

```powershell
.\grokbot-dispatcher.ps1 read th_abc --bot GuideBot            # what's new
.\grokbot-dispatcher.ps1 read th_abc --bot GuideBot --last 1   # just the latest reply
.\grokbot-dispatcher.ps1 read th_abc --bot GuideBot --steps    # with tool step titles
```

On a real thread, the full snapshot was 317 KB and a first `read` 18.8 KB; `--last 1` was 2.7 KB, and a read with nothing new is about 350 bytes.

### `worktree --bot <name> --repo-path <path> [--branch <name>] [--base <ref>] [--skip-lfs] [--explain]`

Find or create this bot’s worktree `<repo>-wt-<bot>-<n>` next to the repo. `git fetch origin --prune` runs once, first.

**The policy:** nothing is ever reset, rebased, discarded or force-cleaned (no `reset`, `clean`, `branch -D` or `worktree remove`). A branch only moves by fast-forward (`git merge --ff-only`), and only in a clean tree. Anything else is refused with a `code` and a `hint`, and the output always says what was done.

**Where the branch should be (the base).** In this order: `--base <ref>` (any branch, tag or commit, e.g. `origin/release`; one that names no commit fails with `bad-base`); else `origin/<branch>` when it exists; else `origin/<default>` (from `origin/HEAD`). Without `--branch`, a new `feature/bot-<time>` branch starts at the base.

**A requested `--branch`:**

| The branch is | What happens |
|---|---|
| checked out in a worktree that is not this bot's (the user's checkout, another bot's) | refused: `worktree-branch-checked-out` |
| checked out in this bot's worktree, which a thread holds (or T3's threads can't be read, so one might) | refused: `worktree-branch-busy` |
| checked out in this bot's skip-LFS worktree, and this request is not `--skip-lfs` | refused: `worktree-branch-checked-out` (ask again with `--skip-lfs`) |
| checked out in this bot's worktree, otherwise | that worktree is resumed (`"action": "resume"`), whatever its 30-minute claim says: as it is when the branch is at the base or already contains it (uncommitted changes too: a fresh checkout can show binaries committed outside LFS as modified); fast-forwarded when it is behind and the tree is clean; refused with `worktree-dirty` when it is behind and the tree has changes |
| a local branch, not checked out | checked out as it is (`git switch <branch>` in a reused worktree, or `git worktree add <path> <branch>`), then fast-forwarded when it is behind |
| only on `origin` | made to track it: `git worktree add --track -b <branch> <path> origin/<branch>` (or `git switch --track -c`), then fast-forwarded to `--base` when that is ahead |
| nowhere | made at the base with no upstream: `git worktree add --no-track -b <branch> <path> <base>` (or `git switch --no-track -c`) |

A branch that has commits the base lacks while the base also moved on (diverged) is kept as it is and the output has `baseIgnored: true` and `baseIgnoredReason`; with an explicit `--base` it is refused instead (`worktree-not-fast-forward`). A fast-forward (also `launch --local --branch`'s) checks again, right before it runs, that the worktree is still on the branch and clean; if not, nothing moves (`worktree-branch-mismatch` or `worktree-dirty`). The worktree of a branch a thread holds is never looked into (no `git status` there). `-b` is never planned for a branch that exists, and if a `git worktree add -b <branch>` fails, `git branch -d <branch>` runs only when that `add` created the branch (it was not there before, and is now at the commit the `add` made it from).

**Reusing a free worktree** (for a branch not checked out anywhere): only if the tree is **clean**, its branch is **merged** into `origin/<default>`, and **no thread holds it**. Then the branch is switched as above and the old one deleted with `git branch -d <old>` (after a squash merge that refuses, so the old local branch is left in place). Otherwise a new worktree is created.

- **Merged** means one of: the branch is an ancestor of `origin/<default>` (normal merge or fast-forward); or it was **squash-merged**, meaning its pull request is merged with the PR head equal to the local HEAD (checked with `gh pr list --head <branch> --state merged`), or its upstream branch was deleted (`[gone]`) and the branch's whole change is already in `origin/<default>` (same `git patch-id`). A commit added after the merge makes it unmerged again.
- **Held by a thread:** any T3 thread pointing at the worktree (not only this bot's) holds it unless that thread is **settled, archived or deleted**. A thread that is not settled keeps its worktree even when idle, so a follow-up still sees the same code. A running thread, or one waiting on a question or approval, always holds it. A thread this bot runs on another backend (a [Claude Code session](#claude-code-backend)) holds its worktree too, as T3 can't tell whether it is settled. If T3 can't be asked, every worktree this bot logged a thread on counts as held. A worktree prepared in the last 30 minutes is also kept from other requests (claim), but not from the same branch asked for again.
- The state of a busy worktree (status, log, merged branches) is not read: an agent may be working there.

**Output:** `action` (`create`, `reuse` or `resume`), `reused`, `path`, `branch`, `defaultBranch`, `base` and `baseSha` (the target above), `headSha` (HEAD afterwards), `fastForwarded`, and `baseIgnored` / `baseIgnoredReason` when it applies; `note` on a resume (also when a `--skip-lfs` request resumed a worktree that has its LFS content); the `worktrees` list as for `--explain`.

**Refusals** carry `code`, `hint` (what to do instead) and, when they are about one worktree, `worktreePath`: `bad-base`, `worktree-branch-checked-out`, `worktree-branch-busy`, `worktree-dirty`, `worktree-not-fast-forward`.

`--explain`: list this bot's worktrees with `reusable` and the reason, without changing anything (except `git fetch`). When the fetch fails (offline), it answers from the refs of the last fetch with a `warning`; preparing a worktree fails instead.

**`--skip-lfs`:** the worktree is checked out with `GIT_LFS_SKIP_SMUDGE=1`, so Git LFS files stay as small pointer files and nothing is downloaded (for reading a big Unity repo). The worktree is remembered as skip-LFS in `~/.grokbot-dispatcher/<bot>.worktrees.json` and stays that way on reuse: a normal request never reuses a skip-LFS worktree (it would be missing files), and a `--skip-lfs` request prefers skip-LFS worktrees, then takes a normal one (which is skip-LFS from then on). Git commands the agent runs itself later (`git pull`, `git checkout`) are not covered.

```powershell
.\grokbot-dispatcher.ps1 worktree --bot GuideBot --repo-path C:\dev\myapp --branch feature\pr-42
.\grokbot-dispatcher.ps1 worktree --bot GuideBot --repo-path C:\dev\myapp --branch fix/hotfix --base origin/release
.\grokbot-dispatcher.ps1 worktree --bot GuideBot --repo-path D:\Projects\MyGame --branch read/levels --skip-lfs
```

### `launch`

Creates a thread via WebSocket RPC `orchestration.launchThread` (same shape as T3’s protocol 2 launcher).

**Required:** `--bot`, `--model`, `--title`, `--prompt` or `--prompt-file`, and the options the backend needs (`turns.launchOptions`). With T3 those are `--project` (id, title, or workspace path) and `--instance`, so a T3 launch needs `--bot`, `--project`, `--instance`, `--model`, `--title` and a prompt; one that leaves any out fails with `launch requires --bot --project --instance --model --title`. The [Claude Code backend](#claude-code-backend) needs neither (see there for how its launch differs). The [`codex` backend](#the-codex-backend) needs neither too, but needs `--worktree`.

**Optional, backend's own:** `--remote-control` (Claude Code backend only: the session also shows live in the Claude apps through Claude Code's Remote Control; on this launch only, whatever the [Remote Control setting](#claude-code-backend) says). A backend that doesn't take it (T3) refuses it before anything is done: `--remote-control is not an option of the "t3" backend`.

**Open command:** a launch on a CLI backend (one whose threads are [CLI sessions](#cli-sessions)) adds the `session` block to its output (as `takeover` shows it), whose `open` is the exact command that opens the session live with the CLI's own tools (claude: `claude attach <id>`; codex: `cd <worktree> && codex resume --remote unix:// <id>`). The session registry keeps it too.

**Optional:** `--attach <path>` (repeatable) gives the first message real attachments; see [Attachments](#attachments---attach-path).

**Optional:** `--pause-at <percent>` (1–99) turns on the [low-usage pause](#low-usage-pause---pause-at) for this thread: once the usage left on its account drops below that percent, the thread is asked to wrap up, compacted, and resumed after the reset. `--pause-at off` turns it off for this thread even when the bot has a default (`notify pause-at`). Kept in the thread's record (`pauseAt`) and shown in the output; a `fork` keeps it.

**Workspace:**

- `--local` (default): `workspaceStrategy: { "type": "root" }` (with `--branch <name>`, also `"branch": "<name>"` so T3’s thread record matches the checkout). With `--branch`, the CLI checks out that branch in the project’s `workspaceRoot` before launch, with the same base and fast-forward rules as `worktree` (`--base <ref>` works here too): `git fetch origin`; then nothing when the checkout is already on it, `git switch <name>` for a local branch, `git switch --track -c <name> origin/<name>` for one only on `origin`, or `git switch --no-track -c <name> <base>`; then `git merge --ff-only <base>` when the branch is behind. A diverged branch is kept as it is (`baseIgnored`), or refused with `--base` (`worktree-not-fast-forward`); one checked out in another worktree is refused (`worktree-branch-checked-out`). Refuses if the tree is dirty or any thread on that project still has an active turn (no force, reset, or discard). `--base` needs `--branch` here.
- `--worktree`: `existing_worktree` — either pass `--repo-path` (runs worktree prep first, with `--branch` and `--base` as for `worktree`) or `--worktree-path` + `--branch` (not both: that is refused). A `--worktree-path` is used as it is, so it must already have `--branch` checked out (`git symbolic-ref HEAD`); otherwise the launch fails with `worktree-branch-mismatch` before T3 is asked anything, and `--base` is refused with it. If the launch fails after grokbot-dispatcher prepared the worktree, the worktree and branch are kept and the error JSON names them: `worktreePath`, `branch`, and `retry` with the exact flags to launch into it (`--worktree --worktree-path <path> --branch <branch>`; a value with spaces, commas, `$` or quotes is single-quoted so PowerShell keeps it literal). If the launch request reached T3 but its answer was lost (timeout or dropped WebSocket), grokbot-dispatcher asks T3 for a new thread on that worktree: if there is one, the launch succeeds with that thread (`recoveredFromLostReply: true` and a warning); if not, the error has `launchOutcomeUnknown: true` and says to look in T3 before retrying, since T3 may still have created it. Repeating the same `--repo-path` command also works: this bot's worktree that has the branch checked out is resumed (see `worktree`).
- `--skip-lfs` (with `--worktree --repo-path`): prepare the worktree without LFS content, as for `worktree --skip-lfs`.

**Branch in the output:** when grokbot-dispatcher prepared the worktree or switched the checkout's branch, the output has `checkout`: `branch`, `base`, `baseSha`, `headSha`, `fastForwarded`, and `baseIgnored` / `baseIgnoredReason` when it applies (as `worktree` reports them).

**Slow git steps:** git runs synchronously, so a long `git worktree add` (about 20 s on a big Unity repo) blocks grokbot-dispatcher, and T3 closes the idle keep-alive connection meanwhile. The shell and thread GETs and the websocket-ticket POST are therefore retried once when the connection was reset or closed before any response; HTTP error statuses are not retried.

**Title:** the bot's name is put in front, e.g. `--title "Fix noisy auth token"` becomes `CoreBot · Fix noisy auth token`, so the sidebar shows which bot started a thread. A title that already starts with the bot's name is not prefixed twice.

**Runtime:** always sends `runtimeMode` (default **`auto`**). `full-access` is refused unless `--allow-full-access`.

**Validation:** `instanceId` / `model` / `--effort` checked against `~/.t3/userdata/model-manifest.json` and `~/.t3/caches/<instanceId>.json`.

```powershell
.\grokbot-dispatcher.ps1 launch --bot GuideBot --project myapp --instance claudeAgent --model claude-sonnet-5-5 `
  --effort high --title "PR 42" --prompt "I want a review of PR #42." --local --branch feature/pr-42

.\grokbot-dispatcher.ps1 launch --bot GuideBot --project myapp --instance codex --model gpt-6.1-sol `
  --title "Implement feature" --prompt-file C:\temp\prompt.txt --worktree --repo-path C:\dev\myapp
```

Appends a record to `~/.grokbot-dispatcher/<bot>.threads.json` (id, the backend that runs it, project, model, branch, worktree path, date), and the launch prompt's message id to `~/.grokbot-dispatcher/<bot>.sent.json` (see `read`). If that local record can't be written after T3 created the thread, the error still carries `threadId` (and `created: true`), so don't launch again; the watcher won't track that thread.

**Optional:** `--wait` polls `GET /api/orchestration/threads/<id>` until the first turn finishes **or stops to ask a question or for an approval**, then includes a `turn` object (`state`, `lastRunStatus`, `lastAssistantMessage`, `pendingApproval`). `pendingApproval` has `type: "question"` or `"approval"`; answer it with `answer` or `approve`. `lastRunStatus` says how the last run ended (`state` is `idle` for a failed run too) and `lastRunId` which run that was. `--timeout <sec>` defaults to 600.

While a `--wait` runs, the watcher holds the thread's wakes for that bot, and it doesn't wake the bot for what the result already showed (that run's end, or the pending question or approval). It does wake it for anything that happens after. The wait is noted in `<bot>.sent.json`; the note expires on its own if the command is killed.

### `compact --bot <name> --thread <id> [--any-thread] [--wait] [--timeout <sec>]`

Same path as the T3 web app **Compact context** button: WebSocket `orchestration.dispatchCommand` with `message.dispatch`, text exactly `/compact`, no attachments, `dispatchMode: start_immediately`. On the server (`RunExecutionService.ts` ~line 1452 @ `81493efb`), that maintenance message is routed to `session.compactThread` (not a normal user prompt).

- Refuses while a run is `preparing`, `queued`, `starting`, `running`, or `waiting`, or while a runtime approval is pending (does **not** queue).
- Same own-thread guard as `send` unless `--any-thread`.
- With `--wait`, confirms success via a new `turnItems[]` row with `type: "compaction"`; includes `beforeTokenCount` / `afterTokenCount` when the server reports them.
- Providers without compaction fail from T3 with `"This provider does not support context compaction."` → `ok: false` in JSON.

**`send --prompt "/compact"` workaround (idle thread only):**

| Provider | Valid? | T3 handling (source) |
|----------|--------|----------------------|
| **Claude Agent** | **Yes** — identical dispatch to `compact`. | `ClaudeAdapterV2.compactThread` (~line 9326) |
| **Codex** | **Yes** — identical dispatch to `compact`. | `CodexAdapterV2.compactThread` → `thread/compact/start` (~line 6665) |
| **Other drivers** | **Only if** the adapter implements `compactThread`; otherwise the server error above. | Do **not** use `send` while a turn is running (`CommandPolicy` queues `/compact`). |

```powershell
.\grokbot-dispatcher.ps1 compact --bot GuideBot --thread th_abc --wait --timeout 120
```

### `send --bot <name> --thread <id> (--prompt <text> | --prompt-file <path>) [--attach <path>]... [--wait] [--timeout <sec>] [--any-thread]`

Sends a follow-up user message on an existing thread via WebSocket RPC `orchestration.dispatchCommand` with a `message.dispatch` command (same contract as T3’s client runtime `startThreadTurn`).

- If no turn is running: `dispatchMode: { "type": "start_immediately" }`.
- If a turn is running and the provider supports queued messages: `dispatchMode: { "type": "queue_after_active" }`.
- If a turn is running and the provider **cannot** queue: **error** (use `interrupt` or wait).
- On the [Claude Code backend](#claude-code-backend) a follow-up always starts a turn (`landed: "started"`); one is refused with `session-busy` while a turn runs or the session waits on the user.

**Where it landed: `landed`.** After the dispatch, `send` reads the thread back (for at most 3 s) and reports where the message ended up:

| `landed` | Meaning |
| --- | --- |
| `started` | It started a new turn (`runId` is that run). |
| `steered` | It went into the running turn (the provider took it mid-turn). |
| `queued` | It waits behind the running turn, or behind a delegated task the thread waits on (`runId` is the queued run). |
| `held` | It is queued but T3 holds the queue (after an `interrupt`, which holds it): it won't start until the queue is released, e.g. by a message typed in T3's app. |
| `stuck` | T3 accepted it, but after 3 s it is queued with nothing ahead of it, or no run or message shows it. Look at the thread (`read`) before sending again. |
| `cancelled` | Its run ended without ever starting (a queued message that was cancelled). |
| `unknown` | The thread couldn't be read back (each read is cut off at the 3 s deadline). |

```json
{"ok":true,"threadId":"…","messageId":"…","queued":false,"followUpMode":"steer","dispatchMode":"steer_active","landed":"steered"}
```

`followUpMode` and `dispatchMode` still say what was asked of T3; `landed` says what happened.

`--wait` blocks until the turn finishes and returns the same short `turn` summary as `launch --wait`; as there, the watcher doesn't wake the bot for what that summary showed. An invalid `--timeout` fails before anything is sent.

`--attach <path>` (repeatable) sends files with the message; see [Attachments](#attachments---attach-path).

By default, `--thread` must appear in `~/.grokbot-dispatcher/<bot>.threads.json` (threads this bot launched). Pass `--any-thread` to target any thread your token can access.

**Short thread ids.** Every command that takes a thread id (`--thread <id>`, or the id as the first argument of `read` and `thread`) also accepts the start of the thread's own id, the part after the last `:` (for example `f00dcafe` for `thread:project:…:f00dcafe-1234-…`), at least 4 characters, any case. It is looked up in the bot's own `<bot>.threads.json` first, then among T3's threads (archived included), and fails with the candidates listed if it matches more than one thread, or if none matches. The own-thread guard then checks the full id. The command goes to the backend that runs the thread (see [Worker backends](#worker-backends)), whichever one `GROKBOT_DISPATCHER_BACKEND` selects.

```powershell
.\grokbot-dispatcher.ps1 send --bot GuideBot --thread th_abc --prompt "Continue with tests." --wait --timeout 300
```

### Attachments: `--attach <path>`

`launch` and `send` take `--attach <path>` (repeat it for several files) and give the turn real attachments, the same way you drop a file into a thread in T3's app. They show on that message as attachments and the agent can read them.

```powershell
.\grokbot-dispatcher.ps1 send --bot GuideBot --thread th_abc --prompt "Compare these." `
  --attach C:\temp\before.png --attach C:\temp\after.png --attach C:\temp\report.csv
```

How each file is sent (T3's own flow, as the web app does it):

1. WebSocket `attachments.createUploadUrl` with `{name, mimeType, sizeBytes}` (plus `type: "file"` for anything that isn't an image) returns a pending attachment id and a signed upload URL.
2. The file's exact bytes are POSTed to that URL (`Content-Type` is the mime type, taken from the file extension; `application/octet-stream` if unknown).
3. The pending ids ride on the message (`message.dispatch` for `send`; `launchThread` for `launch`, which then also sends a thread id chosen by grokbot-dispatcher, as T3's MCP launch does). T3 claims the files for the thread before dispatching anything.

Types and limits are T3's own: PNG, JPEG, GIF and WebP go as **images** (up to 10 MiB each, 80 MiB together); every other file, SVG and BMP included, goes as a **file** (1 byte to 50 MiB); at most 100 per message. Names are the file's base name (up to 255 characters).

**No turn without its files.** Paths are checked first, before a worktree, branch or thread is touched: a missing path, a folder, an empty file or a file over a limit fails the command with a readable `error` (for example `Attachment not found: C:\temp\x.png`). The uploads all happen before the message is dispatched; if T3 refuses any file the command fails with `Attachment <name> was rejected by T3: <reason>`, the files already uploaded are discarded, and nothing is sent. If T3 rejects the message itself (for example it can't claim a file), the uploads are discarded too. `send` checks first that the thread can take a follow-up, so a thread that is busy and can't queue fails before anything is uploaded. On success the output has `attachments` (`name`, `type`, `mimeType`, `sizeBytes`).

`--attach` works with `launch` and `send` only; other commands refuse it.

### `interrupt --bot <name> --thread <id> [--any-thread]`

Stops the **active turn** and leaves the thread usable for a later follow-up. Dispatches `run.interrupt` with `holdQueue: true` (same as T3’s UI keybinding `thread.stop` / `interruptThreadTurn`).

```powershell
.\grokbot-dispatcher.ps1 interrupt --bot GuideBot --thread th_abc
```

### `stop --bot <name> --thread <id> [--any-thread]`

Stops the thread’s **provider session(s)** by dispatching `provider-session.detach` for each session on the thread (T3 client runtime `stopThreadSession`). This tears down the provider process backing the thread; it does **not** send the internal `thread.stop` server command.

**Interrupt vs stop:** `interrupt` cancels the current run but keeps the provider session attached so you can `send` again. `stop` detaches provider sessions (`reason: "client-requested"`), which ends the provider-side session; start a new turn afterward only after T3 reconnects or you launch/send again as appropriate.

```powershell
.\grokbot-dispatcher.ps1 stop --bot GuideBot --thread th_abc
```

### Managing a bot's threads

The commands below send the same orchestration command as T3's own UI (checked against the bundled T3 client and server, v0.1.0). Like `send`, they act only on the bot's own threads (`~/.grokbot-dispatcher/<bot>.threads.json`) unless `--any-thread` is passed. The thread can be given as `--thread <id>` or as the first argument.

#### `answer --bot <name> --thread <id> (--answer <text> | --answers <json>) [--request <id>] [--any-thread]`

Answer a thread that is **asking a question** (a form from the agent, e.g. Claude's AskUserQuestion). Sends `runtime-request.respond` with `answers`, built the way the UI's answer form builds it: question id → the chosen option's value (or label), or your own text when the question allows it; an array for multi-select. Every question must be answered.

- `--answer <text>`: for a request with one question. Matches an option label or value (case-insensitive); anything else is a custom answer.
- `--answers '{"<question id or header or 1-based index>": "Red", "Extras": ["Ham","Cheese"]}'` for several questions.
- `--request <id>` when more than one question is pending (`read` lists them).

`answer` never touches an approval: if the thread is waiting on an approval it fails and says so.

**Already answered:** the thread is read again right before sending. If the question is no longer pending (you answered it in the app, or T3 cancelled it), nothing is sent and the command fails with `"code":"already-answered"` and a message such as `Already answered: the question was already answered at …`. If the send itself is rejected because it was answered at that very moment, the result is the same. Passing the `--request` id from `read` makes sure the bot answers the question it actually saw. `approve` works the same way.

```powershell
.\grokbot-dispatcher.ps1 answer --bot GuideBot --thread th_abc --answer Blue
```

#### `approve --bot <name> --thread <id> --decision <decision> [--request <id>] [--any-thread]`

Reply to a **permission or approval request** (`command`, `file-read`, `file-change`, `permission`, `mcp-elicitation`). A separate command on purpose, so answering a question can never approve something. `--decision` is required: `accept`, `acceptForSession`, `acceptAlways`, `decline` or `cancel`; when the request lists its choices, only those are accepted. Sends `runtime-request.respond` with `decision`. Fails if the thread is waiting on a question instead.

```powershell
.\grokbot-dispatcher.ps1 approve --bot GuideBot --thread th_abc --decision accept
.\grokbot-dispatcher.ps1 approve --bot GuideBot --thread th_abc --decision decline
```

#### `model --bot <name> --thread <id> --model <id> [--instance <id>] [--effort <id>] [--any-thread]`

Switch the thread's model for the next turn. Same validation as `launch` (model manifest + provider cache). `--instance` defaults to the thread's current provider instance. **Only between turns:** refused while a turn is running or the thread is waiting on a question or approval. Sends `thread.model-selection.set` (T3's UI sends this for a same- or cross-instance switch, because the server reports `serverResolvedCommandContext`).

```powershell
.\grokbot-dispatcher.ps1 model --bot GuideBot --thread th_abc --model claude-sonnet-5-5 --effort medium
```

#### `settle` / `unsettle --bot <name> --thread <id> [--any-thread]`

Settle a thread, as T3 does when a thread's PR merges. Use it for review and question threads that never get a PR. `thread.settle` (`{ type, commandId, threadId }`) and `thread.unsettle` (`reason: "user"`). A settled thread releases its worktree for reuse and is no longer tracked by the watcher. Sending a new message to a settled thread unsettles it (T3 does that itself).

#### `archive` / `unarchive --bot <name> --thread <id> [--any-thread]`

`thread.archive` / `thread.unarchive`. An archived thread also releases its worktree.

#### `rename --bot <name> --thread <id> --title <text> [--any-thread]`

`thread.metadata.update` with only `title`. On the bot's own threads the `<bot> · ` prefix is kept (added if missing, never doubled); a thread renamed with `--any-thread` that the bot did not start gets the title as given.

#### `fork --bot <name> --thread <id> [--title <text>] [--from-run <runId>] [--any-thread]`

Fork the thread from its latest finished run (or `--from-run <runId>`), as the UI's "Fork from this response" does: `thread.fork` with `sourcePoint: { type: "run", runId }` and a new thread id. The title defaults to `<title> fork`, with the bot's name in front. The new thread is added to the bot's thread log, so the bot can use it like its own.

Known T3 limitation (seen live on this machine with Claude Haiku 4.5, Haiku 5.5 and Sonnet 5.5): the fork is created with the source history, but its first follow-up turn fails with "Claude Agent SDK query failed" because T3's Claude adapter cannot run the native `session.fork`. T3's own fork tool fails the same way, so this is not caused by grokbot-dispatcher.

Deliberately not included: undo, checkpoint rollback, delete, pin and snooze.

#### `auto-resume --bot <name> --thread <id> [--off] [--any-thread]`

**On by default.** When a bot's thread stops on the account's usage limit, the watcher arms T3's own limit recovery for it before the `limit` wake goes out: `thread.metadata.update` with `limitRecovery: { runId, resetAt, autoResume: true }` for the failed run and T3's reset time, the same as the "resume when the limit resets" choice in T3's app. The wake then says `autoResume: true` and `resumeAt` (when). At the reset T3 sends "Continue where you left off." to the thread (shown in `read` as `from: "t3"`; never taken for the user stepping in). The bot needs to run nothing and keep no schedule of its own.

The watcher arms each limit stop once (a later limit stop is a new run, armed again). It leaves a thread alone when T3 already shows a recovery for that run (armed by T3's own settings `autoResumeLimitedThreads` / `snoozeLimitedThreads`, or turned off by the user in T3's app), when T3 has no reset time for it, while a question or approval waits (T3 won't arm then; the question wakes the bot as usual), while the user has the thread (stepped in or taken over, or a new user message is still being checked), and while a [low-usage pause](#low-usage-pause---pause-at) is on it (the watcher resumes that one itself). It arms only the run it planned for, and never over a recovery set for that run meanwhile: the thread is read again right before the change goes out (T3 has no conditional update, so a change in that last moment can still be overwritten), and an arm given up on (timed out) is never sent late. If arming fails three times, the wake goes out with `autoResume: false`. The watcher then keeps the thread's choice against its own changes landing late (after a timeout, a cancelled retry or a restart): while the thread is limit-stopped, an arm of the watcher's that T3 shows after the thread was opted out is turned off, and a disarm of the watcher's that T3 shows after the thread was opted back in is armed again (at most three such corrections per run; a resume set by anyone else is left alone). The `limit` wake waits for such a change while it is under way. A dry-run watcher arms nothing. A re-sent `limit` wake reports `autoResume` as of the re-send.

`auto-resume --off` opts the thread out: kept in `~/.grokbot-dispatcher/auto-resume.json` (by thread id), so the watcher never arms it, on this limit stop or any later one, and if the thread is stopped right now its armed resume is turned off. `auto-resume` without `--off` opts the thread back in and, if it is stopped on a limit now, arms it at once.

```powershell
.\grokbot-dispatcher.ps1 auto-resume --bot GuideBot --thread th_abc --off
# {"ok":true,"threadId":"…","by":"t3","optOut":true,"runId":"run:…:ordinal:4","resetAt":"2026-10-27T13:00:00.000Z","autoResume":false,"sequence":…}
.\grokbot-dispatcher.ps1 auto-resume --bot GuideBot --thread th_abc
# {"ok":true,"threadId":"…","by":"t3","optOut":false,"runId":"run:…:ordinal:4","resetAt":"2026-10-27T13:00:00.000Z","autoResume":true,"sequence":…}
```

A thread not stopped on a usage limit right now only has its choice recorded: `{"ok":true,"threadId":"…","autoResume":…,"optOut":…,"limited":false}`. Without `--off`, a limit stop T3 has no reset time for fails with `code: "no-reset-time"` (send a follow-up once the limit has reset). A thread in a low-usage pause is resumed by the watcher; `auto-resume` then reports `"by": "watcher"` with the pause and changes nothing (`--off` does not cancel the pause's own resume).

#### When the user steps in: `takeover` / `handback --bot <name> --thread <id> [--any-thread]`

If the user types a free-form message in a bot's thread while nothing is waiting on an answer, the watcher wakes that bot **once** with `status: "user-stepped-in"` and pauses that bot's notifications for the thread:

```json
{"bot":"CoreBot","threadId":"…","title":"…","projectId":"…","status":"user-stepped-in","at":"…","user":"Alex","text":"Alex stepped in"}
```

The bot should then ask the user whether they are taking over, and act on the reply:

- `takeover`: the user has the thread. Notifications stay paused (`read` and `threads --bot` show `takeover: "taken-over"`). Settling the thread still ends tracking.
- `handback`: the bot has it again. The watcher resumes from the thread's current state and replays nothing that happened in between; the next state change notifies as usual.

What counts as stepping in:

- A message a bot sent through grokbot-dispatcher is never stepping in. grokbot-dispatcher records each message id before it sends it (`<bot>.sent.json`).
- Answering a question or approval in the app sends no message. A message typed while a question or approval is waiting answers it (T3 cancels the request and steers the message into the run), so it isn't stepping in either. The watcher notifies the next state as normal.
- Messages T3 or an agent wrote (`createdBy` other than `user`, or created by T3's server, such as its "Continue where you left off." after a usage limit) are never stepping in.
- While paused or taken over, more user turns (and their completions) wake nobody; their states are recorded as seen. The pause is kept in `~/.grokbot-dispatcher/takeover.json` (the watcher and the CLI take a lock file around each update), so it survives a watcher restart. A wake that could not be delivered is retried every 5 minutes, also after a restart, until it gets through.
- A state reached after the `handback` (e.g. a run that completed just after it) is notified as usual; only what happened before it is skipped.
- A bot with no `<bot>.sent.json` yet (a grokbot-dispatcher older than this) records nothing it sends, so its messages can't be told from the user's: stepping in is not detected for its threads until it uses this version.
- In a [CLI session](#cli-sessions) (the user attached to it in a terminal, or opened it in the CLI's app), a prompt is stepping in when the bot's sent log doesn't have it: the bot's prompts are recorded by a digest of their text before they are sent, and the session's `prompt-submitted` hook reports the same digest. The n-th prompt of the same text in a session is numbered (`<digest>#<n>`), as the bot's are, so the user typing words the bot sent before is still stepping in. While the user has a CLI session (stepped in or taken over), the bot sends nothing into it: `send`, `compact`, `interrupt`, `stop`, `answer` and `approve` fail with `code: "session-taken-over"` (`--any-thread` doesn't change that), and the watcher sends nothing either. `takeover` and `handback` work as for a T3 thread, add a `session` block (`threadId`, `bot`, `backend`, `sessionId`, `name`, `worktree`, `branch`, `open`, `startedAt`, `state`, `stateAt`), and handing back sends nothing into the session. A backend that knows which client sent a prompt says so: on [`codex`](#the-codex-backend), a prompt whose client id is not one the bot sent (the user's `codex resume --remote`) is stepping in whatever its text. A T3 thread is never a CLI session, so none of this changes T3's threads.

`notify user --name <name>` sets the name in `"<name> stepped in"` (default "The user").

### `watch [--status | --stop] [--dry-run]` — wake bots when their threads settle

A background watcher that POSTs a short note to a bot's Grok Bot routine webhook when a thread **that bot launched** (any thread in `~/.grokbot-dispatcher/<bot>.threads.json`):

- finishes a turn (`completed`),
- finished a turn but is still waiting on a delegated task or a background command it waits on, with no activity for the stall window (`stalled`, see below),
- finished a turn but its background jobs (tests, a replay, a build) are still running at the job-hold cap (`job-running`, see below),
- ends in `failed`, `interrupted`, `cancelled` or `rolled_back`,
- stops on the account's usage limit (`limit`, with the reset time; see the payload fields below),
- was paused for low usage (`paused-low-usage`, opt-in; see [Low-usage pause](#low-usage-pause---pause-at)),
- stops on a pending approval (`approval-pending`),
- asks a question (`question-pending`),
- or has been idle and unsettled for more than a day (`idle-unsettled`, sent once per idle spell). Settle it, archive it or follow up.
- It also sends `user-stepped-in` once when the user types in the thread themselves, then holds that thread's notifications until `handback` (see [When the user steps in](#when-the-user-steps-in-takeover--handback---bot-name---thread-id---any-thread)).
- And, about no thread, `auth-failing` to every bot when the shared T3 API key can't be renewed or T3 refuses it (see [`auth-failing`](#auth-failing-wake)).

**A busy thread is never woken.** A run end wakes the bot only while it is the thread's state (and, under the default [wake policy](#wake-policy-per-bot), only once it has settled). While a run is still going behind a newer latest run (T3 queued a follow-up, such as a delegated task's result, and cancelled it before it started because the running turn took the result itself), nothing is sent for that cancel: the running turn's own end is the wake (see *Queued follow-ups* below). A follow-up cancelled or interrupted before it ever started is never a wake of its own either (log: `skip-unstarted`). When the run before it is already decided, that run's record stands for it too (`covers` in `notify-state.json`), so the earlier wake is still re-sent while unread (as far as the bot's `resend` setting re-sends it). When the end of a run before it that started is still to go out, it is recorded as `"outcome": "unstarted"`. While a run before it is still being looked up and isn't known to have started, nothing is decided yet. Only when nothing told the bot that the turn before it ended is it still sent, as the one sign of that. It is also sent (once, with `"unstarted": true`) when a message was written in the thread after that turn ended: the cancelled run was then most likely the bot's own follow-up, queued and cancelled before it started, and the bot would otherwise wait for a reply that never comes (a rare extra wake beats a thread left waiting). A run that failed before it started, or was cancelled after it started, wakes as usual, and so do questions and approvals in the running turn. Right before each POST the watcher looks again: a run end (or `stalled`) the thread has moved past since it was planned (a queued run started about a second after the turn ended, or it shows a newer state; a follow-up only queued, not yet started, doesn't count) is dropped (log: `skip-moved-on`, or `skip-stalled-moved-on` for a stall), and the next state's wake stands for it (it is listed in that wake's `foldedEnds`). A run end looked up behind a newer run and a final wake are not dropped this way.

**Settled threads are not tracked.** Once a thread is settled (its PR merged, or `grokbot-dispatcher settle`) the watcher sends nothing more for it, with one exception: the final wake after a restart (below).

**A `completed` wake waits for background jobs.** When a turn ends while processes it started still run from the thread's worktree (a test run, a 40-60 minute replay, a build), the watcher holds the `completed` wake (log: `hold-background-jobs`) and sends it when they have all exited (log: `release-background-jobs`), with a `jobs` list: what ran, how long, and each job's exit code. A job is a process whose working directory or command line is inside the worktree, that was started before the turn ended, and that runs below a shell under T3 or Codex (that is how a provider runs commands), or is such a shell itself (`powershell -Command …`). A provider's own runtime, its MCP servers and REPL hosts never count: they have no shell in between, or are started through a `cmd /c` whose command line names an MCP server (`cmd /c npx -y @playwright/mcp`, `cmd /c uvx … start-mcp-server`, `cmd /c docker run … mcp/github`), whenever the provider starts it. A file name alone doesn't count (`cmd /c npx vitest run test/mcp.test.ts` is a job), nor does a package runner by itself (`cmd /c npx playwright test` is a job). A shell T3 starts directly (its terminal) is not a job, but what runs in it is. A detached process counts too when its command line names the worktree, or it started during the turn from the worktree. The shared watcher and anything it starts, other grokbot-dispatcher watchers, T3's own processes, console hosts and processes outside T3 (the user's own terminal) never count. Only threads with a worktree are checked, and only `completed` waits: `failed`, `interrupted` and the rest are sent at once. Windows only: command lines come from WMI and each process's working directory from its process block, read by a short-lived 64-bit PowerShell (about a second per scan, only when a turn completes and once a minute while something is held; turns that end together share one scan, and a scan is reused for up to a minute by a check that doesn't need a newer one). An exit watcher (another PowerShell, holding a handle to each job process, checked against its start time so a reused pid can't fool it) reports exits and exit codes as they happen; the once-a-minute re-scan is the fallback, and also picks up new processes a job starts, even one left running by a step that already exited (the hold is released only after a scan following the last exit). If the scan fails, the wake is sent at once. If the thread starts a new turn, is settled or is deleted while held, the hold is dropped and nothing is sent for the held turn (the new turn's end is checked the same way, and lists the held one in `foldedEnds`). The hold is kept in `notify-state.json` (`jobHolds`, command lines already redacted), so a restart picks it up and re-attaches to processes that still run.

**A held job can't hold forever: `job-running`.** If the jobs are still running after the job-hold cap (default **40 minutes**, as the bot's prompt cache lasts an hour), the watcher sends a `job-running` wake with everything needed to decide whether to nudge the thread, ask it for a status update, or tell it to kill the job: each job's pid, command line, start time, run time, whether it is still running and whether its CPU time grew between the last two samples, plus the thread's last message in the `result` block. It repeats at most once per cap length while the jobs keep running (also across a restart that finds several due: one goes out, the next a cap length later), and stops as soon as they end, when the usual `completed` wake (with `jobs`) goes out. Set the cap with `GROKBOT_DISPATCHER_JOB_HOLD_MINUTES` (env, read by the watcher process) or `"jobHoldMinutes": <n>` at the top level of `~/.grokbot-dispatcher/notify.json`; the env var wins, values are clamped to 1 minute … 24 hours, and unusable values mean the default.

**Any turn left without a wake gets one late.** Whatever keeps a finished turn of an unsettled thread from waking its bot (a hold nobody thought of), it costs one late wake, not a thread left waiting: once the stall window has passed since the watcher first saw the turn finished without a wake (or with one that failed to deliver), it sends a `stalled` wake with `"unwoken": true` and empty `pendingTasks` (log: `stall-unwoken`). It stands in for that turn's wake: the turn's `completed` is not sent after it. Turns held for a delegated task or for background jobs are left to their own ceilings (`stalled`, `job-running`); the window for a background-job hold starts over when the jobs end. A paused thread (the user stepped in) and a bot waiting with `--wait` still get nothing, as before; a wait that returned the turn's end counts as its wake.

**Final wake after a restart.** The watcher keeps when it last heard from T3 (`lastSeenAt` in `notify-state.json`, written at least once a minute; `watch --stop` also keeps the stopped watcher's record in `watch.last.json`, and a killed watcher leaves its pid file). On start, a thread whose last turn ended after that (settled or not: one that settles before its usual wake goes out, say while held for background jobs, then gets the final wake instead), and any thread still running (for example one that restarted the watcher during its own final turn, before or after its PR merged and T3 settled it), gets one final wake for that turn's end if the thread is settled when it ends, marked `"final": true`. A thread that ends unsettled gets its usual wakes instead. The threads still owed a final wake are kept in `notify-state.json` (`finalWatch`) until it is sent, so a watcher stopped before sending it doesn't lose it. A wake already recorded for that turn (sent by the previous watcher, or decided) is not sent again, unless its delivery gave up (`failed`): then the final wake is still sent if the thread settles. A final wake that fails itself is not retried, and nothing happens on a first run or when the previous watcher's last look is unknown.

**A `completed` wake waits for background work the turn waits on.** When a turn ends while work it handed off is still out, and its end will start a new turn, the `completed` wake is held until that work ends. The backend says what is out (`events.pendingWork`, see [Worker backends](#worker-backends)); for T3 it is the thread's `pendingBackgroundTasks`, read the way T3 itself decides the thread is still working, never from message text:

- a delegated task (`subagent`, for example a Codex review started with T3's `delegate_task` in async mode) or other background task always holds;
- a background command (`command`, e.g. Claude's background Bash) or a watch (`monitor`) holds only when the agent said it waits on it (`awaited`: T3's background-wait tool; T3's pull-request watches always are). A command the agent didn't say it waits on may be a dev server left running, so it holds nothing.

T3 lists that work only once the turn has ended, on a `completed` thread (log: `hold-pending-work` with the `kinds` held, then `release-pending-work`). If the thread goes back to working (the work's end started the next turn), nothing is sent for the held turn and the next turn's end wakes the bot as usual, listing the held turn's end in `foldedEnds`; if the work ends and the thread stays `completed` (e.g. it was cancelled), the held `completed` is sent then. Only `completed` is held: `failed`, `interrupted` and `cancelled` ends of a run that started send at once, and so do approvals and questions. The same goes for an earlier turn's `completed` end found behind a queued follow-up, and for a `completed` already waiting behind another delivery: neither is sent once the thread is seen held. A follow-up that stops before it started while the work is out (T3 shows the thread `cancelled`, with no start, and still lists the work) is no turn of its own: the thread stays held, so nothing is sent until the work ends. Then the bot gets one wake: the next turn's end if the work started one, else the stopped follow-up's (with `"unstarted": true`), each listing the held turn's end in `foldedEnds`; if the work was already gone when the held turn's end was looked up and nothing started after it, that `completed` is sent itself. A hold is worked out from what the backend lists and the turn's timestamps, so it survives a watcher restart and is released once; which completion was held is kept in `notify-state.json` (`holdSeen`), so one the thread moved on from while the watcher was stopped is still listed in the next wake.

**Watches alone hold for a short cap.** A watch can last indefinitely (a pull-request watch lasts until the PR is merged or closed), so a turn held only by watches is held for the monitor cap (default **10 minutes**, from the turn's end), never stalled: a pull-request update that starts the next turn meanwhile folds the held end into that turn's wake as above; otherwise, at the cap, the `completed` wake goes out as usual, with the watches still running listed in `pendingTasks` (log: `release-pending-work` with `capped: true`). Set the cap with `GROKBOT_DISPATCHER_MONITOR_HOLD_MINUTES` (env, read by the watcher process) or `"monitorHoldMinutes": <n>` at the top level of `~/.grokbot-dispatcher/notify.json`; the env var wins, values are clamped to 1 minute … 24 hours, and unusable values mean the default. Other work ending next to a watch doesn't start the cap over. Anything else next to a watch (a delegated task, an awaited command) holds as usual, up to the stall window, and so does a follow-up queued behind a watch (it has no end to send, so the stall window is what wakes the bot).

**A held wake can't wait forever: `stalled`.** If a held thread shows no activity for the stall window (default **20 minutes**), the watcher sends the wake anyway with `status: "stalled"`, how long the thread has been idle, and the tasks it is still waiting on. The same goes for a follow-up queued behind such work while nothing is running (T3 shows the thread `queued` with no active run), which would otherwise get no reminder at all, and for one stopped before it started while the work is out. Activity means the turn's end (or the queued run's request), or a change in the thread's pending work that holds (one of several finishing restarts the window). A thread with no timestamps at all counts from when the watcher first saw the hold (kept in `notify-state.json`, so a restart doesn't start it over). If the task later ends and the thread stays `completed`, that `completed` is sent as well; if its result starts a new turn, that turn's end wakes the bot as usual. The window is worked out from T3's timestamps, so a watcher that was stopped or restarted sends a `stalled` that came due meanwhile on its first pass, and never sends the same one twice. A `stalled` that stops holding while its result is being built (the task's result started the next turn) is dropped. A `completed` already recorded for the turn (sent, or absorbed by a `handback`) covers its `stalled`. A task watched across a restart counts from the turn's end again, which can only make the wake come sooner. Questions, approvals and user-input requests, `failed`/`interrupted`/`cancelled` ends, and a `completed` turn with nothing pending are never held, so they wake at once as before.

Set the window with the environment variable `GROKBOT_DISPATCHER_STALL_MINUTES` (read by the watcher process, so set it before `watch`) or `"stallMinutes": <n>` at the top level of `~/.grokbot-dispatcher/notify.json`. The env var wins. Values are clamped to 1 minute … 24 hours; `0`, negative or non-numeric values mean the default, so the window can't be switched off. A change in `notify.json` applies on the next poll; a change in the env var needs `watch --stop` then `watch`.

**Worktree stall.** A thread whose turn ended with uncommitted worktree changes and a long-running process (running for at least 5 minutes) still in that worktree gets a second wake, `status: "stalled"`, after the worktree stall window (default **10 minutes** of idle time). Unlike the pending-work stall, the `completed` wake goes out as usual first; the `stalled` is an additional alert, not a replacement. The payload adds `worktreeDirty: true` and `stalledProcess: { pid, cmd, elapsedMin }` naming the longest-running process found. This catches turns where the agent launched a background process (for example `npm test`) that hung without T3 tracking it as pending work: the bot gets `completed`, then a few minutes later `stalled` with the pid. Nothing is killed; detecting and reporting is enough.

Set the window with `GROKBOT_DISPATCHER_WORKTREE_STALL_MINUTES` (env) or `"worktreeStallMinutes": <n>` in `notify.json`; the same clamping and fallback rules as `stallMinutes` apply. The check uses `lsof` and `ps` on POSIX systems (macOS, Linux); it is a no-op on Windows (which already has background-job detection from the process table). The log event `stall-worktree-found` names the thread, run, pid, command and elapsed minutes.

**Wake reasons.** Every wake has a `status` (the exact state) and a coarser `reason` for routing. *Settles*: the wake waits out the bot's `settleSeconds` first (see [Wake policy](#wake-policy-per-bot) below; a `final` or `unwoken` wake never does). *Re-sent*: re-sent while unread under the default `"resend": "input-only"`; under `"all"` every wake but `user-stepped-in` is, under `"off"` none.

| `status` | `reason` | Carries `result` | Settles | Re-sent (`input-only`) |
| --- | --- | --- | --- | --- |
| `completed` | `completed` | yes | yes | no |
| `stalled` | `stalled` | yes | yes | no |
| `failed` | `error` | yes | yes | no |
| `interrupted`, `cancelled` | `interrupted` | yes | yes | no |
| `rolled_back` | `rolled-back` | yes | yes | no |
| `question-pending` | `question` | no | no | yes |
| `approval-pending` | `approval` | no | no | yes |
| `idle-unsettled` | `idle` | no | no | no |
| `job-running` | `job-running` | yes | no | no |
| `limit` | `limit` | yes | no | no |
| `paused-low-usage` | `paused-low-usage` | yes | no | no |
| `user-stepped-in` | `user-stepped-in` | no | no | no |
| `auth-failing` | `auth` | no | no | no |

<a id="auth-failing-wake"></a>**`auth-failing`.** Not about a thread: sent to every bot in `notify.json` when the shared T3 API key is in trouble, with `threadId`, `title` and `projectId` `null` and an `auth` block: `problem` (`renew-failed`: renewing the key failed, the old one works until `expiresAt`; `refused`: T3 refuses the key, so no other wake can go out), `error` (what failed, redacted as wake text), `expiresAt` (ISO or `null`) and `fix` (`grokbot-dispatcher auth --renew`). Tell the user: the fix usually needs them (npx or the network missing, T3 not running). It is sent when the problem starts or changes, and again at most every 12 hours while it lasts; never re-sent as unread. The watcher logs `auth-problem`, `auth-renew-failed`, `auth-wake-sent` / `auth-wake-failed`, and `auth-recovered` when the problem is over; a renewal logs `auth-renewed`, and each of its warnings (a revoke that failed, a renewal cut short and finished) `auth-renew-warning`.

**Payload.** Ids, status and reason, plus a `result` block on the wakes marked above, so the bot needn't run `read` first. This is **wake format version 1** ([`lib/wake/format.js`](../lib/wake/format.js) lists every field). The version is carried next to the payload inside grokbot-dispatcher, not in it, so the body a routine receives has no `version` field. Fields are only ever added to version 1; renaming or removing one is a new version, which each [connector](#notifier-connectors) must say it reads.

```json
{
  "bot": "CoreBot", "threadId": "…", "title": "…", "projectId": "…",
  "status": "stalled", "reason": "stalled", "at": "2026-10-21T08:20:00.000Z",
  "idleSec": 1200, "idleSince": "2026-10-21T08:00:00.000Z",
  "pendingTasks": [{ "kind": "subagent", "description": "Codex review: …" }],
  "result": {
    "reason": "stalled",
    "runId": "run:…:ordinal:3",
    "lastMessage": { "text": "…", "truncated": false, "chars": 1447, "at": "2026-10-21T08:00:00.000Z" },
    "prUrls": ["https://github.com/owner/repo/pull/17"],
    "branch": "corebot/feature",
    "commit": "ef679b8e82820e3b567c265448ba61ebe79bd1aa",
    "diff": { "files": 5, "additions": 161, "deletions": 15 }
  }
}
```

- `idleSec`, `idleSince`: `stalled` only. `pendingTasks` (`[{ kind, description? }]`, kind `subagent`, `command`, `monitor` or `task`; at most 5, descriptions cut to 120 characters): the work a `stalled` wake still waits on, and on a `completed` wake the watches still running when their cap ended the hold. `unwoken: true`: a `stalled` for a turn that got no wake (empty `pendingTasks`).
- `final: true`: the final wake of a thread settled while its turn ran across a watcher restart.
- `foldedEnds`: run ends since the thread's last wake that woke nobody on their own (see [Wake policy](#wake-policy-per-bot)), oldest end first: `[{ "status": "completed", "runId": "run:…:ordinal:3", "at": "…" }]`, with `"unstarted": true` on a cancelled or interrupted run that never started. Left out when there are none. A re-send carries the same list.
- `unstarted: true`: a `cancelled` or `interrupted` wake for a run that never started (it did nothing, so there is no work of its own to look at).
- `jobs`: on a `completed` that waited for background jobs, and on `job-running`. One entry per job (a process and what it started), at most 5 (`jobsMore` counts the rest): `pid`, `name`, `cmd` (redacted like the result text, plus everything from the first secret-looking flag such as `--password`, `--token` or `-ApiKey` to the end of the command line, wherever it sits, quoted or not; cut to 300 characters), `startedAt`, `runSec`, `running`, `exitCode` (the job's own exit code, `null` when it couldn't be watched), `endedAt`, `processes` (how many processes the job had, its shells included), `shellPid` (when the job runs in a shell it started: that shell's pid; `pid` is then the job's first real command), and while running `cpuSec`, `cpuActive` (CPU time grew over the last `sampleSec`). `jobsHeldSec`: how long the wake has been held.
- `resetAt`, `autoResume`, `resumeAt`: `limit` only. A run that stopped on the account's usage limit (T3 marks it `failed` with `lastErrorClass: "usage_limit"` and `usageLimitResetAt`) wakes as `limit` instead of `failed`, with `resetAt` (when the limit resets, ISO, `null` if T3 has none), `autoResume` (whether T3 will resume it then; the watcher arms that by default before the wake goes out, see [`auto-resume`](#auto-resume---bot-name---thread-id---off---any-thread)) and `resumeAt` (when it resumes: `resetAt` when `autoResume`, else `null`). `result.error` has T3's limit message. It is still recorded under the run's `failed` key, so a `--wait` that returned the failure covers it. The same goes for a limit stop the watcher only learns of from the thread projection (a queued follow-up became the latest run first); T3 resumes nothing for that one unless it was armed already, since the follow-up carries on.
- `awaiting`: on `completed` (and `idle-unsettled`) wakes when it applies: `plan-ready` (the thread proposed a plan for review, T3's `hasActionableProposedPlan`) or `asked-you` (nothing pending, and the last assistant reply ends with a question). `status` stays `completed`.
- `approval`: on `approval-pending` wakes: `kind`, `detail` (what is being approved, redacted like the result text, one line, at most 300 characters), and the [risk hint](#risk-hint-on-approvals) `risk` and `riskReasons`. Read from the thread projection with the same bounded lookup as a result block; if it can't be read, only `kind` and a hint from it, with `partial: true`.
- `resetAt`, `resumeAt`, `pauseAt`, `percentLeft`, `compacted`: `paused-low-usage` only (see [Low-usage pause](#low-usage-pause---pause-at)).
- `capWake` (1, 2, …) and `jobHoldMin`: `job-running` only. Its `result.lastMessage` falls back to the thread's last message, like `stalled`.
- `result.lastMessage`: the last assistant message **of that turn** (`null` if the turn wrote none; never an older turn's). A `stalled` or `job-running` wake falls back to the thread's last message, as its turn may be a queued one with nothing written yet. Secrets are redacted with the same rules as error output (`Bearer …`, `token=…`, long random strings, which also hides full-length hex shas in the text), plus env-style and JSON names (`DB_PASSWORD=…`, `AWS_SECRET_ACCESS_KEY: …`, `"api_key": "…"`, quoted values whole), credentials in URLs (`https://user:pass@…`), `Authorization:` lines and private key blocks. Then the text is cut to 4,000 characters and 12 KB. `truncated` says whether it was cut, and `chars` is the full length.
- `result.prUrls`: PRs T3 has linked to the thread first, then GitHub PR links found in the full message. Deduplicated, at most 5, and only scheme, host and path (a query or fragment is dropped).
- `result.branch`: the thread's branch. `result.commit`: the tip of that branch in the thread's worktree (`git rev-parse`, 5 s timeout), or `null` (no worktree, or the branch is gone).
- `result.diff`: files, additions and deletions of that turn, from T3's checkpoint. Left out when T3 has none.
- `result.error`: on error and interrupt wakes, T3's `lastError` for the thread, redacted and cut to 500 characters.
- `result.partial: true`: the thread projection couldn't be read within about 15 s (the whole lookup, ticket request included), so the block has only the branch, commit, PR URLs from T3 and the error. The wake is sent anyway; it never waits on the result.

**Usage left: `usage`.** Every POST the watcher sends (each wake, re-send and `user-stepped-in`) and `notify test` carries a `usage` block with the usage left on each T3 provider instance, the same numbers `grokbot-dispatcher usage` shows, so a bot can gate launches and pace its threads without a separate usage routine:

```json
"usage": {
  "at": "2026-10-23T21:41:34.163Z",
  "claude": {
    "claudeAgent_work": {
      "name": "Work", "email": "me@example.com", "checkedAt": "2026-10-23T21:40:14.000Z", "minPercentLeft": 72,
      "windows": [
        { "id": "five_hour", "label": "Session", "kind": "session", "percentLeft": 72, "resetsAt": "2026-10-24T01:30:00.232Z" },
        { "id": "seven_day_fable", "label": "Weekly · Fable", "kind": "weekly", "percentLeft": 100, "resetsAt": "2026-10-27T01:00:00.000Z" }
      ]
    }
  },
  "codex": {
    "codex": {
      "name": "Codex-Work", "checkedAt": "2026-10-23T21:38:32.059Z", "minPercentLeft": 96,
      "windows": [
        { "id": "primary", "label": "Session", "kind": "session", "percentLeft": 96, "resetsAt": "2026-10-23T23:11:24.000Z" },
        { "id": "secondary", "label": "Weekly", "kind": "weekly", "percentLeft": 99, "resetsAt": "2026-10-30T18:11:24.000Z" }
      ]
    }
  },
  "self": { "instanceId": "claudeAgent_work", "provider": "claude" }
}
```

- `usage.at`: when the numbers were read (ISO 8601 UTC).
- `usage.claude`, `usage.codex`: one entry per instance with known limits, keyed by its T3 `instanceId` (the same ids as `launch --instance`). An instance whose limits T3 can't read (`unsupported`, signed out, no cache) is left out, and so is a whole provider with none: a missing `codex` means no Codex usage is known, never 100 %. Any other driver that reports limits appears under its driver id.
- Per instance: `name` (T3 display name), `email` (only when T3 has one, as in `grokbot-dispatcher usage`), `checkedAt` (when T3 last fetched the limits; `null` if unknown), `minPercentLeft` (the lowest `percentLeft` of all its current windows, `null` if none is current), `windows` (at most 4; when an instance has more, the ones with the least left are kept, in their original order).
- Per window: `id`, `label`, `kind` (`session`, `weekly`, `monthly`, …), `percentLeft` (0–100, `100 − usedPercent` rounded, as `grokbot-dispatcher usage`'s `remainingPercent`), `resetsAt` (ISO 8601 UTC, `null` if unknown), and `expired: true` when `resetsAt` has already passed: its numbers predate the reset, so it is not counted in `minPercentLeft`.
- `usage.self`: the instance this thread runs on (`instanceId`) and the key it is listed under (`provider`; `null` when that instance reports no limits). `self` itself is `null` when the thread's instance is unknown. Read `usage[self.provider][self.instanceId]` first.
- `usage.more`: how many instances were left out to keep the block under 4 KB (at most 16 instances, text cut to 60 characters). The thread's own instance is always kept.
- `usage.error`: instead of the instance entries when the caches couldn't be read: `"timeout"` (slower than 1.5 s) or `"unavailable"`. The wake is sent anyway; it never waits longer for usage.

The numbers come from T3's provider caches (`~/.t3/caches/<instanceId>.json`), read asynchronously and reused for 30 s across wakes; a slow read that finishes after its wake fills the cache for the next one, and one still going after 30 s is abandoned for a fresh read. Usage is read before a wake's last checks, so a thread settled, handed back or paused while it was read gets nothing. Nothing else from those files is copied: no tokens, keys or auth details beyond the email `grokbot-dispatcher usage` already shows. `usage` is added as each POST goes out, so it is not stored with the payload in `notify-state.json` and a re-send carries fresh numbers. `watch --dry-run` logs payloads without it.

The whole payload stays under about 15 KB plus at most 4 KB of `usage`, or about 20 KB with a `jobs` list (each `cmd` is also cut to 600 bytes as sent). The result is built just before the POST, and the thread is checked again afterwards, so a thread settled meanwhile still gets nothing. The last sent payload (with its result) is kept in `notify-state.json` for re-sends. `watch.log` never contains it.

A re-sent wake (see **Unread wakes are re-sent** below) carries the same fields, result included, plus `"resend": 1` … `6`.

#### Wake policy (per bot)

How eagerly a bot is woken is set per bot in `notify.json`, as `"wake": { "<bot>": { "wakePolicy": …, "settleSeconds": …, "resend": … } }` (`notify wake`, see [notify](#notify-set---bot-name---header-name)). Each field is optional; a bot without an entry gets `act`.

- `"wakePolicy": "act"` (the default): wake only when the bot has something to act on. A run end (and `stalled`) goes out only once the thread has stayed in it for `settleSeconds` (default **45**), counted from the run's end, so a restart waits out only what is left and an end learned of late goes out at once (log: `hold-settle`). If the agent carries on by itself meanwhile (a delegated task's result, a background command or a pull-request update starts the next run), that end is not sent (log: `skip-moved-on` with `settling: true`) and is listed in the next wake instead. A follow-up only queued, not yet started, doesn't count: the end still goes out once the window has passed, unless the follow-up is queued behind background work the thread waits on (see *A `completed` wake waits for background work* above), when the end is listed in the next wake instead. A waiting end is kept in `notify-state.json` (`settling`) until it is recorded, so a restart or a failed delivery doesn't lose it. The same goes for an earlier run's end found behind a newer run (see *Queued follow-ups* below) once that newer run has started (`skip-moved-on` with `hidden: true`, recorded as `"outcome": "folded"`); one whose newer run hasn't started waits out the window like any other, and a `limit` stop found this way goes out at once. Questions, approvals, `limit`, `paused-low-usage`, `user-stepped-in`, `job-running`, `idle-unsettled`, `final` and unwoken wakes never wait. Only questions and approvals are re-sent while unread (`"resend": "input-only"`). A real finish so reaches the bot up to `settleSeconds` later.
- `"wakePolicy": "all"`: the behaviour before wake policies. Every run end goes out at once (`settleSeconds` 0) and every unread wake is re-sent (`"resend": "all"`).
- `"settleSeconds"`: 0 … 600 (whole seconds), overriding what the policy picks. 0 sends a run end at once.
- `"resend"`: `"input-only"` (questions and approvals), `"all"` (every wake but `user-stepped-in`) or `"off"`, overriding what the policy picks. See **Unread wakes are re-sent** below.

Whatever the policy, a run end that woke nobody on its own is listed in the thread's next wake as `foldedEnds`, oldest end first: one dropped right before its POST (`skip-moved-on`), one that settled away, a follow-up cancelled before it started (`skip-unstarted`, marked `"unstarted": true`), and a completion held for a delegated task or for background jobs that gave way to the next turn. So the bot still sees every end without a wake for each. They are kept in `notify-state.json` (`foldedEnds`, at most 10 per thread) until a wake carrying them is delivered, and dropped once the thread is settled or gone.

#### Tray icon

On Windows and macOS the watcher shows a tray (menu bar) icon while it runs, so you can see it is up. Its menu opens the setup page (`setup ui --open`) or stops the watcher (the same as `watch --stop`; the next thread command starts it again). If the icon keeps crashing, the watcher retries it three times, logs `tray-failed` and carries on without it. There is no tray on Linux, for a dry-run watcher or with `GROKBOT_DISPATCHER_WATCH_DIR` set. `watch --status` shows it as `tray: { running, pid, reason }` (`reason` says why there is none, e.g. `opted-out` or `unsupported-platform`).

To turn it off, put `{"tray": false}` in `~/.grokbot-dispatcher/settings.json` (non-secret settings, apart from `notify.json`) or set `GROKBOT_DISPATCHER_TRAY=0` for the watcher. Either applies when the watcher next starts: `watch --stop`, then `watch`.

**macOS.** The icon is a small helper, `lib/tray/tray-mac.jxa`, run with the built-in `osascript -l JavaScript` (plain JXA through the Objective-C bridge: nothing to install or compile). It is a menu bar item only, with no Dock icon. The icon is the repo's menu-bar mark (`assets/logo/mark-template.png`) when the checkout has it, else the SF Symbol `antenna.radiowaves.left.and.right`, else the text `GD`; the images are template images, so they follow the light or dark menu bar. Its menu has a status line (`Watching N threads`, or `Last error: …` while polls fail; the tooltip shows the version and the full text), **Open setup…** and **Stop watcher**. Every 2 s, also while its menu is open, it re-reads `watch.pid.json` in the data folder (it reads no other file, never `notify.json` or keys) and exits on its own once the watcher is gone: its parent process changed, the watcher's pid no longer answers `kill(pid, 0)`, or the pid file names another watcher. So a killed watcher never leaves a stray icon for more than a few seconds. `osascript -l JavaScript lib/tray/tray-mac.jxa --self-test` builds the icon and menu, prints `ready` and exits 0.

**Windows.** The icon is a small helper, `lib/tray/tray-win.ps1`, run with the built-in Windows PowerShell 5.1 (`powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File …`) and .NET Framework WinForms: nothing to install or compile. It is a notification-area icon only, with no window or taskbar button (on Windows 11 it may start in the overflow area; drag it out to keep it in view). The icon is drawn in code: a navy circle with a thin light outline, so it shows on dark and light taskbars, and a status dot, blue while watching and amber while polls fail (`lastError`). The tooltip reads `grokbot-dispatcher <version> · N threads` (plus the error, cut to the 63 characters Windows allows). Its right-click menu has a status line (`Watching N threads`, or `Last error: …`), **Open status / setup…** and **Stop watcher**. It holds a handle to the watcher process from its start and checks it every second, also while its menu is open, so a reused pid can't keep it alive; every 2 s it re-reads `watch.pid.json` in the data folder (no other file, never `notify.json` or keys). It removes its icon and exits on its own once the watcher has exited, the pid file is gone, or it names another watcher, so a killed watcher (which runs no exit handler on Windows) never leaves a stray icon for more than a few seconds. A helper that is killed can't remove its icon (Windows leaves it until the mouse passes over it), so nothing kills it in the normal case: the watcher's exit (also on `watch --stop` and a replacing start, which ask the watcher to exit) leaves it to go by itself. Only when they have to kill a watcher that didn't exit in time do they wait up to 3 s for its helper to exit before killing it. `powershell -NoProfile -ExecutionPolicy Bypass -File lib\tray\tray-win.ps1 -SelfTest` builds the icon and menu, prints `ready` and exits 0.

#### Low-usage pause: `--pause-at`

Opt-in per thread (`launch --pause-at <percent>`) or per bot (`notify pause-at --bot <name> --percent <n>`, the default for its threads launched without `--pause-at`; `--pause-at off` opts a thread out). While such a thread runs, the watcher checks the usage left on the thread's own provider instance (the same numbers as the `usage` block, at most every 30 s). When a current window drops below the threshold:

1. It sends the thread **one** short message: finish the step you are on, commit your work or note what is left, then stop. Steered into the running turn when the provider can do that without cutting off a running tool (Codex), else queued behind the turn (Claude: T3 reports that its steering interrupts the running tool, so the message waits for the turn's end and the thread then wraps up in a short turn of its own). A provider that can do neither isn't asked; the pause then starts when its turn ends. Only one per pause: it is recorded before it is sent (in `notify-state.json`, and in the bot's sent log so it is never taken for the user stepping in), and a retry reuses the same command id, which T3 applies once. Nothing is asked while a question or approval waits (a message would answer it), also on a retry; it is asked once that is resolved. Right before each message (the ask, the compaction, the resume) the watcher checks again that the pause still stands, that the user hasn't stepped in and that no new user message is still being sorted out (else it waits 10 s and looks again), and before the resume that nothing happened in the thread since the pause.
2. It **never** interrupts or stops the thread. It waits for the turn to end, however long that takes. Questions and approvals in the meantime wake the bot as usual.
3. When the turn ends `completed` (nothing pending, no delegated task out), it compacts the thread at once, while the provider's cache is warm (the same `/compact` as `grokbot-dispatcher compact`). The turn's `completed` wake and the compaction's are not sent: the pause wake stands for both.
4. When the compaction ends (or after 5 minutes, or at once if the provider can't compact), it wakes the bot with `paused-low-usage`:

```json
{
  "bot": "CoreBot", "threadId": "…", "title": "…", "projectId": "…",
  "status": "paused-low-usage", "reason": "paused-low-usage", "at": "2026-10-27T09:42:10.000Z",
  "resetAt": "2026-10-27T13:00:00.000Z", "resumeAt": "2026-10-27T13:01:00.000Z",
  "pauseAt": 15, "percentLeft": 12, "compacted": true,
  "result": { "reason": "paused-low-usage", "runId": "run:…:ordinal:6", "lastMessage": { "text": "Committed the parser fix (3f2a1c9). Left: wire the CLI flag and its tests.", "truncated": false, "chars": 74, "at": "…" }, "prUrls": [], "branch": "corebot/parser", "commit": "3f2a1c9…" },
  "usage": { "…": "as on every wake" }
}
```

   `resetAt`: when the low windows reset (the latest of them; `null` if one has no reset time). `resumeAt`: `resetAt` plus one minute. `percentLeft`: the usage left when it was asked; `pauseAt`: the threshold. `compacted`: `true`, `false` (the provider can't compact, or the compaction failed) or `"unknown"` (it hadn't ended after 5 minutes; the watcher then waits for it to end before the resume, and its end wakes nobody). A compaction that itself hits the usage limit ends the pause: the bot gets a `limit` wake instead (resumed at the reset by [`auto-resume`](#auto-resume---bot-name---thread-id---off---any-thread), on by default). A question or approval that comes up meanwhile wakes the bot at once, as usual; the pause wake follows once it is answered. A compaction that fails otherwise gets the pause wake (`compacted: false`) and then its own `failed` wake; the resume still happens. `result` is the paused turn's, so `lastMessage` is what the thread said it finished and left. Re-sent like any unread wake (under `"resend": "all"`; see [Wake policy](#wake-policy-per-bot)).
5. At `resumeAt` the watcher sends "Continue where you left off. (The usage limit has reset.)" to the thread (recorded in the bot's sent log). With no reset time known, it resumes once the usage shows the account at or above the threshold again. The bot needs no schedule of its own.

What stops a pause: the user stepping in (`user-stepped-in`, `takeover`): nothing more is sent, compacted or resumed. The thread settled, archived or deleted. A turn that ends other than `completed`: its own wake goes out as usual (a usage limit as `limit`). A follow-up (from the bot or the user) while paused cancels the resume; its end wakes the bot as usual. All threads on one account may pause together. The pause is kept in `notify-state.json` (`pauses`), so a restart carries on; `read` shows it as `pause`. `watch --dry-run` logs `pause-dry-run` and sends nothing to T3. Log lines: `pause-low-usage`, `pause-asked`, `pause-compacting`, `pause-ready`, `pause-resumed`, `pause-dropped` (with the reason).

#### Risk hint on approvals

Approval wakes (`approval.risk`) and `read`'s `waiting` approvals (`risk`) carry a coarse hint: `high`, `normal` or `low`, plus `riskReasons` (the rules that matched, at most 3). It is a hint for the bot, never a gate: grokbot-dispatcher approves nothing on its own. The text matched is the approval's prompt and title and the command line (or file) of the step it is about. Rules, in [`lib/wake/risk-hint.js`](../lib/wake/risk-hint.js); the first level that matches wins:

- `high`: force push; `git reset --hard`; `git clean -f`; discarding changes (`git checkout -- .`, `git restore .`); deleting a branch; rewriting history (`rebase`, `filter-branch`, `stash drop`); recursive or plain deletes (`rm -rf`, `del /s`, `Remove-Item -Recurse`, `rimraf`, "delete …"); wiping disks; credentials (`.env`, SSH keys, `auth.json`, `.npmrc`, tokens, passwords, API keys); auth changes (`gh auth login`, `aws configure`); piping a download to a shell, `iex`; elevation and system changes (`sudo`, `Set-ExecutionPolicy`, `reg add`, `icacls`, `chmod 777`, shutdown); killing processes; publishing (`npm publish`, `gh release create`, `gh pr merge`, `docker push`).
- `normal`: network installs (`npm install`, `npx`, `pip install`, `cargo install`, `winget install`, …); a normal `git push`; network fetches (`curl`, `Invoke-WebRequest`, `git clone/fetch/pull`); anything that matches no rule.
- `low`: a `file-read` request, or a single read-only command (`git status/diff/log/show`, `ls`, `cat`, `rg`, `Get-ChildItem`, `npm test`, `node --test`, …). Chained commands are never `low`.

**Lazy start, not at system startup.** The thread commands (`projects`, `threads`, `thread`, `read`, `launch`, `send`, `compact`, `interrupt`, `stop`, `answer`, `approve`, `model`, `settle`, `unsettle`, `archive`, `unarchive`, `rename`, `fork`, `takeover`, `handback`, `auto-resume`) check `~/.grokbot-dispatcher/watch.pid.json` (pid alive **and** heartbeat under 90 s) and, if the watcher is not running, spawn `grokbot-dispatcher watch --run` detached and hidden. One instance only (spawn lock + last writer of the pid file wins; others exit, and nothing is sent until that has settled). After a `git pull`, the next command from the same checkout replaces a watcher running old code; a watcher started from another checkout (e.g. a bot worktree) is left alone, so run `watch --stop` there if you want to switch.

- `watch` — start it if needed and print status, plus `ensure` (`started`, `pid`, `reason`: whether this call spawned a watcher).
- `watch --status` — `running`, `pid`, `heartbeatAgeSec`, `stream` (`connected` = live WebSocket), `trackedThreads`, `notified`, `lastError`, and `auth`: `{ expiresAt, renewAt, lastRenewAt, lastCheckAt, problem, lastError }` for the shared key (`problem`: `null`, `renew-failed` or `refused`; see [Key renewal](#key-renewal)), `null` until the watcher's first check. These fields are the selected backend's (`trackedThreads` and `notified` count every backend's threads); `backend` names it when it isn't `t3`. When the watcher also follows threads on another backend, `backends` has one entry per such backend with its own `stream`, `lastEventAt`, `lastPollAt`, `lastError`, `auth`, `trackedThreads` and `notified`; with only `t3` threads there is no `backends` field.
- `watch --stop` — stop it (the next command starts it again). It removes the pid file, which the watcher checks four times a second, and waits up to 2 s for it to exit by itself, so the watcher writes what it hasn't saved yet on its way out; a watcher that hasn't exited by then, or one started from code older than this check, is killed. No thread command starts a new watcher meanwhile. Replacing a watcher after a `git pull` stops it the same way before the new one starts. Prints the status as it is after the stop (`running: false`), plus `stopped`: `{ stopped, pid, wasRunning }` for the watcher it found.

All three print the same status object (`ok`, `running`, `pid`, …); only the optional `ensure` (start) and `stopped` (stop) parts differ. When the watcher logs that a bot has no webhook config (`skip-no-config`), it does so once per bot per run, not once per thread per poll. A wake held back on every pass (`skip-settled`, `skip-paused`, `skip-checking`) is logged once per thread until something changes for that thread's wake, not on every poll.
- `watch --dry-run` (with `--status` / `--stop` too) — a separate watcher with its own files in `~/.grokbot-dispatcher/watch-dry-run/`. It logs a `notify-dry-run` line with the payload for every tracked bot, webhook configured or not, and never POSTs. The payload has no `result` block, so no turn text, but it does carry the thread's title as it is and, on a `job-running` wake, the jobs' command lines (redacted as in the wake), so that log holds them too. Use it to check the watcher end to end.
- `GROKBOT_DISPATCHER_NO_WATCH=1` stops thread commands from starting the watcher on their own (they report `reason: "disabled"` internally and carry on), for wrappers such as CI or test harnesses that must not leave a background process behind. An explicit `watch` still starts it. The watcher and the setup page set it for the helper processes they spawn, so those never start a second watcher.
- `GROKBOT_DISPATCHER_WATCH_DIR=<dir>` moves the watcher's pid, lock, state and log files (not the webhook config), for running an isolated watcher. A watcher that a thread command starts lazily in such a dir is always a dry run, like `watch --dry-run`, so a test setup never POSTs to real webhooks. To run a real watcher there, start it explicitly with `watch`; replacing an outdated one keeps its mode.

**How it watches:** WebSocket `orchestration.subscribeShell` for live `thread.updated` events, plus `GET /api/orchestration/shell` (active and archived threads) on start and every 60 s (10 s while the stream is down) as a safety net. When the stream drops, the watcher polls at once to catch up and then every 10 s until the stream is back. The stream reconnects after a drop or a T3 restart. A socket that has been silent (no Pong) for 60 s is treated as dead, and so is one whose subscription sends no data within 20 s of connecting, even if it answers pings. If T3 stays unreachable for 30 minutes the watcher exits; the next command starts it again. A T3 that refuses the key doesn't count: the watcher stays, tells the bots (`auth-failing`), and picks up a renewed or fixed key on its next poll.

**Queued follow-ups:** while a run is going, T3 makes a queued follow-up the thread's latest run, so the shell never shows the earlier run ending. The watcher notices that run dropping out of view, looks up how it ended in the thread projection, and sends that state (with the run's own end time) before the queued run's. Each run's end is sent once. If a later-numbered run's state was already sent when an earlier run's end turns up, it depends on when that run ended. If it ended before the later state went out (the projection was just behind, e.g. that run's `stalled`), it is dropped (log: `hidden-end-superseded`). If it ended after (a long run that kept going while follow-ups queued behind it were cancelled, then finished), it is sent, without replacing the later run's record, so neither is sent twice. A completion is never dropped for a later run that ended without ever starting (a queued follow-up cancelled before its turn, which T3 shows as the thread's latest run, `cancelled`, with no start): that run produced no finished turn. The completion is sent, whenever it ended, and recorded over that run's state (`covers` in `notify-state.json`), so the thread's recorded state is `completed` and the cancel isn't sent again. With several such cancels it stands for the newest, whose wake would otherwise follow the completion, also one cancelled after the completion was seen. A projection lookup gives up after 60 s and is retried. This also works when the watcher first sees the thread with a follow-up already queued (e.g. after a restart), and for a run still queued behind another one: it is looked up again until it has ended. The runs still to be looked up are kept in `notify-state.json` (`hiddenRuns`), so one that ends while the watcher is stopped, when the shell no longer shows it, is still looked up and sent after a restart. So is each thread's run last seen busy as its latest (`busyRuns`): if follow-ups replace it while the watcher is stopped, its end is looked up after the restart. If the thread was settled meanwhile, that end goes out as its final wake (`"final": true`), even when the thread's latest (cancelled) state was already sent. A run looked up this way that was itself cancelled before it started (the projection shows no start) is skipped (log: `skip-unstarted`): it produced no turn, and the record of the run before it, when decided, stands for it. A question or approval in the run that is still going is not held back by this. Under the `act` [wake policy](#wake-policy-per-bot), a run end found this way waits out the bot's settle window, and is folded into the next wake (`foldedEnds`) instead of sent if a newer run has started by then.

**Dedupe and catch-up:** the last notified state per thread (`<status>:<runId>`, `approval:<requestId>`, `question:<requestId>` or `idle-unsettled:<runId>`) is kept in `~/.grokbot-dispatcher/notify-state.json` (a thread on another backend: `notify-state.<backend>.json`), so each state change sends once. On start, threads that settled while the watcher was down are notified then. States older than the watcher's very first start (`createdAt` in the state file) are only recorded, never sent, so the first run can't flood old completions, even if T3 returns a partial list at first. A corrupt state file uses its last write time as that cutoff. A bot without webhook config is skipped silently (its states are still recorded, so adding config later does not replay history).

**Delivery:** through the bot's [connector](#notifier-connectors) (`grokbot` unless its config names another). Up to 4 attempts (2 s / 5 s / 15 s back-off) on network errors, timeouts, 408/429/5xx. A transient failure is retried on the next poll, up to 3 rounds, then logged as `notify-gave-up`; a 4xx rejection (e.g. 401) is logged and not resent. One delivery per thread at a time, so an approval and the completion that follows arrive in order. A state reached during a delivery is sent after it, unless the thread has moved past it by then (see *A busy thread is never woken*).

**Unread wakes are re-sent.** If the bot hasn't run `read` on the thread since a wake was sent (counted from when the webhook call started) (for example because its link to this machine was down), the same payload is sent again with `"resend": <n>` added: 30 minutes after the wake, then every hour, at most 6 times. Which wakes, the bot's `resend` setting says ([Wake policy](#wake-policy-per-bot)): by default (`"input-only"`) only `question-pending` and `approval-pending`, since someone is blocked on them and a bot that acts through T3's own tools never runs `read`; `"all"` every wake but `user-stepped-in`; `"off"` none. Re-sending stops as soon as the bot reads the thread, a message is written in the thread after the wake (the bot's own message is a sign it has it), the thread is settled, it is paused or taken over, or it reaches a new state (which is notified as usual and starts its own count). `read` records when the bot last read each thread in `<bot>.read.json`. `user-stepped-in` wakes are not re-sent: the thread stays paused, which already stops them.

**One wake per state.** A watcher sends at most one wake per thread, run and status while it runs. If a thread comes back to a state it has already been woken for (for example a run's end again after a question on it was answered without a new run), the watcher records it as `duplicate` and logs `duplicate-wake-blocked` instead of sending it again. It is still re-sent as above while the bot has not read the thread since that wake first went out, and its re-sends keep counting from where that wake's had got to, so it still goes out at most 6 more times in all. The check covers each thread's last 32 wakes (the oldest are forgotten first, long after their run). Only a re-send (`"resend": <n>`, above) or a `final` wake repeats one. A `job-running` wake counts per cap length, and a `limit` wake is not the same as a plain `failed` one for the same run.

**Log:** `~/.grokbot-dispatcher/watch.log` (rotates at 1 MB, keeping the last five as `watch.log.1` (newest) to `watch.log.5`; bot, thread id, status, HTTP code only — no URLs, keys or turn text; error text is redacted. The exception is a dry run's `notify-dry-run` line, which carries the wake's payload: the thread's title and a `job-running` wake's job command lines, see `watch --dry-run` above).

### `notify set --bot <name> [--header <name>]`

Save a bot's routine webhook to `~/.grokbot-dispatcher/notify.json` (outside the repo, user-only ACL). Paste the **Webhook URL**, then the **Authorization header** value from the routine panel at the prompts (the key is hidden while typing). Paste what the panel copies: either the whole line (`Authorization: Bearer <key>`) or just the value (`Bearer <key>`). If the pasted text starts with the header name and a colon (matched case-insensitively against the header in use), that prefix is dropped; the rest is sent verbatim as the header value, so keep any scheme such as `Bearer `. Configs saved with the full line are fixed up when loaded. `--header` overrides the header name. URL and key are never accepted as CLI arguments. Piped input also works: first line URL, second line key. `notify set --gui --bot <name>` opens the [local setup page](#setup-ui---bot-name---open---timeout-min-local-setup-page) instead of the prompt (same as `setup ui --bot <name>`).

```powershell
.\grokbot-dispatcher.ps1 notify set --bot CoreBot
```

- `notify list` — configured bots (URL host and header name only), the user name, the `pauseAt` defaults and the `wake` settings.
- `notify user --name <name>` — the name used in "<name> stepped in".
- `notify pause-at --bot <name> (--percent <1-99> | --off)` — the bot's default [low-usage pause](#low-usage-pause---pause-at) threshold, kept as `"pauseAt": { "<bot>": <n> }` in `notify.json`. It applies to the bot's threads launched without `--pause-at` (also ones already running). `notify list` shows the defaults.
- `notify wake --bot <name> [--policy <act|all>] [--settle <seconds>] [--resend <input-only|all|off>] [--reset]` — the bot's [wake policy](#wake-policy-per-bot), kept as `"wake": { "<bot>": { "wakePolicy", "settleSeconds", "resend" } }` in `notify.json`. Fields not given are kept; `--reset` drops the bot's entry first (back to the `act` defaults). Prints the stored entry (`wake`, `null` when none) and the settings in force (`effective`). Applies on the watcher's next pass. `notify list` shows every bot's entry.
- `notify remove --bot <name>`
- `notify test --bot <name> [--thread <id>] [--dry-run]` — build the payload for the bot's newest logged thread (or `--thread`) from live T3 state, `result` and `usage` blocks included (same stall window as the watcher); `--dry-run` prints it without sending, otherwise POSTs it once.

### `setup ui [--bot <name>] [--open] [--timeout <min>]`: local setup page

A bot can't read its own webhook URL or key, and the user shouldn't paste the key into chat. `setup ui` starts a small page on this computer instead and returns at once with a one-time link for the bot to pass on:

```powershell
.\grokbot-dispatcher.ps1 setup ui --bot CoreBot
# {"ok":true,"url":"http://127.0.0.1:53817/s/<64 hex>","expiresAt":"…","pid":4242,"bot":"CoreBot","fallback":"grokbot-dispatcher notify set --bot CoreBot","opened":false}
```

The user opens the link, pastes the **Webhook URL** and the **Authorization header** (whole line or value, as for `notify set`) and presses Save. The page then shows the webhook's host and "key set ✓", never the key, and saves through the same locked, atomic write as `notify set` (the file secured before it is renamed into place). Without `--bot` the page asks for the bot's name (letters, digits, `.`, `_`, `-`). The header is `--header`, else the one the bot already uses, else `Authorization`. `expiresAt` is when the link stops working; `fallback` is the terminal command to offer if the page can't be used (another machine, no browser).

- **Server.** A hidden process (`setup ui --run`, started like `watch --run`) listening on `127.0.0.1` only, on a free port: never `localhost`, `::`, `0.0.0.0` or the LAN. It makes the link's token itself and hands `{port, token}` back to `setup ui` over its stdout pipe, so the token is never in a command line or the environment. `~/.grokbot-dispatcher/setup-ui.json` records `{pid, port, mode, startedAt, expiresAt}` (`expiresAt`: the server's latest end), never the link. Starting a new page stops the old one (one `setup ui` or `setup ui --stop` runs at a time, under `setup-ui.json.lock`); `setup ui --stop` stops it. Before killing the recorded pid, both check that the server's port still answers `GET /ping` with that pid and start time, so a pid reused by another program after the server died is never killed (a server too busy to answer, say while a save waits for `notify.json`'s lock, is asked again for up to 20 s).
- **Browser.** Opened only with `--open` (Windows `explorer.exe`, macOS `open`, Linux `xdg-open`), and never over SSH (`SSH_CONNECTION` set) or on Linux without `DISPLAY`/`WAYLAND_DISPLAY`; the output says `"opened"` and, when skipped, `"openSkipped"`.
- **Link and session.** The link (`/s/<32 random bytes, hex>`) works once, for 10 minutes. Its first use swaps it for a random session cookie (`HttpOnly; SameSite=Strict; Path=/`, kept in memory only) and answers with a page that refreshes to `/`, not a redirect: when the link is clicked in another site (the bot's chat), a redirect would count as cross-site too and the browser would leave the new cookie off it. Everything else needs that session (`/ping` aside, which only says the server's pid and start time). Browsers don't keep cookies apart by port and a plain-HTTP page can't use `Secure` or `__Host-` cookies, so another server on this computer's loopback that the user visits while the page is open would be sent the session; the page's short life (one session, closed after the save) limits that.
- **Requests.** The `Host` header must be `127.0.0.1:<port>` or `localhost:<port>`, else 421. Every POST needs `Origin` exactly `http://127.0.0.1:<port>` or `http://localhost:<port>` (none is refused), `Content-Type: application/json` and the session's CSRF token in `X-CSRF-Token` (double submit: the page copies it from a cookie), else 403. Bodies over 16 KB get 413. Every answer carries `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and `Cache-Control: no-store`. The page's script and styles are served from their own paths, with no external assets.
- **Lifetime.** The server stops about 3 s after a successful save, after 2 minutes without a request from the page (counted once the link is used; before that, the link's 10 minutes), after 30 minutes in all (`--timeout <min>`, 1-120), or after 20 requests with a bad link or no session.
- **Send test.** The **Send test** button sends one synthetic wake through the connector using the URL, key and header currently in the form, without saving. The payload has `status: "test"` and a short message identifying it as a setup-page test; the thread and project ids are clearly fake placeholders. The result is shown inline: success shows the HTTP status, a 401/403 says the key was rejected, a timeout says the URL didn't answer in 10 s, and a network error says the URL couldn't be reached. The key never appears in any result or log. Tests are rate-limited to one per 3 s per session, and a test does not reset the server's idle timer or interfere with the 3 s close after a save.
- **Status mode.** When started without `--bot` (or from the tray's "Open status / setup…"), the page shows a status view instead of the setup form. The status view shows the watcher state (running, pid, tracked threads, last error), whether the backend is reachable (its `health.ping`, with a 3 s timeout each poll; shown as `T3: reachable` for T3), and each configured bot's connector type and URL host (never the key). Each bot row has a **Set up** button that switches inline to the setup form for that bot — no new link. To set up a bot that has no webhook yet, type its name in the field at the bottom and click **Set up**. A greyed-out "Backend: T3 Code, Claude Code and Codex are supported." section appears at the bottom; there is no backend setting yet (which one a bot uses is `GROKBOT_DISPATCHER_BACKEND`, not something this page configures). The page polls `GET /api/status` every 10 s, which resets the 2-minute idle timer so the server stays up while the page is open; the 30-minute absolute limit still applies. The key never appears in any status response or log.
- **Sessions.** A read-only list below the bots, the same rows as [`sessions`](#sessions---bot-name---backend-name---json) (bot, backend, title, status, last activity), each with a **Copy** button for its `open` command (never shown as a link: the user runs it themselves). Comes from `GET /api/status`'s `sessions` array, so it refreshes with the same 10 s poll; empty, it says so instead of showing nothing.
- **Remote Control.** A checkbox, "Show Claude Code sessions at claude.ai/code", reflecting `settings.json`'s `claude.remoteControl` (off by default; `GET /api/status`'s `claudeRemoteControl`). Flipping it `POST`s `{ "on": <bool> }` to `/api/remote-control` (session, Origin and CSRF checked as `/api/save` is) and [`setClaudeRemoteControl`](../lib/state/settings.js) writes the setting; it takes effect on the *next* `launch` on the claude backend (a running session's Remote Control can't be turned on from outside — `/remote-control` in the session does that). The checkbox has no effect on another backend, and says so.
- **No key anywhere else.** The key is never written to stdout, stderr, `watch.log` or `setup-ui.json`, and every error is redacted. `watch.log` gets `setup-ui-started`, `setup-ui-session`, `setup-ui-saved` (bot and host), `setup-ui-tested`, `setup-ui-refused` and `setup-ui-closed` (with the reason).

### Notifier connectors

A connector is how a wake reaches a bot. Each bot's entry in `notify.json` may name one with `"type"`; with no `type` it is `grokbot` (the routine webhook above), so configs saved before connectors need no change. `grokbot` is the only connector for now. An entry naming a connector grokbot-dispatcher doesn't know is not used: `notify test` stops with `unknown connector type "<type>"` before reading anything from T3, `notify list` shows it with that `error`, and the watcher logs each of that bot's wakes as `notify-failed` (`permanent: true`) and records it `rejected` without resending. Other bots are not affected.

The contract ([`lib/notifiers/index.js`](../lib/notifiers/index.js)): a connector is an object with `type`, `wakeVersions` (the [wake format](#watch---status----stop---dry-run--wake-bots-when-their-threads-settle) versions it reads), `normalizeConfig(raw)` (validate the bot's entry; throw if unusable), `describe(config)` (safe fields for `notify list`, never a secret) and `deliver(wake, config)`, which makes **one** attempt and returns `{ ok: true }` or `{ ok: false, retryable, error }` (`status` too when there is one). Retries, back-off, re-sends and holds stay in the watcher: a connector never sleeps or retries. To add one, write `lib/notifiers/<type>.js` next to [`grokbot.js`](../lib/notifiers/grokbot.js), add it to the list in `index.js`, and give its setup the same rule as `notify set`: secrets only at a hidden prompt, never on the command line or in output.

### Worker backends

A backend is what runs the threads. The commands and the watcher reach it only through a worker: a backend bound to the bot's session. The built-in backends are `t3` (T3 Code, the default) `claude` ([Claude Code's background sessions](#claude-code-backend)) and [`codex`](#the-codex-backend) (Codex threads on the user's own Codex app-server daemon); `GROKBOT_DISPATCHER_BACKEND` selects another by name (unset or blank: `t3`), so no bot needs any config. An unknown name fails every command with `code: "unknown-backend"`.

**Each thread keeps its backend.** `launch` and `fork` write the backend into the thread's record in `<bot>.threads.json` (`"backend": "t3"`); a record written before that has none and is read as `t3`'s, so existing thread logs need no change. A command about a thread (`send`, `read`, `thread`, `stop`, `settle`, …) goes to the backend that runs it, not to the selected one:

1. a thread in the bot's log: the backend its record names (a backend this install doesn't have fails with `code: "unknown-backend"`);
2. a full id no bot logged: the backend that takes it for one of its own (`threads.owns`; t3: any id holding a `:`; codex: `codex-<uuid>`);
3. a short id: the selected backend and each backend the bot has threads on look it up (`threads.resolveId`, each among its own threads only), and it must match exactly one thread among them all.

Commands that name no thread (`launch`, `projects`, `threads` without `--bot`, `usage`, `auth`, `worktree`) use the selected backend.

**The watcher runs one lane per backend.** A lane is a worker, a wake engine fed only that backend's tracked threads, its poll loop, event stream and key check, and its own state file (`notify-state.json` for `t3`, `notify-state.<backend>.json` for any other). The selected backend's lane always runs, as the one watcher always did; another backend gets a lane once one of its threads is tracked (checked every 15 s), and its log lines carry `backend`. Threads on a backend this install doesn't have, or one without `events`, get no wakes (logged once: `backend-unknown`, `backend-unsupported`). Only the selected backend's lane stops the watcher when its backend stays unreachable; another lane keeps retrying.

The contract ([`lib/backend/index.js`](../lib/backend/index.js)): a backend is an object with a lower-case `name`, `connect({ bot })` (reads the bot's session once per command; t3: its token, which never leaves the backend) and one object per capability group it supports, each with every method of that group:

| Group | Methods | Used by |
|-------|---------|---------|
| `auth` | `ensure`, `renew` | `auth` (`--renew`), the watcher's hourly key check; a backend renews refused credentials itself (t3: [Key renewal](#key-renewal)) and reports `auth-required` / `auth-renew-failed` |
| `health` | `ping` | the setup page's status view (whether the backend's service is up) |
| `projects` | `list`, `add` | `projects`, `project add` |
| `threads` | `list`, `get`, `snapshot`, `resolveId`, `owns` | `threads`, `thread`, short ids, routing a thread id to its backend, `fork` |
| `turns` | `launchOptions`, `launch`, `send`, `landing`, `wait` | `launch` (and which options it needs), `send` (attachments included), `--wait` |
| `messages` | `read` | `read` |
| `requests` | `answer`, `approve` | `answer`, `approve` |
| `control` | `interrupt`, `stop`, `compact` | `interrupt`, `stop`, `compact` |
| `models` | `validate`, `instanceOf`, `set` | `launch`, `model` |
| `organize` | `settle`, `unsettle`, `archive`, `unarchive`, `rename`, `fork` | the same commands |
| `limits` | `autoResume` | `auto-resume`, and the watcher arming limit stops by default |
| `usage` | `read`, `wakeReader` | `usage`, each wake's `usage` block |
| `runs` | `ordinal` | the watcher's run ordering (folds, hidden runs, the pause); without it, T3's `…:ordinal:<n>` run ids are read |
| `worktrees` | `prepare` | `worktree`, `launch --worktree --repo-path` |
| `events` | `snapshot`, `stream`, `projection`, `messageIds`, `deliveryFor`, `message`, `pendingWork`, `worktreeSignals` | the watcher (the low-usage pause's messages too), `notify test` |

A group is all or nothing. Calling a method of a group the backend leaves out throws `The "<name>" backend does not support <group> (<group>.<method> was called)`, which the CLI reports with `code: "unsupported-capability"`. The watcher stops (logged) without `events`, and runs without the wake's `usage` block (logged once) without `usage`.

Results carry the CLI's own field names, so commands print them as they are and each backend translates from its own shapes (thread ids stay the backend's, opaque to commands). Three parts stay T3-shaped on purpose, as making them neutral would mean rewriting tested logic: `threads.snapshot` returns the backend's raw thread (`thread <id>`); `worktrees.prepare` treats a worktree as held by any T3 thread on it that isn't settled, archived or deleted; and `events` delivers T3's shell and thread-projection model, which the wake engine ([`lib/watcher/core/`](../lib/watcher/core/), [`lib/usage/pause/`](../lib/usage/pause/)) is written against. What holds a wake is neutral: `events.pendingWork(thread)` returns the work a thread of that feed handed off and still waits on, as `[{ id, kind, awaited, description? }]` (`kind`: `subagent`, `command`, `monitor` or `task`; `awaited`: its end starts the thread's next turn, so the wake waits), with no I/O; the hold, its stall window and the monitor cap are the engine's. A backend that runs Claude Code or Codex directly can leave out `worktrees` and `events` (no wakes) or emit that model; a CLI backend gets it from the shared session feed (see [CLI sessions](#cli-sessions)).

Four smaller methods keep the rest of T3 behind the contract. `health.ping({ timeoutMs })` says whether the backend's service is up, as `{ label, reachable, status?, error? }` (t3: any HTTP answer from T3's server; `error` is `timeout`, `unreachable` or `not-installed`). `turns.launchOptions()` names the `launch` options the backend needs besides `--bot`, `--model` and `--title` (`required`; t3: `project`, `instance`) and the backend's own ones it takes (`optional`; claude: `remote-control`, passed on as the spec's `remoteControl`); `launch` refuses to start without the required ones, refuses an optional one the backend doesn't name, and the backend checks their values. The [low-usage pause](#low-usage-pause---pause-at) sends its messages through `events.messageIds()` (fresh ids the pause keeps, so a retry or a restart sends the same message once), `events.deliveryFor(projection)` (how a message reaches the running turn without interrupting it: `steer`, `queue`, `none`, `idle`, or `held` while a question or approval is pending) and `events.message(threadId, { text, commandId, messageId, delivery? })` (t3: a `message.dispatch` command; no `delivery` starts a turn at once). The wake's `usage` block is built from the accounts `usage.wakeReader()` reads (t3: T3's provider caches).

To add one, write `lib/backend/<name>/backend.js` (and its modules beside it) next to [`t3/backend.js`](../lib/backend/t3/backend.js) with the groups it supports, and add it to the list in `index.js`.

### `hook --backend <name> --event <kind> [--session <id>] [--kind <kind>]`

Run by a [CLI session](#cli-sessions)'s own hook, not by a bot: it reads the hook's JSON on stdin (up to 1 MiB; a console or a stdin still open after 5 s gives none) and drops one event file in `~/.grokbot-dispatcher/hook-events/<backend>/` for the watcher. `<kind>` is `turn-ended`, `approval-requested`, `approval-resolved` (the pending approval was answered where the session runs), `prompt-submitted` or `session-ended`. From stdin it takes only the fields the hooks of both CLIs pass: `session_id` (unless `--session` is given), `prompt` (only its digest is kept), `last_assistant_message` (redacted and cut to 4,000 characters) and, for an approval, `tool_input.command` or `tool_input.file_path` (redacted, one line, 300 characters). `--kind` is the approval's kind (`command`, `file-change`, `file-read` or `other`; left out, it follows from `tool_input`). It prints `{"ok":true,"backend":"…","event":"…","sessionId":"…","queued":"<event file>"}` and never what it read; it never starts the watcher, and it exits 1 on a failure (never 2, which some CLIs take as "block this").

### CLI sessions

What every CLI backend (one whose threads are sessions of a coding CLI the user can open, watch and type in) shares, so its sessions wake the bots as T3 threads do:

- **The session registry** (`~/.grokbot-dispatcher/cli-sessions.json`, [`lib/state/session-registry.js`](../lib/state/session-registry.js)): each session a bot started, with its `threadId` (the id the bot's commands take), `bot`, `backend`, `sessionId` (the CLI's own id, the one its hooks report), `name`, `worktree`, `branch`, `open` (the CLI's own command that opens the session, e.g. `claude attach 5e550001`), `startedAt` and last known `state`: `busy`, `idle`, `waiting-approval` or `stopped`, with `stateAt`; `settledAt` / `archivedAt` once the bot settled or archived the thread (the watcher then stops tracking it, as for a T3 thread). One session is one thread. A stopped session is dropped 30 days after it stopped. A backend may keep its own bookkeeping in a record under its name (codex: `codex`).
- **Hook wake intake** ([`lib/sessions/hook-events.js`](../lib/sessions/hook-events.js)): the session's hooks run `hook`, which writes one small file per event (at most 8 KiB, 500 waiting per backend). The backend's watcher lane drains its inbox every second (its event stream), under the registry's lock, so two watchers apply events in order; a file is renamed to `.claim-<name>` when taken and deleted once its event is applied, and a claim a watcher that died left is taken again in its place (each session keeps the ids of the events it applied, so none counts twice). One drain takes a session only as far as its first event that wakes the bot (a turn's end, an approval); the rest wait for the next second, so the watcher sees every such state, however fast the session moves on (not while the user has the session: nothing wakes the bot then, so all of it is applied at once and nothing comes out after a handback). A file that is too big, not a regular file (a link is never followed), not JSON, or not a known event of a session the registry has for that backend is deleted; an event for a session not recorded yet is kept 2 minutes (a CLI's first hooks can fire before its launch has recorded it). Nothing in a file is ever used as a path, and its free text was redacted when it was written and is again when it is read.
- **The session feed** ([`lib/sessions/session-feed.js`](../lib/sessions/session-feed.js)): the backend's `events.snapshot`, `stream`, `projection` and `pendingWork`, built from the registry. Each session shows to the wake engine as a T3 thread: a turn is a run (`<threadId>:turn:<n>`), started by the first prompt or approval while none runs and ended by `turn-ended` (`completed`, with its last message as the wake's `result`; an event file's `outcome` may make it `interrupted` or `failed`) or by `session-ended` mid-turn (`interrupted`), and the projection keeps the last 20 turns, so a turn that ended unseen behind the next one still wakes the bot; a pending approval is an `approval-pending` wake (`<threadId>:approval:<n>`, with its kind, detail and risk hint), pending until a prompt, the turn's end or `approval-resolved`; a prompt not in the bot's sent log is [the user stepping in](#when-the-user-steps-in-takeover--handback---bot-name---thread-id---any-thread).
- **Step-in and takeover**: as above, and the bot never sends into a session the user has.

### Claude Code backend

`claude` runs each of a bot's threads as one of Claude Code's own **background sessions** (`claude --bg`), so every session a bot starts is one the user can see and take over with Claude Code's own commands: `claude agents` lists them (as T3's sidebar lists threads), `claude attach <id>` opens one live in a terminal (history included; `←` or Ctrl+Z leaves it running), and the user can type, answer an approval or stop it there. grokbot-dispatcher runs no session of its own and nothing headless: the CLI's background service owns the processes. Select it with `GROKBOT_DISPATCHER_BACKEND=claude`; a thread launched on it keeps it (`"backend": "claude"` in its record). Requires Claude Code's CLI (`claude`, 2.1.257 or later for `--resume … --bg`; built against **2.1.312**) signed in (`claude auth status`); `GROKBOT_DISPATCHER_CLAUDE_BIN` names the binary when `claude` on `PATH` is not it (on Windows, the native installer's `claude.exe`; an npm `claude.cmd` can't be run without a shell, so point the variable at a real executable).

**Once per repository: workspace trust.** Claude Code starts a background session only in a folder whose workspace trust was accepted, and keeps that trust per git repository (a linked worktree uses its main checkout's), so every worktree grokbot-dispatcher makes for a trusted repository works at once. From a script the trust dialog can't appear, so a launch into a repository that was never trusted fails with `code: "workspace-not-trusted"` and a `hint`: run `claude` once in that repository and choose *Yes, I trust this folder* (a first run on a new machine also walks through Claude Code's sign-in and first-run screens there). grokbot-dispatcher never accepts trust itself.

**`launch`** needs no `--project` or `--instance`. It runs, in the worktree (`--worktree --repo-path <repo>` prepares one as for T3; `--worktree --worktree-path <path> --branch <name>` takes yours) or with `--local` in the folder `--project` names (no `--branch` then):

```text
claude --bg --name <bot>-<task> --model <model> [--effort <level>] --permission-mode <mode>
       --settings <hooks> [--remote-control] -- <prompt>
```

- `--name` is the title as `<bot>-<slug>` (`CoreBot · Fix tests` → `CoreBot-fix-tests`), so `claude agents` shows which bot runs it.
- `--model` is a Claude Code alias (`haiku`, `sonnet`, `opus`, `fable`) or a full model id; `--effort` is `low`, `medium`, `high`, `xhigh` or `max`; `--instance` must be left out (or be `claude`).
- The permission mode comes from `--runtime`: `auto` (the default) and `auto-accept-edits` are `acceptEdits` (file edits in the worktree are accepted, commands and everything else ask), `approval-required` is `default` (everything asks). `full-access` is refused, `--allow-full-access` or not: a bot's session never runs in a mode that skips the prompts.
- `--settings` adds, for this session only, hooks that run this grokbot-dispatcher's `hook` command (`UserPromptSubmit` → `prompt-submitted` with the prompt, `PermissionRequest` → `approval-requested`, `Stop` and `StopFailure` → `turn-ended` with the last message, `SessionEnd` → `session-ended`), as `node <bin/grokbot-dispatcher.mjs> hook --backend claude --event <kind>` without a shell, and the data folder (`GROKBOT_DISPATCHER_HOME`) in its `env`. The user's own settings files are not touched; Claude Code saves these with the session, so a resumed session keeps them.
- The `CLAUDE*` variables inherited from a Claude Code session the bot itself runs in are dropped before `claude` is started (`CLAUDE_CONFIG_DIR` is kept).
- `--remote-control` also connects the session to Remote Control, so it shows in the Claude apps and at claude.ai/code (a claude.ai login; Claude Code asks once for consent). Off by default: a launch that doesn't pass `--remote-control` itself gets it only when the **Remote Control opt-in** is on — `settings.json`'s `claude.remoteControl` ([`lib/state/settings.js`](../lib/state/settings.js), `claudeRemoteControlEnabled`/`setClaudeRemoteControl`), turned on with the [setup page](#setup-ui---bot-name---open---timeout-min-local-setup-page)'s checkbox (there is no CLI command for it). **Verified on this Mac (Claude Code 2.1.312):** `claude --help` lists `--remote-control [name]` as a real flag (`--bg` takes it, as the existing tests already cover); `claude --bg --remote-control` in a fresh, untrusted folder reaches the same `workspace-not-trusted` failure a plain `claude --bg` does, before anything starts, so the flag doesn't change or bypass that gate. Actually registering a session at claude.ai (the link, the one-time consent) was not exercised here, since that reaches the user's real claude.ai account and can't be undone by deleting a local test session; a Remote Control session started by hand can be archived at claude.ai/code afterwards.
- `--attach` is refused: name the files in the prompt instead.

The output adds `session`: `sessionId` (the full id `--resume` takes), `id` (the short id `claude agents` shows), `name`, `open` (`claude attach <id>`, the command that opens it) and `list` (`claude agents`). The thread id is `claude-<session id>`; any command also takes the session id's first 4 or more characters (the short id works). The session's record in the [session registry](#cli-sessions) keeps `open` too.

**A follow-up (`send`)** depends on what `claude agents --json` says the session is doing:

| The session | What `send` does |
|---|---|
| running a turn, or waiting on the user (an approval, a question) | refused, `code: "session-busy"`: Claude Code can't queue a message from outside. Wait for the turn's wake (or `--wait`), or `stop` it |
| stopped (its process gone: stopped, or put away by the background service after about an hour idle) | wakes it under the same id: `claude --resume <session id> --bg -- <prompt>`, run in its worktree, with no other flag (any flag would start a copy) |
| live and idle (a turn ended, the process still up) | stops it first (`claude stop <id>`), waits for its process to be gone, then wakes it as above; the output says `restarted: true`. A terminal attached to it is closed (*Session … has exited — run `claude attach <id>` to resume it*); attaching again opens the same session |

If Claude Code starts a copy anyway (its `note: … started a copy`), the copy is stopped and removed (`claude rm`), nothing reaches the session, and `send` fails saying so. `landed` is always `started`; `--wait` returns once the session is idle, stopped or waiting on the user, with `lastAssistantMessage` and `pendingApproval` as for T3. Each prompt is recorded in the bot's sent log by its digest before it is sent (as every CLI session's is), so it is never taken for the user stepping in. Sends into one session go one after the other (a lock under `session-sends/` in the data folder), and one that waited is refused with `session-taken-over` if the user took the session meanwhile. When the CLI can't be started, exits with an error code or wakes a copy, the prompt never reached the session and its record is taken back, so a later prompt of the same text is numbered as the session numbers it; after a timeout or a CLI ended by a signal it is kept, as the prompt may have gone in. A session whose folder is gone gets nothing.

**`read`** reads the session's transcript (Claude Code's `~/.claude/projects/<folder>/<session id>.jsonl`, found by the session id only): the newest branch of the conversation (two writers or a rewind leave several; a compaction is followed back), its last 8 MiB, lines it can't parse skipped. User and assistant messages are shown as for T3 (`from`: the bot whose sent log has the prompt, else `user`, matched by the prompt as sent and numbered as the session numbered it, also when its earlier prompts of the same text are not in what was read); `--steps` adds one-line tool titles (`Bash: <command>`, redacted), never output. If no transcript can be read, the last message the hooks reported stands in (`fallback: true`). `state` is `running`, `waiting`, `completed`, `interrupted` or `idle`; `waiting` lists a pending approval with `answerable: false` and `answerIn` (the `claude attach` command); the view adds `session` (`sessionId`, `id`, `state`, `live`, `open`).

**Approvals** are the user's: the session waits (`claude agents` shows it *Needs input*), the watcher sends the usual `approval-pending` wake (kind, the command or file, risk hint), and the user answers in the attached session. `answer` and `approve` fail with `unsupported-capability`.

**`stop`** is `claude stop <id>` (the conversation is kept; the next `send` resumes it). `interrupt` does the same, as Claude Code has no documented way to interrupt a turn from outside, and says so in a `note`. **`compact`** sends `/compact` the way a follow-up goes (refused while a turn runs); with `--wait` it waits for the compaction to show in the transcript (`compacted`, `compactedAt`).

**`settle`, `unsettle`, `archive`, `unarchive`** are marks in the session registry: a settled or archived session's thread is not tracked by the watcher and its worktree may be reused (an unsettled session holds its worktree, whatever its state). `rename`, `fork` and `model` fail with `unsupported-capability`: Claude Code has no command for them from outside (`/rename` and `/model` in the session do it), and a flag on a resume starts a copy.

**The watcher** gets the sessions' turns from their hook events (see [CLI sessions](#cli-sessions)), and every 15 s compares the registry with `claude agents --json` for what the hooks don't report: Claude Code runs no `Stop` hook when the user interrupts a turn (Esc), and a session's process can end without its `SessionEnd` hook. A session the registry shows working whose process is idle gets a `turn-ended` event (its last message from the transcript, only if that turn wrote one), and one whose process is gone a `session-ended` one, both through the hook inbox; nothing is written while the inbox holds events, within 20 s of the session's last change, or for a session that changed while `claude agents` was being asked (the listing may be older than its hooks) (log: `session-reconciled`). The stall check leaves Claude Code's own processes in the worktree (the session, and the `caffeinate` it runs on macOS) out.

**Usage is unknown.** No documented source gives a background session's account usage (no `stream-json` in `--bg`; the transcript has only the session's cost), so the backend has no `usage` or `limits` group: wakes carry no `usage` block, the [low-usage pause](#low-usage-pause---pause-at) is off, a usage-limit stop is not resumed by grokbot-dispatcher (Claude Code's own `autoContinueAtUsageLimit` setting may), and `usage` fails with `unsupported-capability`.

**Known limits:** the agent view is a Claude Code research preview; background sessions stop when the machine shuts down (their conversations are kept); a prompt Claude Code submits by itself (a background subagent reporting back, a scheduled `/loop`, a message from another session) runs the `UserPromptSubmit` hook too and so reads as the user stepping in; a `send` into a live, idle session restarts its process (an attached terminal is closed); `read`'s `from` can name the wrong author for a prompt whose exact text was sent more than once when the user rewound one of them away, or when the transcript is over 8 MiB and its newest prompt's hook is not applied yet (the session's step-in check is not affected).

### The `codex` backend

Codex threads on the user's own **Codex app-server daemon** (`codex app-server daemon`, one per Codex home, shared by every client), driven over its JSON-RPC control socket ([`lib/backend/codex/`](../lib/backend/codex/)). Nothing runs hidden: every thread a bot starts is a normal Codex thread the user can list, open live next to the bot, read and take over with Codex's own CLI, and the bot never uses a run supervisor of its own. Select it with `GROKBOT_DISPATCHER_BACKEND=codex` for `launch` (a thread's later commands go to its backend by themselves).

**Needs:** the Codex CLI (`codex` on `PATH`, or `GROKBOT_DISPATCHER_CODEX_BIN` naming the binary; run without a shell), signed in (`codex login`; `auth` checks it with `account/read` and fails with `auth-required` when it isn't), and macOS or Linux: the daemon's socket is a Unix domain socket, which Node can't open on Windows, so there every command that talks to the daemon fails at once with `code: "codex-unsupported-platform"`. The daemon is started when it isn't running (`codex app-server daemon start`, by any command and by the watcher while it has a Codex session to follow; never just for a wake's usage or the setup page's ping). `CODEX_HOME` is honoured as the `codex` CLI honours it: the socket is `<CODEX_HOME>/app-server-control/app-server-control.sock` (default `~/.codex`).

**Launch:** `launch --bot <name> --model <id> --title <text> (--prompt <text> | --prompt-file <path>) --worktree (--repo-path <repo> | --worktree-path <path> --branch <name>) [--effort <id>] [--wait]`. No `--project` or `--instance` (`--instance` other than `codex` is ignored with a warning); `--local` fails (a thread runs in a worktree), and so does `--runtime full-access` even with `--allow-full-access`. The model and effort are checked against the daemon's catalog (`model/list`). It sends `thread/start` with the worktree as `cwd`, the model, approval policy `on-request` and the `workspace-write` sandbox (set per thread and per turn: a client's own config doesn't reach the daemon), names the thread after the title (`thread/name/set`, so Codex's own lists show it), records the session, and starts the first turn. The thread id is `codex-<Codex thread id>`; a short id is the start of the Codex id. The output's `session.open` (also in `threads --bot`, `read` and the registry) is the command the user runs to watch it live: `cd <worktree> && codex resume --remote unix:// <Codex thread id>`.

**Safe defaults:** every turn the bot starts carries the `workspace-write` sandbox with no network and approvals `on-request`; never `danger-full-access` or approval `never`. Anything outside the sandbox asks for approval, and the bot gets the usual `approval-pending` wake. **Commits ask for approval.** Codex keeps a writable root's `.git` read-only, and for a linked worktree also the git folder its `.git` file points at (`.git/worktrees/<name>`), so `git commit` in the sandbox fails and the agent asks to run it outside: the bot gets the usual `approval-pending` wake (detail: the command) and the user approves it in the session, or the bot does with `approve`. No git folder is made writable for the agent: a writable `.git/worktrees/<name>` lets it rewrite that worktree's `commondir` or `config.worktree`, which git trusts the next time it runs there outside the sandbox (the watcher's own `git status` included), so it could pick a command git then runs (`core.fsmonitor`, a hooks path).

**Follow-ups and control:** `send` starts a turn (`turn/start`), or while one runs steers the message into it (`turn/steer`; `landed: "steered"`); `--wait` waits for the daemon to say the turn ended or asks for an approval, then reports the turn as the watcher recorded it (its run id is the watcher's, so the watcher doesn't wake the bot for it again). Each prompt's `clientUserMessageId` is the bot's sent-prompt id, recorded in its sent log before it goes. `interrupt` interrupts the running turn (`turn/interrupt`); `stop` interrupts it and lets the daemon unload the thread, and the watcher stops following it until the bot sends into it again (the thread stays: `codex resume` opens it). `compact` is Codex's own `thread/compact/start` (refused while a turn runs). `approve --decision accept|acceptForSession|decline|cancel` answers the pending approval (the daemon asks every client, this one included); `answer` fails (a Codex question is answered in the session: open it). `model` changes the model and effort for the thread's next turns. `read` lists the thread's recent turns (`thread/turns/list`; `--all`: up to 50), tells the bot's prompts from the user's by client id, redacts secrets, and falls back to the last message if the turns can't be read; Codex keeps commands in its own history only partly, so `--steps` shows what it kept. Not supported (`unsupported-capability`): `projects`, `project add`, `settle`, `archive`, `rename`, `fork` and `auto-resume`.

**The watcher:** the codex lane's stream is a live one. One connection to the daemon subscribes to every Codex session that isn't stopped (`thread/resume`, which also asks again an approval still pending), reads each one's turns back to the last one it reported (10 a page, at most 5 pages) to catch up, handling what the daemon sent meanwhile only after that, and turns what the daemon reports into the shared [session feed](#cli-sessions)'s events: a user message is `prompt-submitted` (with its text when its client id is the bot's or missing, without it when it is another client's, so that is the user stepping in), a turn's end is `turn-ended` with its status and last agent message, an approval or question the daemon asks is `approval-requested` and its `serverRequest/resolved` is `approval-resolved`. The watcher never answers an approval. Each one is reported once (each session keeps the keys it reported), so a replayed approval or a catch-up after a reconnect wakes nobody again. Notifications about any other thread, such as Codex's own title-generation thread, are dropped. The connection is checked every 30 s and reopened after a drop (2 s, doubling to 60 s); while it is down the lane counts as disconnected and polls fast. The account's limits the daemon pushes after each turn (`account/rateLimits/updated`) are kept for the wake's `usage` block, so a wake doesn't wait on a read.

**Usage:** `usage` reads `account/rateLimits/read`: one account, instance `codex`, with a window per limit (`primary` as `5h`, `secondary` as `7d`). Every wake of a Codex thread carries the same numbers in its `usage` block, its `self` the `codex` instance.

### `usage`

Reads each `~/.t3/caches/<instanceId>.json` and summarizes `usageLimits` per account. Reports which **Codex** account has the highest minimum remaining % across windows. With the [`codex` backend](#the-codex-backend) selected, it reads the Codex account's limits from the daemon instead. Every wake carries the same numbers in its `usage` block (see **Usage left** under `watch`).

```powershell
.\grokbot-dispatcher.ps1 usage
```

## Source layout

Where the code lives, for anyone changing it. The rules it is held to are in [standards.md](standards.md). A moved module leaves nothing behind at its old path (`test/backends.test.js` checks), so look for a module by the paths below.

| Path | What it holds |
|------|---------------|
| `bin/grokbot-dispatcher.mjs` | The entry point: parse the arguments, run the command, print one JSON object (`printJson`, `fail`). |
| [`lib/cli/`](../lib/cli/) | `parse-args.js` (argv), `help.js` (`commandHelp()`), `output.js` (`printJson`, `fail`, `KNOWN_ERROR_CODES`), `helpers.js`, `flag-values.js` and `thread-access.js` (the `--any-thread` check, and `assertBotMaySendInto`: nothing goes into a CLI session the user has). |
| [`lib/cli/commands/`](../lib/cli/commands/) | One module per command or command group (`send.js`, `launch.js`, `watch.js`, `notify.js`, `setup.js`, `worktree.js`, `auto-resume.js`, `takeover.js`, …), wired up in `index.js`. |
| [`lib/backend/`](../lib/backend/) | `index.js`: the backend contract, the capability groups, `openWorker` and `openThreadWorker` (a thread id to the worker of its backend; see [Worker backends](#worker-backends)); `default.js`: the default backend's name and `recordBackend` (a thread record's backend, `t3` for one that names none). |
| [`lib/backend/codex/`](../lib/backend/codex/) | The [`codex` backend](#the-codex-backend): `backend.js` (the adapter), `ws-socket.js` (a WebSocket client over the daemon's Unix socket), `rpc.js` (JSON-RPC on it), `daemon.js` (the socket, starting the daemon, the Windows check, the open command), `sandbox.js` (the per-turn sandbox and approval policy), `session-ops.js` (launch, send, wait, interrupt, stop, compact, approve, model), `feed.js` (daemon notifications as session-feed events), `live.js` (the lane's live stream), `read.js` (the `read` view), `usage.js` (rate limits for `usage` and the wake) and `ids.js` (`codex-<uuid>` thread ids, short ids). |
| [`lib/backend/t3/`](../lib/backend/t3/) | The T3 Code backend, where all T3 protocol code lives: `backend.js` (the adapter), `client.js` and `ws-rpc.js` (HTTP and WebSocket RPC), `shell-stream.js` (the watcher's live feed, `orchestration.subscribeShell`), `orchestration-constants.js` (the protocol's method names), `token-pick.js`, `auth.js`, `renew.js` (key expiry, renewal and revoke), `key-use.js` (whether T3 accepted the key earlier in a call, so a refused call is retried only when that is safe), `cli-launch.js` (T3 CLI spawner, no shell), `config.js` and `manifest.js` (session, key, models), `launch.js`, `attachments.js`, `send-landing.js`, `pending-work.js` (what a thread still waits on, for `events.pendingWork`), `worktree-busy.js` (which T3 threads hold a worktree), `project-add.js`, `usage.js` (the provider caches: the `usage` command and the wake's usage accounts), `limits.js` (usage-limit stops and T3's auto-resume), `pause-messages.js` (the low-usage pause's messages as T3 commands), `health.js` (the setup page's ping), and the thread modules (`thread-id.js`, `thread-read.js`, `thread-manage.js`, `thread-control.js`, `thread-compact.js`, `thread-wait.js`). |
| [`lib/backend/claude/`](../lib/backend/claude/) | The [Claude Code backend](#claude-code-backend): `backend.js` (the adapter), `cli.js` (running `claude` without a shell, the inherited `CLAUDE*` variables dropped, its `--bg` output), `agents.js` (`claude agents --json`), `settings.js` (the per-session hooks), `control.js` (launch, follow-up, stop, compact, `--wait`), `transcript.js` (the session's transcript, newest branch), `read-view.js` (the `read` view), `sessions.js` (its threads in the session registry: ids, summaries, settle, held worktrees) and `reconcile.js` (the watcher's stream: the shared session feed plus `claude agents` for what the hooks miss). |
| [`lib/watcher/`](../lib/watcher/) | The watcher process: `runtime.js` (`watch --run`: pid file, status, tray, one lane per backend), `lane.js` (one backend's lane: its core, state file, poll loop, stream and key check; `createLaneSet` decides which backends get one), `poll-loop.js` (the lane's poll loop: slow while the backend's stream is live, fast while it is down), `supervisor.js` (pid record, lazy start, replacing outdated code, stop, the tray helper), `auth-keeper.js` (the hourly key check, `status.auth` and the `auth-failing` wake) and `logger.js` (`watch.log` and its rotation). |
| [`lib/watcher/core/`](../lib/watcher/core/) | The wake engine, composed in `index.js` from `planning.js` (what state a thread is in: `deriveNotifyState`, stall and hold rules), `snapshot.js` (shell and stream reconciliation, runs hidden from the shell), `delivery.js` (in-flight and queued wakes, the single-wake check, recording), `resends.js`, `settle.js` (the settle window of the [wake policy](#wake-policy-per-bot)), `folds.js` (`foldedEnds`), `holds-tasks.js` (completions held for pending work: delegated tasks, awaited commands, watches), `holds-jobs.js` (completions held for background jobs), `finals.js` (the final wake after a restart, unwoken stalls), `step-in.js` (`user-stepped-in`), `limit-arms.js` (arming limit stops for T3's auto-resume), `wake-blocks.js` (the `result`, `usage` and `approval` blocks), `runs.js` and `constants.js`. |
| [`lib/state/`](../lib/state/) | All persistent state stores: `notify-state-store.js` (reading and writing each backend's `notify-state.json`, listing tracked threads with their backend), `sent-log.js` (per-bot sent log), `thread-log.js` (per-bot thread registry), `auto-resume-store.js` (auto-resume opt-outs), `takeover-store.js` (`readTakeovers`, `updateTakeover`, `takeoverState`, `HELD_STATES`), `worktree-claims.js`, `worktree-options.js`, `settings.js` (non-secret settings including the tray flag and the claude backend's Remote Control opt-in, `claude.remoteControl`: `readSettings`, `claudeRemoteControlEnabled`, `setClaudeRemoteControl`), `notify-config.js` (webhook config, pause-at defaults, wake settings), `read-state-store.js` (per-bot read positions: `readReadState`, `saveReadCursor`, `lastReadAt`), `setup-ui-store.js` (setup-ui record: `readSetupUiRecord`, `writeSetupUiRecord`, `removeSetupUiRecord`), `session-registry.js` (the [CLI sessions](#cli-sessions) the bots started: `recordSession`, `listSessions`, `findSession`, `updateSessions`). T3-specific token file lives at `lib/backend/t3/token-file.js`. |
| `lib/json-store.js`, `lib/paths.js`, `lib/process-util.js`, `lib/timeouts.js`, `lib/env.js`, `lib/redact.js`, `lib/secret-file.js` | The shared helpers, which every layer may use (none of them imports the CLI): `readJsonSafe`, `writeJsonAtomic`, `updateJsonFile` and the file locks (`withFileLock`, and `withFileLockAsync` for a slow async step); every data-folder path; `isPidAlive` and `killProcessTree` (a timed-out child and everything it started: `taskkill /T /F` on Windows, SIGTERM then SIGKILL to its process group elsewhere); `withTimeout`; `envName` and `envValue` (the `GROKBOT_DISPATCHER_` variables); `redactSecrets` and `redactStrict`; `secureSecretFile` (a key file readable by the user only). |
| [`lib/wake/`](../lib/wake/) | The wake, whatever backend made it: `statuses.js` (statuses, `wakeReason`, the busy-run check, limit-stop facts), `format.js` (the [wake format](#watch---status----stop---dry-run--wake-bots-when-their-threads-settle) version 1), `policy.js` (the per-bot [wake policy](#wake-policy-per-bot)), `result.js` (the `result` block), `usage.js` (the `usage` block and its cache, over the accounts the backend reads) and `risk-hint.js` ([approval risk](#risk-hint-on-approvals)). |
| [`lib/usage/`](../lib/usage/) | [`pause/`](../lib/usage/pause/) is the [low-usage pause](#low-usage-pause---pause-at): `controller.js`, `policy.js`, `schedulers.js` and `actions.js` (it sends through the backend's `events.messageIds`, `deliveryFor` and `message`). |
| [`lib/worktree/`](../lib/worktree/) | Bot worktrees: `command.js` (the `worktree` command), `plan.js` (reuse or create), `git-runner.js`, `paths.js` (naming and path comparison), `local-branch.js` (landing on the requested branch in a project checkout) and `prepared.js` (the retry hint after a launch error). [`jobs/`](../lib/worktree/jobs/) finds the background jobs of a worktree: `index.js` (records and samples, any platform) and the Windows-only `list-processes-win.js`, `exit-watch-win.js` and `powershell-win.js`. |
| [`lib/notifiers/`](../lib/notifiers/) | The [notifier connectors](#notifier-connectors): `index.js` and `grokbot.js`. `lib/notify-send.js` delivers one wake through one (with the short retries). `lib/attachment-files.js`, `lib/thread-title.js` and `lib/thread-attention.js` (`plan-ready`, `asked-you`) are small backend-neutral helpers. |
| [`lib/sessions/`](../lib/sessions/) | What every CLI backend shares ([CLI sessions](#cli-sessions)): `hook-events.js` (the hook event files: `writeHookEvent`, `claimHookEvents`, `promptDigest`, `TURN_OUTCOMES`) and `session-feed.js` (the sessions as the watcher's feed: `sessionEvents`, `ingestHookEvents`, `createSessionStream`, `sessionRunOrdinal`, and `nextSentPromptId`, the sent-log id of a prompt a backend sends into a session). `overview.js` is backend-neutral, not CLI-backend-only: `listSessionOverview`, every bot-run thread or session across every backend (the [`sessions`](#sessions---bot-name---backend-name---json) command and the setup page's Sessions section), from each backend's `events.snapshot()` and `threads.list()` through [`lib/backend/index.js`](../lib/backend/index.js). |
| [`lib/setup-ui/`](../lib/setup-ui/), [`lib/tray/`](../lib/tray/) | The [local setup page](#setup-ui---bot-name---open---timeout-min-local-setup-page) and the [tray icon](#tray-icon) helper. |

## Tests

```bash
npm test
```

Unit tests cover notify state/dedupe/catch-up (questions, idle-unsettled, settled threads, the completed wake held for a delegated task, an awaited background command or a pull-request watch (and its cap), a follow-up stopped unstarted while that work is out, the `stalled` wake after the stall window and its config, catch-up after a restart, the completed wake held for background jobs and which processes count, the `job-running` cap and its config, the `stalled` wake for a turn left without one, the final wake after a restart (also one right after the previous watcher's wake went out), one wake per state per watcher run, and the wake's `result` block: run-scoped message, truncation, byte cap, redaction, PR URLs, commit lookup, a failed lookup), the wake's `usage` block (fields, expired windows, size caps, no secrets copied, the 30 s cache, the timeout and a failed read), the low-usage pause (threshold settings, asking once and never again for the run, waiting hours without interrupting or stopping anything, no ask while an approval waits, compaction, the `paused-low-usage` wake standing for the turn's and the compaction's ends, steer vs queue, resume at the reset, takeover and follow-ups cancelling it, a limit mid-pause, dry run, restart), `limit` wakes and `auto-resume` (armed by default before the wake, once per run, the opt-out kept for later limit stops and one landing while an arm is on its way, the cases left alone, retries; a limit stop found by the hidden-run lookup), the risk hint rules and the approval block, `plan-ready` and `asked-you`, `send`'s `landed`, takeover detection (answers vs stepping in, pause across restart, handback), CLI sessions against a fake CLI backend in a real watcher lane (a wake for each hook event, a turn's outcome and an approval resolved elsewhere, a stray prompt as stepping in, no sends while the user has the session, a handback that sends nothing, the registry, and broken, oversized, linked, unknown and path-like event files dropped safely), the `codex` backend against a stand-in daemon on a real Unix socket fed with messages recorded from Codex 0.165.0 (the JSON-RPC client, the size cap, starting the daemon only when its socket is missing and never on Windows, the per-turn sandbox, the feed's events for the bot's and the user's prompts, an approval and an interrupted turn, each reported once, a real watcher lane waking once for a turn, an approval asked twice and the user typing in `codex resume --remote`, the catch-up after a reconnect, the `read` view and usage, and `launch`, `send`, `interrupt`, `read`, `usage` and `threads` through the CLI with safe settings and nothing sent while the user has the session), webhook config parsing and delivery retries, the local setup page (one-time link, session cookie, Host/Origin/CSRF/content-type checks, the body limit, save, link expiry, idle and absolute timeouts, the bad-request limit, a launcher that never passes the token in argv or env, and a whole run with a known key that appears in no answer, output, record or log), the notifier contract (one attempt per call, retries in the watcher, wake versions), the default `grokbot` connector and its unchanged request, an unknown connector type, the backend contract (whole capability groups, one session read per command), key renewal (decoding a key's expiry, renewing ahead of expiry and on a refusal, one mint for many refusals in a process and across two processes against a fake T3 CLI, verify before store, revoking only the replaced session after the grace period, the back-off, no key in any error, result or record, a command that renews and retries through the CLI, `auth-renew-failed` on stdout), the async file lock (waiting without blocking, a dead holder, a holder that keeps its lock fresh), the watcher's key check and `auth-failing` wake, the default `t3` backend (against a fake T3, in process and through the CLI with unchanged output), an unsupported capability and an unknown backend, the backend each thread keeps (old records read as `t3`, thread ids routed to their backend against a fake second backend, `launch` and `fork` recording it, and one watcher lane per backend fed only its own threads, with its own state file), that nothing outside `lib/backend/t3/` loads the t3 backend except the module that registers backends, `launch` with a backend that needs no project or instance, the Claude Code backend against what Claude Code 2.1.312 really printed and wrote (`test/fixtures/claude-2.1.312/`: `claude agents --json`, `--bg` output, hook inputs and a transcript with a compaction and two branches): the transcript's newest branch, tail cap, junk lines and redaction, the hooks it installs, the launch flags (safe permission modes only, no `--session-id`, Remote Control only when asked), a refused untrusted folder, each follow-up route (refused while busy or waiting, a stopped session woken under its id with no other flag, a live idle one stopped first, a copy removed), `stop`, `--wait`, `read`, reconciling with `claude agents`, ids, models and held worktrees, the recorded hook inputs through the `hook` command into a real watcher lane (a wake for each turn's end and the approval, `user-stepped-in` for the typed prompt), and, on macOS and Linux, the CLI against a fake `claude` binary (no inherited `CLAUDE*` variable reaches it; T3's launch refuses `--remote-control`), the tray supervisor (against a fake helper: its actions, retries, skip rules and the `watch --status` field), stopping and replacing the watcher against a stand-in watcher process (it exits by itself and writes its pending state; one that doesn't answer is killed), on macOS the tray helper against real processes (its self-test, and that it exits within 5 s of its watcher being killed, both a stand-in watcher and one that started it through the supervisor), argv parsing (including a repeated `--attach`), launch payload shape, attachment checks, limits and the upload/claim flow against a fake T3 (a refused file means no turn), manifest validation, thread compact guards, the `read` view and read positions, every thread-management payload and the answer/approval split, and worktree safety/planning with **mocked** HTTP (no live T3). On Windows, the process scan (working directory included) and the exit watcher (exit code) also run against a real child process. Squash-merge detection, `--skip-lfs` and the base/branch policy (`worktree --branch`/`--base`, resume, `launch --local --branch`) also run against **real** temporary git repos (the LFS test needs `git lfs` and is skipped without it). The stale keep-alive retry runs against a real server in another process while the event loop is blocked, and a failed `launch --worktree --repo-path` and its retry run end to end against a fake T3 and a real repo.


## Verified vs inferred (no live T3 in CI)

| Area | Status |
|------|--------|
| `GET /api/orchestration/shell`, `GET /api/orchestration/threads/:id` | **Verified** against `pingdotgg/t3code` `packages/contracts/src/environmentHttp.ts` |
| `POST /api/auth/websocket-ticket` + `ws` `orchestration.launchThread` frame | **Verified** against attached `t3-launch.mjs` and `OrchestrationV2ThreadLaunchInput` in `orchestrationV2.ts` |
| `orchestration.dispatchCommand` (`message.dispatch`, `run.interrupt`, `provider-session.detach`) + `orchestration.getThreadProjection` | **Verified** against `pingdotgg/t3code` @ `d5b7095a097101ace362fa88003fff4c6f44200b` (`packages/contracts/src/orchestrationV2.ts`, `packages/client-runtime/src/operations/commands.ts`) |
| `compact` via `message.dispatch` text `/compact` → adapter `compactThread` (no `OrchestrationV2Command` compact type) | **Verified** against `RunExecutionService.ts`, `ClaudeAdapterV2.ts`, `CodexAdapterV2.ts` @ `81493efb` |
| `runtimeMode` default `auto`, refuse `full-access` without flag | **Enforced** per skill + `DEFAULT_RUNTIME_MODE` in contracts |
| Provider cache paths `~/.t3/caches/<instanceId>.json` | **Verified** in `providerStatusCache.ts` |
| `orchestration.subscribeShell` stream + `OrchestrationV2ThreadShell` fields (`status`, `latestRunId`, `pendingRuntimeRequest`) | **Verified** against `packages/contracts/src/orchestrationV2.ts` @ `81493efb` and tag `v0.1.0` |
| `thread.settle` / `unsettle` / `archive` / `unarchive` / `fork` / `metadata.update` / `model-selection.set`, `runtime-request.respond` (`answers` / `decision`), settled = `settledAt` or `settledOverride: "settled"` | **Verified** against the T3 v0.1.0 desktop bundle on this machine (web client `EnvironmentCommands`, server dispatch) and **tested live** |
| `attachments.createUploadUrl` + signed `POST /api/attachments/upload/<token>` + pending ids claimed on `message.dispatch` / `launchThread` (limits: 10 MiB image, 80 MiB images total, 50 MiB file, 100 per message) | **Verified** against the T3 v0.1.x desktop server bundle on this machine (web client upload code, `AttachmentUpload`, `AttachmentClaims`) and **tested live** |
| Usage-limit stops (`failed` + `lastErrorClass: "usage_limit"` + `usageLimitResetAt`; `error` turn item `failure: { class, code, message, resetAt }`), native resume (`thread.metadata.update` `limitRecovery: { runId, resetAt, autoResume }`, UsageLimitRecoveryWorker sending "Continue where you left off." with `creationSource: "server"`), `hasActionableProposedPlan`, `queueHeld` | **Verified** against the T3 desktop server bundle on this machine and its state database (real `usage_limit` failures from Claude and Codex threads) |
| `npx t3 auth session issue` flags (`--json`: `{ sessionId, token, expiresAt, … }`), `auth session revoke <session-id>`, `GET /api/auth/session` (`{ authenticated, expiresAt }`), `POST /api/auth/clients/revoke { sessionId }`, key claims (`base64url(JSON{ sid, iat, exp })`, ms) | **Verified** against the T3 v0.1.3 runtime on this machine (CLI and HTTP API definitions); no key was issued |
| macOS tray helper: icon, menu (`Open setup…`, `Stop watcher`), status line refresh, exit on a replaced or killed watcher | **Tested by hand** on macOS 27 (menu clicked through System Events, against a stand-in watcher running the real supervisor); CI runs only its self-test and the exit-on-killed-watcher tests, since a runner may not render a status item |
| Windows tray helper: icon on dark and light taskbars, tooltip, menu (`Open status / setup…`, `Stop watcher`), Windows 11 overflow area | **CI only** (Windows runner): its self-test, the exit on a killed watcher (direct and through the real supervisor) and on a removed or replaced pid file. The icon and menu are **not yet checked by hand** |
| WebSocket success on a real Windows T3 desktop | **Not tested here** — run `auth` + `launch` once on your machine |
| Claude Code backend, end to end: `launch` into a worktree grokbot-dispatcher prepared, the session listed by `claude agents` throughout, `completed` and `approval-pending` wakes through the watcher, `send` into a stopped and into a live idle session (same id), `--wait`, `read`, the user approving and typing in `claude attach` (`user-stepped-in`), `takeover` / `handback` (nothing sent, nothing replayed), `stop`, `compact --wait`, `settle`, a turn interrupted with Esc ended by the `claude agents` check | **Tested live** on macOS with Claude Code 2.1.312 (`haiku`), in a temporary repository and linked worktrees |
| Workspace trust per repository (a new linked worktree of a trusted repository needs none), `Workspace not trusted` from a script, `--bg` ignoring `--session-id`, hooks and `env` from `--settings` in a background session, `--resume <id> --bg` waking a stopped session under its id with its saved options, a copy when the process still runs, `claude stop` closing an attached terminal | **Tested live** (macOS, 2.1.312); trust keyed on the main checkout's root also per Claude Code's permissions docs |
| `--remote-control` with `--bg`: the flag itself, and that it doesn't change the trust gate | **Verified** (`claude --help` lists `--remote-control [name]`; `claude --bg --remote-control` in a fresh untrusted folder hit `workspace-not-trusted` the same as a plain `claude --bg`, before a session started) |
| `--remote-control` actually registering a session at claude.ai (the link, the one-time consent), first-run onboarding on a machine where Claude Code never ran | **From docs and the earlier research** (Remote Control needs a claude.ai login and asks once for consent; not run here, as it registers a session at claude.ai and can't be undone by deleting a local test session). Onboarding could not be shown on this account: its background service already ran, and a fresh one needs the interactive `claude` run that workspace trust needs anyway |
| The Claude Code backend on Windows (`claude.exe` from the native installer, hooks run as `node.exe <bin> hook …`, `CLAUDE_CONFIG_DIR`, the command-line length limit on the prompt) | **Not tested** (written for it from Claude Code's docs; the worktree stall check is off on Windows) |
| `codex` backend: daemon start and its socket path (`codex app-server daemon start` JSON), JSON-RPC over the WebSocket on the Unix socket, `thread/start` / `turn/start` / `turn/steer` / `turn/interrupt` / `thread/turns/list` / `thread/compact/start` / `account/rateLimits/read` / `model/list`, `clientUserMessageId` kept as the user message's `clientId`, a turn outliving the connection that started it, the pending approval asked again on `thread/resume`, Codex's ephemeral title thread | **Tested live** with Codex CLI 0.165.0 on macOS (model `gpt-6-luna`); protocol shapes from `codex app-server generate-ts` |
| `codex` backend end to end: launch, `send` (start and steer), `--wait`, `read`, `interrupt`, `stop` and a send after it, `approve --decision decline`, `usage` and the wakes (`completed` with `result` and `usage`, `approval-pending`, `interrupted`, `user-stepped-in`) through a real watcher; the user joining with the `open` command (`codex resume --remote unix://`), seeing the history and the pending approval, declining it there and typing (stepping in); takeover and handback; a commit from a linked worktree refused in the sandbox (`index.lock` in `.git/worktrees/<name>`), and an escalation asked for as an approval (for a network command; a commit's escalation wasn't run) | **Tested live** on macOS against the real daemon |
| `codex` backend on Windows | **Not tested** (no Windows machine available): it refuses at once with `codex-unsupported-platform`, as Node opens no Unix socket there. `compact` and `model` against the real daemon, and an approval of a file change, were not run live |

