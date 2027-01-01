# Harness benchmark

Measures what the harness costs and gains against the coding CLIs as they come. The harness is grokbot-dispatcher launching T3 Code threads, with the skills installed on the machine and repo rules. Both sides do the same small tasks with the same model and effort. Run it before and after a change to the harness and compare the two.

```sh
npm run bench -- --label after
```

That runs every task 3 times on each side for Claude and Codex (60 runs; about 15 minutes, as the two providers run side by side) and writes `results/<label>.json` and `results/<label>.md` after every run. If it stops, `--resume` does only the runs still missing. `npm run bench -- --help` lists the options; `--dry-run` checks the setup without launching anything.

The first results are in [results/before.md](results/before.md).

## What it needs

Node 22 or later and git, on macOS or Windows; `claude` and `codex` on PATH and signed in; T3 Code running, with grokbot-dispatcher's key (`auth`). `--providers claude` leaves Codex out, or the other way round.

It spends real usage: 30 agent runs on each account. Each is a task of under a minute or so.

## What it does

1. Makes throwaway repos from [`fixture/`](fixture/) in the temp folder (`--work-dir`), one for each side. The harness's also gets [`harness-rules/`](harness-rules/).
2. For each run, makes a new worktree and gives the agent the task's `prompt.md` from [`tasks/`](tasks/). The plain side runs `claude -p` or `codex exec` without the user's settings, instructions, skills, plugins or MCP servers. The harness side runs `grokbot-dispatcher launch --worktree --review off --wait`.
3. Runs the task's `check.mjs`, which the agent never sees, and the repo's own tests. Both must pass.
4. Counts tokens from the CLIs' own session files, subagents included, the same way for both sides.
5. Settles the thread and removes the worktree.

Both sides run with full access, since nobody is there to approve anything.

## Comparing two runs

Two results compare only if their `suite.tasks` hash is the same: it covers the fixture, the prompts and the checks. `suite.rules` covers `harness-rules/` and may differ, since the rules are part of the harness. Use the same machine, and keep the models and efforts the same too.

**Changes the benchmark sees:** anything installed for the user (skills, plugins, hooks, MCP servers), T3 Code's settings, the dispatcher in this checkout, and `harness-rules/`.

**Changes it doesn't see by default:** hooks and settings kept in the repo itself, for Claude. Claude Code skips those, and the repo's `AGENTS.md`, until the user has trusted the repo. The benchmark changes no settings, so it puts the rules in Claude's prompt instead. To measure hooks in `harness-rules/`, trust the repo yourself first: do a `--dry-run` with a `--work-dir` you'll keep, run `claude` once in its `claude/harness/repo`, and use the same `--work-dir` from then on. The rules are then given twice, in the prompt and by Claude Code.

## What it leaves behind

It changes no settings. T3 Code keeps a project for each provider (`harness-bench claude`, `harness-bench codex`) with the settled threads, the dispatcher keeps a bot named `Bench` with no webhook, and the repos stay in the work folder. The projects can be deleted in T3 Code at any time; the next run adds them again.

## Adding a task

A folder in `tasks/` with a `prompt.md`, a `check.mjs` and a reference `solution/`, and a row in `TASKS` ([`lib/suite.mjs`](lib/suite.mjs)). `test/bench.test.js` makes sure the check fails on the fixture and passes on the solution. Say in the prompt everything the check looks at. A new task changes the suite's hash, so earlier results no longer compare.
