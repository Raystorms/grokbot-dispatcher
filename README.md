<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo/logo-wordmark-dark.svg" width="420">
  <img src="assets/logo/logo-wordmark.svg" alt="grokbot-dispatcher" width="420">
</picture>

<br>

**Your Grok Bot starts coding agents on your computer, then sleeps until one of them needs it.**

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-339933.svg?logo=node.js&logoColor=white)](package.json)

</div>

> grokbot-dispatcher is a community project, not affiliated with xAI or T3.

> **At a glance, across 712 real coding jobs (Oct 24 – Dec 8, 2026):**
> - **64% fewer bot wakes** than a push listener like t3-tots, and **73% fewer** on hour-plus jobs
> - **About 50% fewer model calls** than the closest push alternative, and **about 89% fewer** than a bot that waits on T3 over MCP (93% fewer on hour-plus jobs)
> - **99.97% of results arrive whole in the wake**, so the bot almost never has to go read the thread
>
> <sub>Wakes and result sizes are measured; the alternatives are a replay or model of the same jobs.</sub>

## What it does

grokbot-dispatcher is two small pieces that run on your own computer:

- **A command-line tool** your bot uses to start, follow up, read and settle coding threads in [T3 Code](https://github.com/pingdotgg/t3code), Claude Code or Codex.
- **A background watcher** that follows those threads and wakes the bot through its webhook only when a thread finishes, fails, asks a question, needs an approval or hits a usage limit.

Between wakes the bot does nothing. You can open any thread, read along, type into it or take it over; the bot backs off until you hand it back.

## Why it exists

Every turn a bot takes costs usage, and a bot that checks on its coding threads by hand spends turns on looks that mostly find nothing new. Here the watcher does the waiting for free and sends one message when something needs the bot. That message already carries the agent's final answer and the pull request's state, so the bot often doesn't need to open the thread at all.

## How it works

```mermaid
flowchart LR
    Bot["Grok Bot"] -->|"launch, send, read, settle"| CLI["Dispatcher CLI"]
    CLI -->|"starts and steers"| T3["T3 Code threads"]
    T3 -->|"events and state"| W["Watcher"]
    W -->|"one webhook wake"| Bot
    You["You"] -.->|"read, type, take over"| T3
```

The watcher decides which events are worth a wake, so the bot isn't woken for noise:

- **Settle window.** A finished turn waits 45 seconds before it is reported, in case the thread carries on.
- **Pooling.** Wakes for one bot that come within 30 seconds of each other go out as one.
- **Folding.** A turn's end the thread already moved past, or one the bot already read, is folded into the next wake or dropped.
- **Duplicate and stale checks.** The same event is never sent twice, and a wake about something the bot already stopped or settled is dropped.
- **Wake cap.** A thread that wakes its bot more than 3 times in 5 minutes has the rest held and sent as one wake.

Each rule can be tuned per bot; see [Features](docs/features.md) and the [Reference](docs/reference.md#wake-policy-per-bot).

## Features

- **Wake groups.** Link threads whose next step needs all of them done, such as parallel parts of one change or PRs that land together. The bot is woken once, when the last one finishes, with every result in that one wake.
- **The result comes with the wake.** Each wake carries the agent's whole final message, PR links and status, the branch and diff size, and the usage left on each account, so the bot rarely needs to open the thread.
- **Questions and approvals reach the bot.** A thread or one of its helpers that asks something wakes the bot right away. Answering and approving are separate commands, so answering a question can never approve an action by accident.
- **Usage-aware model picking.** `--model auto` picks the account and model with the most weekly headroom for the job's difficulty, and holds a launch instead of starting one that would hit a limit straight away.
- **Pauses and resumes on its own.** Threads pause cleanly when an account runs low and pick up again after the reset.
- **Its own worktree per job.** Each job gets a worktree and branch. Free ones are reused, and unfinished work is saved before a worktree is given on.
- **Landing pull requests.** A built-in review loop stops at "PR ready, review clean". The bot can then merge after a read-only gate, or have the watcher merge once GitHub checks pass.
- **Heavy jobs take turns.** Builds, renders, test suites and installs from every thread share one queue per computer. Short ones don't wait behind long ones, benchmarks run alone, and GPU work waits while you are using the computer.
- **Hand over a thread you started.** Tell your bot to claim a T3 thread and it follows it from there, woken like for its own.
- **Rules reach a thread when they apply.** Hooks in Claude Code and Codex give it a repository's rules as it touches that part, so your briefs stay short, and stop the actions that lose work or leak a secret. See [Harness rules and guards](docs/harness.md).
- **You stay in charge.** Open, read, type into or take over any thread, and the bot backs off until you hand it back. Secrets are never printed or passed on the command line.
- **More than T3.** It works with T3 Code, Claude Code and Codex, on Windows and macOS.

## Get started

You need a computer with [Node.js 22 or newer](https://nodejs.org/), [Git](https://git-scm.com/downloads), and one of the coding apps above, installed and signed in.

1. Give your Grok Bot this link and ask it to set the project up on your computer: `https://github.com/Raystorms/grokbot-dispatcher`.
2. Answer its questions: which computer and folder, and which coding app. It checks what's installed, but never installs anything for you.
3. When it asks, paste the bot's webhook key into the local page it opens for you. It goes straight to the tool; the bot never sees it.
4. Ask the bot to start a small test job and watch it show up in your coding app.

Prefer to do it yourself? See [Install](docs/install.md).

## Learn more

- [Install](docs/install.md): requirements, the manual steps, and updating.
- [Bot setup](docs/bot-setup.md): the steps your bot follows to set itself up.
- [Features](docs/features.md): everything the bot can do, and how a wake-up works.
- [Backends](docs/backends.md): T3 Code, Claude Code and Codex, and how to watch or take over a session on each.
- [The bot skills](skills/grokbot-dispatcher/SKILL.md): the instructions a bot follows to use it, plus a [small one for wake-ups](skills/grokbot-dispatcher-wake/SKILL.md).
- [Reference](docs/reference.md): every command, flag and wake field.
- [Contributing](docs/contributing.md) and the [license](LICENSE) (Apache 2.0).
