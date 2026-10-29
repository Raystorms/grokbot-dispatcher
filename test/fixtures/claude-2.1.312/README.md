# Claude Code 2.1.312 fixtures

Recorded from the real `claude` CLI, version 2.1.312 (macOS, model `haiku`), in a temporary git repository and a linked worktree, for `test/claude-backend.test.js`. Only identifying values were replaced; the shapes are the CLI's own.

- `transcript.jsonl`: a background session's transcript (`~/.claude/projects/<cwd>/<session id>.jsonl`): four turns started with `claude --bg` and `claude --resume <id> --bg` (one needing a command approval, answered in `claude attach`), one prompt typed by hand in the attached session, a `/compact`, and two turns run at once by two writers, which left two branches (the newest ends in `BRANCH-B`). Kept as written, except: `api-request*` lines dropped (the full API payloads), `attachment` lines cut to their chain fields (`uuid`, `parentUuid`, type), file-history snapshots emptied, the compaction summary's text shortened.
- `hook-inputs.json`: the JSON each hook got on stdin (`SessionStart`, `UserPromptSubmit`, `PermissionRequest`, `Notification`, `Stop`, `SessionEnd`) during the same session, `scratchpad_dir` dropped.
- `agents.json`: `claude agents --json --all` with the session stopped (one interactive entry added from the same run's output, its path replaced).
- `bg-launch.txt`, `bg-resume.txt`, `bg-copy.txt`, `bg-untrusted.txt`: what `claude --bg` printed when starting a session, waking a stopped one, starting a copy because the session was still running (line breaks restored), and refusing an untrusted folder.

Replaced everywhere: every UUID by `uuid-<n>` and the session's by `session-0001` (tests put a UUID from `test/fixtures.js` back), the short id by `5e550001`, `msg_`/`req_`/`toolu_` ids by `<prefix>_fixture`, and paths by `/Users/me/...`.
