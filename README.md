<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo/logo-wordmark-dark.svg" width="420">
  <img src="assets/logo/logo-wordmark.svg" alt="grokbot-dispatcher" width="420">
</picture>

<br>

**Let your Grok Bot hand coding work to worker agents on your computer — T3 Code, Claude Code or Codex — and get woken the moment one needs it.**

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-339933.svg?logo=node.js&logoColor=white)](package.json)
[![Backend: T3 Code](https://img.shields.io/badge/backend-T3%20Code-555.svg)](https://github.com/pingdotgg/t3code)

</div>

> grokbot-dispatcher is a community project, not affiliated with xAI or T3.

## Contents

- [Why I built this](#why-i-built-this)
- [How it works](#how-it-works)
- [Features](#features)
- [Backends](#backends)
- [Install](#install)
- [Quick example](#quick-example)
- [Reference, contributing and license](#reference-contributing-and-license)

## Why I built this

Working with agents has turned me into more of a product owner. I use Grok Bot as my team of leads, and they delegate the actual coding to worker agents. I built this so my leads can hand work to worker agents on my computer, keep track of every thread or session, and get woken up the moment one finishes, gets stuck or needs an answer, without me relaying messages between them. I never wanted a hidden run of my own in the way: every worker runs where its own CLI already shows it, so I can always watch, read or take over.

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
- Work in the project folder (optionally on a branch) or in a worktree of the bot's own. Free worktrees are reused only when they are clean, merged (squash merges included) and no thread holds them. Nothing is ever force-cleaned, reset or discarded: a `--branch` that already exists is used as it is (a branch only on `origin` is tracked, as for a PR) and only ever fast-forwarded, in a clean tree, to `--base` or `origin/<branch>`; the output says what was done.
- `--skip-lfs` worktrees for reading big repos without downloading LFS files.
- Register a folder as a T3 project.

**Follow-ups and answering questions**
- Send follow-ups; the output says where the message landed (started, steered into the running turn, queued, held or stuck).
- `read` returns only what's new since the bot last looked, who wrote each message, and anything waiting: questions, approvals with a coarse risk hint, a plan ready for review.
- Answer questions and approvals as separate commands, so answering a question can never approve something. Already-answered requests are detected and not answered twice.
- Switch model between turns, compact, interrupt, stop, rename, fork, settle and archive.

**Landing pull requests**
- `merge --bot <id> --pr <n>` is the lead bot's one call to land a thread's PR: it runs a read-only gate (head pushed, up to date with the base, clean tree, privacy scan, the full test run, no leftover test processes, GitHub says mergeable), merges exactly the gated commit (a merge commit by default; `--method squash|rebase`, or set the default on the setup page; a method the repository turned off is refused, never swapped), settles the thread that owned the branch and fast-forwards the checkouts you name. `gate` and `sync` run those parts alone. Nothing deletes a branch or a worktree, and a thread can never merge its own PR. See [Landing a PR](docs/reference.md#landing-a-pr-gate-sync-merge).

**Wake-ups through the watcher and webhooks**
- The watcher posts to the bot's Grok Bot webhook routine when a thread completes, fails, is interrupted, asks a question, waits on an approval, hits a usage limit, or sits idle and unsettled for a day.
- Each wake carries the turn's result (its whole final message, never the agent's thinking; PR links, branch, diff size), the questions or approval waiting, and the usage left on each account. `readNeeded` says whether the bot still has to `read` the thread (and why), and `next` hints at what to do (`pr-ready: review and merge`, `question: answer`, …).
- A completed wake waits while work the turn waits on is still out (a delegated task, a background command the agent waits on, a pull-request watch for up to 10 minutes) or its background jobs (tests, builds) are still running, with a `stalled` or `job-running` wake if they take too long.
- When you type into a bot's thread yourself, the bot is told once and its notifications pause until you hand the thread back.
- A bot is woken only when it has something to act on: a turn's end goes out once it has settled (45 s by default), and ends the agent moved past by itself, a compaction the bot asked for, and a usage-limit stop or low-usage pause that resumes by itself are listed in the next wake (`foldedEnds`) instead of waking the bot for each. `notify wake --bot <id> --policy all` keeps every wake (see [Wake policy](docs/reference.md#wake-policy-per-bot)).
- Unread questions and approvals are re-sent, and a restarted watcher catches up on what it missed.

**Usage limits**
- A thread that stops on a usage limit is resumed by T3 when the limit resets (auto-resume, on by default, can be turned off per thread).
- Optional graceful pause: below a usage threshold you set, the thread is asked once to wrap up at a safe point, then compacted and resumed after the reset. Nothing is force-stopped.

**Attachments**
- Pass screenshots, logs or other files to `launch` and `send` as real T3 attachments. Files are checked first, so a bad file fails the command before any message goes out.

**Watching sessions**
- Nothing a bot runs is hidden. `sessions` lists every thread or session your bots are running, on any backend, with its status and the exact command to open it live; the local setup page shows every bot's threads in **Active Sessions** and **Settled Sessions** tabs, with one search box (title, thread ID, branch, PR, bot), a **Copy thread ID** button on each row and a copy button for each open command. Each row can be settled or reactivated, taken over or handed back, exactly as the CLI's `settle`, `unsettle`, `takeover` and `handback` do, and many stale threads settled at once (select, then confirm). Its **Config** tab holds the webhooks and settings, the merge method, and each backend's status.
- `doctor` says whether T3 Code, Claude Code and Codex are each ready, not installed, signed out or unreachable, with how to fix it. It reads each CLI's own login status, never a token, and starts no model.
- Every thread a bot started is kept in one thread store, Active or Settled (done; kept for good so a bot can reuse it, and never polled). `store --search <text>` finds one by title, id, branch, PR or bot, and `store --check` counts them per bot and backend. The first command after an update moves the threads older versions kept into it, with a backup (see [the thread store](docs/reference.md#the-thread-store-store---check)).
- See [Backends](#backends) for how to watch, read and take over a session on each one.

**Safety**
- Session tokens and webhook keys are never printed. Webhook keys are pasted at a hidden prompt (or piped in), never accepted as command-line arguments.
- All bots share one T3 API key (`~/.grokbot-dispatcher/t3-shared.token`). T3 keys last 30 days: the watcher renews it 5 days ahead, a command T3 refuses it for gets a new one and retries, and the old key is revoked only once the new one works. If renewal fails, every bot gets an `auth-failing` wake; `grokbot-dispatcher auth --renew` fixes it. Thread commands other than `read` act only on that bot's own threads unless `--any-thread` is passed.
- Full-access runtime is refused unless asked for explicitly.

## Backends

Every backend runs threads or sessions that CLI already shows you, not a run of ours.

| Backend | Status |
|---------|--------|
| [T3 Code](https://github.com/pingdotgg/t3code) | Supported. Threads show in T3's own sidebar; open one there to watch it live, read its history or take over. |
| [Claude Code](https://code.claude.com/docs/en/agent-view) | Preview: each thread is one of Claude Code's own background sessions. `claude agents` lists every session a bot is running, and `claude attach <id>` opens one live in a terminal, history included, where you can type, answer an approval or take it over (`←` or Ctrl+Z leaves it running). The Claude apps and claude.ai/code show a bot's session only with **Remote Control** on (a checkbox in the local setup page's Config tab; off by default). See the [reference](docs/reference.md#claude-code-backend). |
| Codex | Preview: macOS and Linux only, on your own Codex CLI. Each launch prints the exact command to watch that thread live — `codex resume --remote unix:// <id>` — which opens it next to the bot with its history, lets you type into it and take it over. The ChatGPT app's Codex section lists a bot's thread after the app restarts; its app link (`codex://threads/<id>`, "Open in app" on the setup page) opens it at once. To continue a thread in the app, have the bot `takeover` it first: that lets the Codex daemon go of it, which the app needs (otherwise it says the thread is open in another app until the daemon lets go, 30 minutes after the bot's last turn). See [how it works](docs/reference.md#in-the-chatgpt-app). |

`grokbot-dispatcher sessions` lists every thread or session across every backend an install has, with the open command for each (and, for Codex, the ChatGPT app link); the same threads, with their status, a search and copy buttons, are on the local setup page's Active Sessions and Settled Sessions tabs.

## Install

You need, on the computer the agents will run on:

- **Node 22+** and **Git**.
- A **backend** for the worker agents, installed and running. Today that is [T3 Code](https://github.com/pingdotgg/t3code), or Claude Code or Codex in preview (Codex on macOS and Linux; see [Backends](#backends)).

Neither install method installs these for you: the bot only checks what's there and, if something is missing, gives you the install page and waits.

### Let your bot install it (recommended)

Give your Grok Bot the repo URL and say "set this up":

> https://github.com/Raystorms/grokbot-dispatcher — set this up on my computer.

The bot follows [BOT_SETUP.md](BOT_SETUP.md): it asks which computer and folder to use and which backend you want, checks the prerequisites (pointing you to the install page for anything missing), clones the repo, signs in to the backend you chose, saves the skill, and walks you through connecting its wake-up webhook. You paste the webhook key yourself, so the bot never sees it.

### Manual install

1. Clone the repo:

   ```powershell
   git clone https://github.com/Raystorms/grokbot-dispatcher.git C:\Users\me\grokbot-dispatcher
   cd C:\Users\me\grokbot-dispatcher
   ```

   From the clone, run `.\grokbot-dispatcher.cmd` (or `.\grokbot-dispatcher.ps1`) on Windows and `./bin/grokbot-dispatcher.mjs` on macOS or Linux. Or run `npm link` there once, on any OS, to put `grokbot-dispatcher` on your `PATH`; the examples below use that name.

2. Set up the shared T3 API key (once; all bots reuse it):

   ```powershell
   grokbot-dispatcher auth
   ```

3. In Grok Bot, create a webhook routine for the bot's wake-ups (see [BOT_SETUP.md](BOT_SETUP.md#5-create-the-wake-up-routine) for a prompt). Then give the bot its webhook URL and key through the local setup page:

   ```powershell
   grokbot-dispatcher setup ui --bot <bot-id> --bot-name CoreBot
   ```

   `<bot-id>` is the bot's Grok Bot agent ID (a UUID; ask the bot for its own, it isn't a secret); `--bot-name` keeps the name shown in its thread titles. This prints a one-time link to a local page at `127.0.0.1`. Open it in your browser, paste the routine's **Webhook URL** and **Authorization header**, and click **Save**. The key is entered directly in your browser and never printed or passed through the bot.

   **Fallback (headless machines or SSH sessions where you can't open the link):** run `notify set` instead, which prompts you to paste both values at the terminal:

   ```powershell
   grokbot-dispatcher notify set --bot <bot-id>
   ```

   Once the bot has launched a thread, `grokbot-dispatcher notify test --bot <bot-id>` posts a test wake for it; expect `"http": 200`.

   A bot set up by name before agent IDs moves its data once with `grokbot-dispatcher bot migrate --name <old name> --id <bot-id>` (see [`bot migrate`](docs/reference.md#bot-migrate---name-old-name---id-agent-id)).

4. Give the bot the skill in [`skills/grokbot-dispatcher/SKILL.md`](skills/grokbot-dispatcher/SKILL.md), with `<install-path>` replaced by your clone's folder.

The tool keeps its own state in `~/.grokbot-dispatcher` (or the folder in `GROKBOT_DISPATCHER_HOME`). To update, run `git pull` in the clone, or click **Update** in the tray icon's menu (Windows and macOS), which fast-forwards from origin's `main` and restarts the watcher on the new code.

## Quick example

The bot launches a review thread in a fresh worktree of its own:

```powershell
grokbot-dispatcher launch --bot <bot-id> --bot-name CoreBot --project myapp --instance claudeAgent --model claude-sonnet-5-5 `
  --title "Review PR 42" --prompt "I want a review of PR #42. Don't edit anything." `
  --worktree --repo-path C:\Users\me\dev\myapp --skip-lfs
```

A few minutes later the watcher wakes the bot's routine:


```json
{
  "bot": "<bot-id>", "threadId": "…", "title": "CoreBot · Review PR 42",
  "status": "completed", "reason": "completed",
  "result": { "lastMessage": { "text": "Two issues found: …" }, "prUrls": ["https://github.com/owner/repo/pull/42"] },
  "usage": { "…": "usage left per account" },
  "readNeeded": false, "next": "pr-ready: review and merge"
}
```

The bot reports back to you, then closes the thread:

```powershell
grokbot-dispatcher settle --bot <bot-id> --thread f00dcafe
```

## Reference, contributing and license

- **Reference:** every command, flag, wake field and design note is in [docs/reference.md](docs/reference.md).
- **Bot setup:** [BOT_SETUP.md](BOT_SETUP.md) and the skill in [skills/grokbot-dispatcher/SKILL.md](skills/grokbot-dispatcher/SKILL.md).
- **Contributing:** run `npm run setup-hooks` once after cloning. It points git at the hooks in `.githooks/`, which block a commit whose staged changes or message contain a string from your private denylist: one literal per line, case-insensitive, in `~/.config/grokbot-dispatcher/denylist.txt` (or the file named by `GROKBOT_DISPATCHER_DENYLIST`). Put your real name, emails, user and machine names there; the list never goes in the repo, and without one the hooks do nothing. Pull requests and pushes to `main` also run a public check (`scripts/privacy-scan.mjs`, rules in `scripts/privacy-rules.mjs`) on added lines and commit messages: home paths with a real user name, real email addresses, token-shaped strings, and UUIDs outside `test/fixtures.js`. `npm run privacy-scan` runs it on the whole checkout. Run the tests with `npm test`. Coding agents working on the repo should read [AGENTS.md](AGENTS.md). The rules code is reviewed against are in [docs/standards.md](docs/standards.md).
- **License:** Apache License 2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE).
