# Install

What you need, the two ways to install, how to connect the bot's wake-up webhook, and how to update. For the one-minute version, see [Get started](../README.md#get-started) in the README.

## What you need

On the computer the agents will run on:

- **Node 22+** and **Git**.
- A **backend** for the worker agents, installed and running: [T3 Code](https://github.com/pingdotgg/t3code), or Claude Code or Codex in preview (Codex on macOS and Linux only). See [Backends](backends.md).
- A **Grok Bot** with a webhook routine, which the setup steps below create.

Neither install method installs these for you: the bot only checks what's there and, if something is missing, gives you the install page and waits.

## Let your bot install it (recommended)

Give your Grok Bot the repo URL and say "set this up":

> https://github.com/Raystorms/grokbot-dispatcher — set this up on my computer.

The bot follows [Bot setup](bot-setup.md): it asks which computer and folder to use and which backend you want, checks the prerequisites (pointing you to the install page for anything missing), clones the repo, signs in to the backend you chose, saves its two skills, and walks you through connecting its wake-up webhook. You paste the webhook key yourself, so the bot never sees it.

## Manual install

1. Clone the repo:

   ```powershell
   git clone https://github.com/Raystorms/grokbot-dispatcher.git C:\Users\me\grokbot-dispatcher
   cd C:\Users\me\grokbot-dispatcher
   ```

   From the clone, run `.\grokbot-dispatcher.cmd` (or `.\grokbot-dispatcher.ps1`) on Windows and `./bin/grokbot-dispatcher.mjs` on macOS or Linux. On Windows, a prompt of several lines goes in on stdin (`--prompt -`) or in a file (`--prompt-file`), not inline through the `.cmd`, which would cut it at its first line (it refuses, `args-cut-by-cmd`); the `.ps1` passes it whole. See [Multi-line prompts on Windows](reference.md#windows-multi-line-prompts). Or run `npm link` there once, on any OS, to put `grokbot-dispatcher` on your `PATH`; the examples here use that name.

2. Set up the shared T3 API key (once; all bots reuse it). Only needed for the T3 Code backend:

   ```powershell
   grokbot-dispatcher auth
   ```

3. In Grok Bot, create a webhook routine for the bot's wake-ups (see [Bot setup](bot-setup.md#5-create-the-wake-up-routine) for a prompt). Then give the bot's webhook URL and key to the tool through the local setup page:

   ```powershell
   grokbot-dispatcher setup ui --bot <bot-id> --bot-name CoreBot
   ```

   `<bot-id>` is the bot's Grok Bot agent ID (a UUID; ask the bot for its own, it isn't a secret); `--bot-name` keeps the name shown in its thread titles. This prints a one-time link to a local page at `127.0.0.1`. Open it in your browser, paste the routine's **Webhook URL** and **Authorization header**, and click **Save**. The key is entered directly in your browser and never printed or passed through the bot.

   **Fallback (headless machines or SSH sessions where you can't open the link):** run `notify set` instead, which prompts you to paste both values at the terminal:

   ```powershell
   grokbot-dispatcher notify set --bot <bot-id>
   ```

   A bot that can set its routine's sender secret itself needs nothing pasted: it runs `notify set` with `--url`, `--secret-file` and `--sign stripe` (see [`notify set`](reference.md#notify-set-sign)).

   Once the bot has launched a thread, `grokbot-dispatcher notify test --bot <bot-id>` posts a test wake for it; expect `"http": 200`.

   A bot set up by name before agent IDs moves its data once with `grokbot-dispatcher bot migrate --name <old name> --id <bot-id>` (see [`bot migrate`](reference.md#bot-migrate---name-old-name---id-agent-id)).

   **An OpenBot agent instead of a Grok Bot?** See [Connect an OpenBot agent](#connect-an-openbot-agent-instead-of-a-grok-bot) below for this step.

4. Give the bot both skills, [`skills/grokbot-dispatcher/SKILL.md`](../skills/grokbot-dispatcher/SKILL.md) and [`skills/grokbot-dispatcher-wake/SKILL.md`](../skills/grokbot-dispatcher-wake/SKILL.md) (the small one it loads on a wake-up), with `<install-path>` replaced by your clone's folder in each.

5. On Windows or macOS, have the watcher (and its tray icon) start when you log in, so wakes keep coming after a reboot:

   ```powershell
   grokbot-dispatcher watch --login on
   ```

   It is per user and needs no admin rights (a value in your Run key on Windows, a LaunchAgent on macOS); `grokbot-dispatcher watch --login off` removes it. See [`watch --login`](reference.md#watch---status----stop----restart---dry-run--wake-bots-when-their-threads-settle).

## Connect an OpenBot agent (instead of a Grok Bot)

The watcher can wake an OpenBot agent through a webhook routine. The wake is delivered as a signed event, so there is a signing secret instead of an Authorization header. Grok Bot setups are unaffected: a bot with no `type` in its entry still works exactly as before.

1. In OpenBot, create a routine on the agent with a **Webhook** trigger. Its URL is shown on the routine's card; its signing secret (`whsec_…`) is made when you generate it and shown **once**. Replacing a secret in OpenBot stops the old one at once, so if one is lost or leaked, generate a new one and repeat step 3. Optional: filter the routine on event type `grokbot-dispatcher.wake.v1`, or on a payload field such as `/status`.
2. Pick the bot ID: a UUID that stays the same for this agent (the agent's own, if it has one). It is the name the tool keeps the agent's threads under and it is `data.bot` in every wake.
3. Give the URL and the secret to the tool through the local setup page, **typing them yourself** (never through the agent or in chat):

   ```powershell
   grokbot-dispatcher setup ui --bot <bot-id> --bot-name CoreBot --connector openbot --open
   ```

   Paste the **Webhook URL** and the **Signing secret** and click **Save**. The page shows only the host and "signing secret set ✓". Without a browser (SSH, a headless machine), use the hidden prompt instead: `grokbot-dispatcher notify set --bot <bot-id> --connector openbot`, then the URL on the first line and the secret at the second prompt.
4. Check it: `grokbot-dispatcher notify list` shows `connector: openbot`, the URL host, `secretSet: true` and the event type. **Send test** on the page, or `grokbot-dispatcher notify test --bot <bot-id>` once the bot has a thread, posts a signed event and starts a run on the routine; expect `202` (the page says "Delivered — HTTP 202"; `notify test` prints `"http": 202`).
5. Keep this computer's clock right (OpenBot refuses a timestamp more than 5 minutes off with `401`) and the OpenBot host running (it answers `503` while offline, and the watcher retries). A `401` that stays means the secret was replaced or mis-pasted: run step 3 again. A `404` means the routine is gone or the URL is wrong.
6. **Restart the watcher after updating the tool to a version with OpenBot support, before relying on it** (`grokbot-dispatcher watch --restart`, or the setup page's **Update** button, which restarts it when the code moved). A watcher started from older code doesn't know the `openbot` connector: it would log each of that bot's wakes as `notify-failed` with `unknown connector type "openbot"` and record them `rejected`, without sending. Other bots are not affected.

What the event looks like, how it is signed, which answers are retried and the 64 KiB limit are in [the `openbot` connector](reference.md#the-openbot-connector).

## Rules and guards in the threads (optional)

`grokbot-dispatcher harness install --trust` adds hooks to Claude Code and Codex on this computer that give threads each repository's rules when they apply and stop the dangerous actions, next to your own hooks. What they do and how to take them out again is in [Harness rules and guards](harness.md).

## Where things are kept

The tool keeps its own state in `~/.grokbot-dispatcher` (or the folder in `GROKBOT_DISPATCHER_HOME`). Details are in [Install details](reference.md#install-details) in the reference.

## Update

Run `git pull` in the clone, or click **Update** in the tray icon's menu (Windows and macOS) or on the setup page's Config tab (`grokbot-dispatcher setup ui --open`; on Linux, which has no tray, that is the place), which fast-forwards from origin's `main` and restarts the watcher on the new code.

The watcher also updates itself: every 5 minutes, while no wake is on its way and no thread is mid-turn, it fast-forwards to a newer `main` and restarts. So a change merged on one computer reaches the other one by itself. It never moves an install with uncommitted changes, one on another branch or a diverged `main`, and never touches worktrees. Turn it off with `{"autoUpdate": false}` in `~/.grokbot-dispatcher/settings.json` (see [Auto-update](reference.md#auto-update)).

## Check it works

```powershell
grokbot-dispatcher watch --status     # "running": true, and "loginStart": { "on": true, … }
grokbot-dispatcher sessions           # every thread or session your bots run
grokbot-dispatcher setup ui --open    # the local setup page, in your browser
```

## Next

- [Harness rules and guards](harness.md): rules a thread gets when they apply, and guards.
- [Features](features.md): what the bot can do, and how a wake works.
- [Backends](backends.md): T3 Code, Claude Code and Codex, and how to watch or take over a session on each.
- [Reference](reference.md): every command, flag and wake field.
