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
> <sub>Wakes and result sizes are measured; the alternatives are a replay or model of the same jobs. Details in [Usage numbers](#usage-numbers).</sub>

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

## Usage numbers

Everything here is counted from the watcher's own files, not estimated. Sources: `watch.log` (one JSON line per event) and the thread store, on two machines, one Mac and one Windows PC, read on 2026-12-08. A third machine was offline and is not counted. No log had rotated out, so each range starts at that machine's first logged event. Dates are Asia/Jakarta time.

| Measured | Mac (2026-10-23 to 2026-12-08) | PC (2026-10-21 to 2026-12-08) | Total |
| --- | ---: | ---: | ---: |
| Wakes delivered to a bot (HTTP 2xx) | 1,454 | 225 | 1,679 |
| Wake deliveries that failed | 6 | 0 | 6 |
| Wakes not sent on their own: dropped or folded into a later wake | 431 | 49 | 480 |
| Wakes held so they could go out together (pool, group or cap) | 99 | 0 | 99 |
| Finished turns held through the settle window | 1,254 | 85 | 1,339 |
| Merges the watcher completed once checks passed | 44 | 0 | 44 |
| Thread records tracked | 729 | 163 | 892 |

The 480 dropped or folded wakes are the log events `skip-moved-on` (270), `wake-folded` (80), `skip-folded-read` (63), `skip-stale-thread` (34), `duplicate-wake-blocked` (9), `skip-settled-final` and `skip-settled` (19), and `wake-held-read` (5). The 99 held wakes are `wake-pool-held` (28), `wake-group-held` (70) and `wake-cap-held` (1).

**Derived: wakes per thread started** (Mac only; wakes delivered divided by threads created in the same week):

| Week (7 days, 2026-10-28 on) | Wakes | Threads started | Wakes per thread |
| --- | ---: | ---: | ---: |
| 2026-10-28 to 2026-11-03 | 316 | 132 | 2.39 |
| 2026-11-04 to 2026-11-10 | 81 | 38 | 2.13 |
| 2026-11-11 to 2026-11-17 | 174 | 64 | 2.72 |
| 2026-11-18 to 2026-11-24 | 194 | 63 | 3.08 |
| 2026-11-25 to 2026-12-01 | 220 | 152 | 1.45 |
| 2026-12-02 to 2026-12-08 | 332 | 216 | 1.54 |

This is a ratio of two counts, not a controlled experiment: the mix of work changed over these weeks.

**Not measured:** polls or bot turns avoided. That needs a polling bot as a baseline, and there isn't one, so no number is claimed.

Project size at commit `eb170d2` (2026-12-08): 519 commits since 2026-10-17, 84 merged pull requests, 3,608 tests.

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
