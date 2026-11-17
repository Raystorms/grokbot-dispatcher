<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo/logo-wordmark-dark.svg" width="420">
  <img src="assets/logo/logo-wordmark.svg" alt="grokbot-dispatcher" width="420">
</picture>

<br>

**Let your Grok Bot hand coding work to helper agents on your computer, and get woken the moment one needs it.**

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-339933.svg?logo=node.js&logoColor=white)](package.json)

</div>

> grokbot-dispatcher is a community project, not affiliated with xAI or T3.

## What it is

grokbot-dispatcher lets a Grok Bot start coding agents on your own computer, keep track of them, and hear back when they finish, get stuck or have a question. The agents run in [T3 Code](https://github.com/pingdotgg/t3code), Claude Code or Codex, the tools you already use.

## Who it's for

You use Grok Bot as your team of leads and want them to hand the actual coding to worker agents, while you stay the product owner: you set the goals and make the decisions, and you don't relay messages between bots and agents.

## What you get

- **Bots start and watch coding work.** A bot launches a thread in T3 Code, Claude Code or Codex, follows it up, answers its questions and, when the work is done, lands the pull request.
- **You see everything and can step in.** Nothing runs hidden. Every thread or session shows up in the app that runs it, and in one list on your computer. Open any of them, read along, type into it, or take it over; the bot is told and backs off until you hand it back. A lead can also snooze a T3 Code thread until the work is picked up again: the bot hears nothing about it until it is unsnoozed. When a Codex thread is done and settled, it is archived in the ChatGPT app too, and a settled Claude Code session stops showing as live on claude.ai.
- **Landing a pull request takes a step or two.** A wake about a thread with a PR already says whether it is mergeable and how its checks stand. On a finished thread the bot reads the PR's checks, any failure's log and whether that check is flaky on the main branch in one go. After you say merge, it hands the waiting to the watcher, which merges once the checks pass and tells the bot how it went.
- **Fewer steps for the bot.** A bot can read just the agent's replies, read and settle a finished thread in one call, and attach a file from a web link as well as from your computer. Each project can remember which account its threads run on, so a bot doesn't have to name it every time.
- **Bots are woken, not constantly checking.** A small background watcher on your computer tells the bot when a thread finishes, fails, asks a question or hits a usage limit. In between, the bot does nothing.
- **A tray icon and a web page.** On Windows and macOS, a small tray (menu bar) icon shows the watcher is running, and both start again when you log in. On Linux there is no tray: the web page's Config tab has the same watcher buttons (Start, Stop, Update). A page on your own computer lists every session, with search, and holds the settings.
- **Works with an OpenBot agent too.** Instead of a Grok Bot, the watcher can wake an OpenBot agent through a webhook routine, with each wake signed using the routine's secret. Grok Bot setups don't change. See [Connect an OpenBot agent](docs/install.md#connect-an-openbot-agent-instead-of-a-grok-bot).
- **One-click update.** Choose **Update** in the tray menu, or on the web page, to get the newest version and restart the watcher.

## Why it helps

A bot that has to check on its coding threads by hand spends tool calls on every look, and most looks find nothing new. With grokbot-dispatcher the bot's usage goes to the work and its decisions instead. It gets one message when something needs it, and that message already carries the agent's final answer, so it often doesn't need to open the thread at all. That means fewer wasted tool calls and less Grok Bot usage for the same work.

## Get started

You need a computer with [Node.js 22 or newer](https://nodejs.org/), [Git](https://git-scm.com/downloads), and one of the coding apps above, installed and signed in.

1. Give your Grok Bot this link and ask it to set the project up on your computer: `https://github.com/Raystorms/grokbot-dispatcher`.
2. Answer its questions: which computer and folder, and which coding app. It checks what's installed, but never installs anything for you.
3. When it asks, paste the bot's webhook key (for an OpenBot agent, the routine's signing secret) into the local page it opens for you. It goes straight to the tool; the bot never sees it.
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
