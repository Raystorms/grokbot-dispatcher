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

- `--local` (default): `workspaceStrategy: { "type": "root" }`
- `--worktree`: `existing_worktree` — either pass `--repo-path` (runs worktree prep first) or `--worktree-path` + `--branch`

**Runtime:** always sends `runtimeMode` (default **`auto`**). `full-access` is refused unless `--allow-full-access`.

**Validation:** `instanceId` / `model` / `--effort` checked against `~/.t3/userdata/model-manifest.json` and `~/.t3/caches/<instanceId>.json`.

```powershell
.\t3bot.ps1 launch --bot GuideBot --project myapp --instance claudeAgent --model claude-sonnet-5-5 `
  --effort high --title "PR 42" --prompt "I want a review of PR #42." --local

.\t3bot.ps1 launch --bot GuideBot --project myapp --instance codex --model gpt-6.1-sol `
  --title "Implement feature" --prompt-file C:\temp\prompt.txt --worktree --repo-path C:\dev\myapp
```

Appends a record to `~/.t3/bots/<bot>.threads.json` (id, project, model, branch, worktree path, date).

### `usage`

Reads each `~/.t3/caches/<instanceId>.json` and summarizes `usageLimits` per account. Reports which **Codex** account has the highest minimum remaining % across windows.

```powershell
.\t3bot.ps1 usage
```

## Tests

```bash
npm test
```

Unit tests cover argv parsing, launch payload shape, manifest validation, and worktree safety/planning with **mocked** git/HTTP (no live T3).

## Verified vs inferred (no live T3 in CI)

| Area | Status |
|------|--------|
| `GET /api/orchestration/shell`, `GET /api/orchestration/threads/:id` | **Verified** against `pingdotgg/t3code` `packages/contracts/src/environmentHttp.ts` |
| `POST /api/auth/websocket-ticket` + `ws` `orchestration.launchThread` frame | **Verified** against attached `t3-launch.mjs` and `OrchestrationV2ThreadLaunchInput` in `orchestrationV2.ts` |
| `runtimeMode` default `auto`, refuse `full-access` without flag | **Enforced** per skill + `DEFAULT_RUNTIME_MODE` in contracts |
| Provider cache paths `~/.t3/caches/<instanceId>.json` | **Verified** in `providerStatusCache.ts` |
| `npx t3 auth session issue` flags | **From skill / T3 docs**; not executed in this VM |
| WebSocket success on a real Windows T3 desktop | **Not tested here** — run `auth` + `launch` once on your machine |

## License

MIT
