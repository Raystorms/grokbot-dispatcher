# Claude Code 2.1.314 status files

Recorded from the real `claude` CLI on macOS (model `haiku`), versions 2.1.314 and 2.1.316 (the background service updated itself during the run), for `test/claude-status-file.test.js`: the status file each running Claude Code process keeps at `~/.claude/sessions/<pid>.json`. Only identifying values were replaced; the shapes are the CLI's own.

- `sessions/4242.json`: a background session (`claude --bg`) running its first turn (`kind: "bg"`, `jobId`, `status: "busy"`).
- `sessions/4243.json`: a background session woken with `claude --resume <id> --bg`, waiting on a permission prompt (`status: "waiting"`, `waitingFor: "permission prompt"`).
- `sessions/4244.json`: an interactive session in a terminal.
- `sessions/4245.json`: a background session's file in the first quarter second of its process, before its first status.
- `sessions/4243.fixture.key`: stands for the `<pid>.<hash>.key` files Claude Code keeps in the same folder (its content is made up; they are never read).

What the run showed, beyond the shapes: the status goes `busy` when a turn starts and `idle` about 10 ms after the `Stop` hook has run (so a hook's event is written by then); `statusUpdatedAt` changes only with the status; a stopped session's file is deleted, and one whose process was killed (`kill -9`) stays behind with its last status until `claude stop` or `claude rm` clears it; a session the background service restarts (after an update) gets a new pid and file with the same `sessionId` and `jobId`; the `pid` matches the one `claude agents --json` shows.

Replaced: the session ids by `session-0001` … `session-0003` and `uuid-0082` (tests put a UUID from `test/fixtures.js` back), the short ids (`jobId`) by `5e550001` … `5e550003`, the pids by `4242` … `4245`, and paths by `/Users/me/...`. The background sessions' `cwd` and `name` were not recorded.
