# t3GrokBot

Small **Node ESM CLI** for AI bots on your machine to drive [T3 Code](https://github.com/pingdotgg/t3code) (server **v0.1.0**, orchestration protocol **2**) without re-deriving HTTP/WebSocket/git steps each turn.

Designed for **PowerShell 5.1**: one approved wrapper command per action. Output is **short JSON** on stdout; tokens are **never** printed.

## Install

```powershell
git clone <this-repo-url> $env:USERPROFILE\.t3\bots\t3GrokBot
cd $env:USERPROFILE\.t3\bots\t3GrokBot
```

Requires **Node 22+** (you have Node 26). T3 Code must be running locally; the CLI reads `~/.t3/userdata/server-runtime.json` for the port.

### Wrappers

From the clone directory:

```powershell
.\t3bot.ps1 auth --bot MyBot
# or
.\t3bot.cmd projects
```

You can add the folder to `PATH` or define a single approved alias in your bot policy, e.g. `t3bot` → `powershell -File C:\Users\me\.t3\bots\t3GrokBot\t3bot.ps1`.

## Update

```powershell
cd $env:USERPROFILE\.t3\bots\t3GrokBot
git pull
```

## Commands

All commands print one JSON object. On failure, `ok` is false and `error` describes the problem (secrets redacted).

### `auth --bot <name>`

Mint a bearer session (via `npx t3@latest auth session issue --base-dir ~/.t3 --token-only --label <bot>`) and save to `~/.t3/bots/<bot>.token` with user-only ACL (`icacls` on Windows, `chmod 600` elsewhere). Skips issuance if the file already contains a token that passes `GET /api/orchestration/shell`.

```powershell
.\t3bot.ps1 auth --bot GuideBot
```

### `projects`

List T3 projects from `GET /api/orchestration/shell`.

```powershell
.\t3bot.ps1 projects
```

Uses the first valid `~/.t3/bots/*.token` if you do not pass `--bot`.

### `project add --bot <name> --path <absolute folder> [--title <text>]`

Register a folder as a T3 project. Sends the same `project.create` mutation as T3's own `t3 project add` (`projects.mutate` over the `/ws` RPC). Title defaults to the folder name. Refuses a relative path, a missing path, or a file. If an active project already has that workspace root (case-insensitive, `\` and `/` treated alike), returns it with `existing: true` instead of creating a duplicate.

```powershell
.\t3bot.ps1 project add --bot GuideBot --path D:\Projects\ExampleApp
# {"ok":true,"existing":false,"project":{"id":"…","title":"ExampleApp","workspaceRoot":"D:\\Projects\\ExampleApp"}}
```

### `threads [--bot <name>]`

Without `--bot`: all threads from the shell snapshot.

With `--bot`: merges your local thread log (`~/.t3/bots/<bot>.threads.json`) with live status from the shell.

```powershell
.\t3bot.ps1 threads
.\t3bot.ps1 threads --bot GuideBot
```

### `thread <id>`

`GET /api/orchestration/threads/<id>`.

```powershell
.\t3bot.ps1 thread th_abc123 --bot GuideBot
```

### `worktree --bot <name> --repo-path <path> [--branch <name>]`

Find or create this bot’s worktree `<repo>-wt-<bot>-<n>` next to the repo:

- Reuses a **free** worktree only if the tree is **clean**, the branch is **merged** into `origin/<default>` (from `origin/HEAD`), and no logged thread marks it busy.
- Safe reset: `git fetch origin --prune`, `git switch -c <branch> origin/<default>`, `git branch -d <old>` (no `-D`, no `worktree remove`, no force clean).
- On dirty or unmerged state: **error** and stop (never discard work).

```powershell
.\t3bot.ps1 worktree --bot GuideBot --repo-path C:\dev\myapp --branch feature\pr-42
```

### `launch`

Creates a thread via WebSocket RPC `orchestration.launchThread` (same shape as T3’s protocol 2 launcher).

**Required:** `--bot`, `--project` (id, title, or workspace path), `--instance`, `--model`, `--title`, and `--prompt` or `--prompt-file`.

**Workspace:**

- `--local` (default): `workspaceStrategy: { "type": "root" }` (with `--branch <name>`, also `"branch": "<name>"` so T3’s thread record matches the checkout). With `--branch`, the CLI checks out that branch in the project’s `workspaceRoot` before launch: `git fetch origin`, then `git switch` if the branch already exists (local or on `origin`), otherwise `git switch -c <name> origin/<default>` where default comes from `origin/HEAD`. Refuses if the tree is dirty or any thread on that project still has an active turn (no force, reset, or discard).
- `--worktree`: `existing_worktree` — either pass `--repo-path` (runs worktree prep first) or `--worktree-path` + `--branch`

**Runtime:** always sends `runtimeMode` (default **`auto`**). `full-access` is refused unless `--allow-full-access`.

**Validation:** `instanceId` / `model` / `--effort` checked against `~/.t3/userdata/model-manifest.json` and `~/.t3/caches/<instanceId>.json`.

```powershell
.\t3bot.ps1 launch --bot GuideBot --project myapp --instance claudeAgent --model claude-sonnet-5-5 `
  --effort high --title "PR 42" --prompt "I want a review of PR #42." --local --branch feature/pr-42

.\t3bot.ps1 launch --bot GuideBot --project myapp --instance codex --model gpt-6.1-sol `
  --title "Implement feature" --prompt-file C:\temp\prompt.txt --worktree --repo-path C:\dev\myapp
```

Appends a record to `~/.t3/bots/<bot>.threads.json` (id, project, model, branch, worktree path, date).

**Optional:** `--wait` polls `GET /api/orchestration/threads/<id>` until the first turn settles, then includes a `turn` object (`state`, `lastAssistantMessage`, `pendingApproval`). `--timeout <sec>` defaults to 600.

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
.\t3bot.ps1 compact --bot GuideBot --thread th_abc --wait --timeout 120
```

### `send --bot <name> --thread <id> (--prompt <text> | --prompt-file <path>) [--wait] [--timeout <sec>] [--any-thread]`

Sends a follow-up user message on an existing thread via WebSocket RPC `orchestration.dispatchCommand` with a `message.dispatch` command (same contract as T3’s client runtime `startThreadTurn`).

- If no turn is running: `dispatchMode: { "type": "start_immediately" }`.
- If a turn is running and the provider supports queued messages: `dispatchMode: { "type": "queue_after_active" }`.
- If a turn is running and the provider **cannot** queue: **error** (use `interrupt` or wait).

`--wait` blocks until the turn finishes and returns the same short `turn` summary as `launch --wait`.

By default, `--thread` must appear in `~/.t3/bots/<bot>.threads.json` (threads this bot launched). Pass `--any-thread` to target any thread your token can access.

```powershell
.\t3bot.ps1 send --bot GuideBot --thread th_abc --prompt "Continue with tests." --wait --timeout 300
```

### `interrupt --bot <name> --thread <id> [--any-thread]`

Stops the **active turn** and leaves the thread usable for a later follow-up. Dispatches `run.interrupt` with `holdQueue: true` (same as T3’s UI keybinding `thread.stop` / `interruptThreadTurn`).

```powershell
.\t3bot.ps1 interrupt --bot GuideBot --thread th_abc
```

### `stop --bot <name> --thread <id> [--any-thread]`

Stops the thread’s **provider session(s)** by dispatching `provider-session.detach` for each session on the thread (T3 client runtime `stopThreadSession`). This tears down the provider process backing the thread; it does **not** send the internal `thread.stop` server command.

**Interrupt vs stop:** `interrupt` cancels the current run but keeps the provider session attached so you can `send` again. `stop` detaches provider sessions (`reason: "client-requested"`), which ends the provider-side session; start a new turn afterward only after T3 reconnects or you launch/send again as appropriate.

```powershell
.\t3bot.ps1 stop --bot GuideBot --thread th_abc
```

### `watch [--status | --stop] [--dry-run]` — wake bots when their threads settle

A background watcher that POSTs a short note to a bot's Grok Bot routine webhook when a thread **that bot launched** (any thread in `~/.t3/bots/<bot>.threads.json`):

- finishes a turn (`completed`),
- ends in `failed`, `interrupted`, `cancelled` or `rolled_back`,
- or stops on a pending approval (`approval-pending`).

Payload (ids and status only, never thread content):

```json
{"bot":"CoreBot","threadId":"…","title":"…","projectId":"…","status":"completed","at":"2026-10-21T08:00:00.000Z"}
```

**Lazy start, not at system startup.** `projects`, `threads`, `thread`, `launch`, `send`, `compact`, `interrupt` and `stop` check `~/.t3/bots/watch.pid.json` (pid alive **and** heartbeat under 90 s) and, if the watcher is not running, spawn `t3bot watch --run` detached and hidden. One instance only (spawn lock + last writer of the pid file wins; others exit, and nothing is sent until that has settled). After a `git pull`, the next command from the same checkout replaces a watcher running old code; a watcher started from another checkout (e.g. a bot worktree) is left alone, so run `watch --stop` there if you want to switch.

- `watch` — start it if needed and print status.
- `watch --status` — `running`, `pid`, `heartbeatAgeSec`, `stream` (`connected` = live WebSocket), `trackedThreads`, `notified`, `lastError`.
- `watch --stop` — stop it (the next command starts it again).
- `watch --dry-run` (with `--status` / `--stop` too) — a separate watcher with its own files in `~/.t3/bots/watch-dry-run/`. It logs a `notify-dry-run` line with the payload for every tracked bot, webhook configured or not, and never POSTs. Use it to check the watcher end to end.
- `T3BOT_WATCH_DIR=<dir>` moves the watcher's pid, lock, state and log files (not the webhook config), for running an isolated watcher.

**How it watches:** WebSocket `orchestration.subscribeShell` for live `thread.updated` events, plus `GET /api/orchestration/shell` (active and archived threads) on start and every 60 s (10 s while the stream is down) as a safety net. The stream reconnects after a drop or a T3 restart, and a socket that has been silent (no Pong) for 60 s is treated as dead. If T3 stays unreachable for 30 minutes the watcher exits; the next command starts it again.

**Dedupe and catch-up:** the last notified state per thread (`<status>:<runId>` or `approval:<requestId>`) is kept in `~/.t3/bots/notify-state.json`, so each state change sends once. On start, threads that settled while the watcher was down are notified then. States older than the watcher's very first start (`createdAt` in the state file) are only recorded, never sent, so the first run can't flood old completions, even if T3 returns a partial list at first. A corrupt state file uses its last write time as that cutoff. A bot without webhook config is skipped silently (its states are still recorded, so adding config later does not replay history).

**Delivery:** up to 4 attempts (2 s / 5 s / 15 s back-off) on network errors, timeouts, 408/429/5xx. A transient failure is retried on the next poll, up to 3 rounds, then logged as `notify-gave-up`; a 4xx rejection (e.g. 401) is logged and not resent. One delivery per thread at a time, so an approval and the completion that follows arrive in order.

**Log:** `~/.t3/bots/watch.log` (rotates at 1 MB; bot, thread id, status, HTTP code only — no URLs, keys or content; error text is redacted).

### `notify set --bot <name> [--header <name>]`

Save a bot's routine webhook to `~/.t3/bots/notify.json` (outside the repo, user-only ACL). Paste the **Webhook URL**, then the **Authorization header** value from the routine panel at the prompts (the key is hidden while typing). The key is sent verbatim in the `Authorization` header by default, so paste it exactly as the panel shows it (e.g. including `Bearer `). `--header` overrides the header name. URL and key are never accepted as CLI arguments. Piped input also works: first line URL, second line key.

```powershell
.\t3bot.ps1 notify set --bot CoreBot
```

- `notify list` — configured bots (URL host and header name only).
- `notify remove --bot <name>`
- `notify test --bot <name> [--thread <id>] [--dry-run]` — build the payload for the bot's newest logged thread (or `--thread`) from live T3 state; `--dry-run` prints it without sending, otherwise POSTs it once.

### `usage`

Reads each `~/.t3/caches/<instanceId>.json` and summarizes `usageLimits` per account. Reports which **Codex** account has the highest minimum remaining % across windows.

```powershell
.\t3bot.ps1 usage
```

## Tests

```bash
npm test
```

Unit tests cover notify state/dedupe/catch-up, webhook config parsing and delivery retries, argv parsing, launch payload shape, manifest validation, thread compact guards, and worktree safety/planning with **mocked** git/HTTP (no live T3).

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
| `npx t3 auth session issue` flags | **From skill / T3 docs**; not executed in this VM |
| WebSocket success on a real Windows T3 desktop | **Not tested here** — run `auth` + `launch` once on your machine |

## License

MIT
