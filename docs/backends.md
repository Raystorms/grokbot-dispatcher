# Backends

A backend is the app that actually runs the worker agents. Every backend runs threads or sessions that its own CLI or app already shows you, not a hidden run of ours, so you can always watch, read or take over.

| Backend | Status |
|---------|--------|
| [T3 Code](https://github.com/pingdotgg/t3code) | Supported. Threads show in T3's own sidebar; open one there to watch it live, read its history or take over. |
| [Claude Code](https://code.claude.com/docs/en/agent-view) | Preview: each thread is one of Claude Code's own background sessions. `claude agents` lists every session a bot is running, and `claude attach <id>` opens one live in a terminal, history included, where you can type, answer an approval or take it over (`←` or Ctrl+Z leaves it running). The Claude apps and claude.ai/code show a bot's session only with **Remote Control** on (a checkbox in the local setup page's Config tab; off by default). See the [reference](reference.md#claude-code-backend). |
| Codex | Preview: macOS and Linux only, on your own Codex CLI. Each launch prints the exact command to watch that thread live — `codex resume --remote unix:// <id>` — which opens it next to the bot with its history, lets you type into it and take it over. The ChatGPT app's Codex section lists a bot's thread after the app restarts; its app link (`codex://threads/<id>`, "Open in app" on the setup page) opens it at once. To continue a thread in the app, have the bot `takeover` it first: that lets the Codex daemon go of it, which the app needs (otherwise it says the thread is open in another app until the daemon lets go, 30 minutes after the bot's last turn). See [how it works](reference.md#in-the-chatgpt-app). |

A bot picks its backend per command with the `GROKBOT_DISPATCHER_BACKEND` environment variable: `claude` or `codex`, and unset (or `t3`) for T3 Code, the default. Once a thread is launched, its own later commands find their backend by themselves.

## Watching sessions

Nothing a bot runs is hidden.

- `grokbot-dispatcher sessions` lists every thread or session across every backend an install has, with its status and the exact command to open it live (and, for Codex, the ChatGPT app link).
- The local setup page (`grokbot-dispatcher setup ui --open`) shows the same threads in **Active Sessions** and **Settled Sessions** tabs, with one search box (title, thread ID, branch, PR, bot), a **Copy thread ID** button on each row and a copy button for each open command, and Settle / Reactivate and Take over / Hand back on each row (one or many). Its **Config** tab holds the webhooks and settings, and shows whether each backend is ready, not installed, signed out or unreachable, with how to fix it (`grokbot-dispatcher doctor` says the same).
- Every thread a bot started is kept in one thread store, Active or Settled (done; kept for good so a bot can reuse it, and never polled). `store --search <text>` finds one by title, id, branch, PR or bot, and `store --check` counts them per bot and backend. See [the thread store](reference.md#the-thread-store-store---check).

## Known limits

- **T3 Code:** the full feature set: usage numbers and auto-resume after a usage limit, answering questions and approvals, settling, and the rest.
- **Claude Code:** no backend knows a background session's account usage, so there is no `usage` for it, no low-usage pause, and a usage-limit stop isn't resumed by grokbot-dispatcher (Claude Code's own setting may). Approvals are the user's: the bot gets one `approval-pending` wake per request, marked `needs: "user"`, and it is never re-sent. A follow-up sent while a session is live and idle restarts its process and closes any terminal attached to it (`claude attach <id>` opens it again). Settling a session doesn't archive it in the Claude app or turn its Remote Control off: Claude Code has no supported way to do either from outside the session, so a session with Remote Control on (launched with `--remote-control`, or turned on since) stays listed at claude.ai/code and in the Claude app until the user archives it there (settle's `note` says so).
- **Codex:** the ChatGPT app's Codex section lists a bot's thread only after the app restarts (its app link opens one at once), and it can continue a thread only once the Codex daemon has let go of it: while the bot's turn runs, and for 30 minutes after it, the app shows the thread read-only. Taking it over (`takeover`) or stopping it (`stop`) lets go at once. Committing from a linked worktree needs an approval (Codex keeps `.git` read-only in its sandbox). Settling a thread archives it in the app, and reactivating it (`unsettle`, or a `send`) unarchives it. `projects`, `project add`, `archive`, `unarchive` (settle does that), `rename`, `fork` and `auto-resume` aren't supported there (`unsupported-capability`); a question is answered in the session the user opens, not with `answer`. Not available on Windows yet.

The complete per-backend notes are in the reference: [Worker backends](reference.md#worker-backends), [Claude Code backend](reference.md#claude-code-backend) and [the Codex backend](reference.md#the-codex-backend).
