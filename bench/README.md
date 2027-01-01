# Harness benchmark

Measures what the harness costs and gains against the coding CLIs as they come. The harness is grokbot-dispatcher launching T3 Code threads, with the skills installed on the machine and repo rules. Both sides do the same small tasks with the same model and effort. Run it before and after a change to the harness and compare the two.

```sh
npm run bench -- --label routed
```

Use the same command on macOS and Windows. It runs every task 3 times on each side for Claude and Codex (60 runs, the providers side by side) and writes `results/<label>.json` and `results/<label>.md` after every run. After fixing a setup problem, `--resume` retries missing runs, launch or routing errors, unverified or mismatched selections and batch infrastructure failures. It replaces those attempts and keeps agent timeouts and incorrect answers. `npm run bench -- --help` lists the options. `--dry-run` checks the setup without launching anything, so it cannot confirm live hook delivery.

The first results are in [results/before.md](results/before.md).

## What it needs

Node 22 or later and git, on macOS or Windows; `claude` and `codex` on PATH and signed in; T3 Code running, with grokbot-dispatcher's key (`auth`). `--providers claude` leaves Codex out, or the other way round.

It spends real usage: 30 agent runs on each account. Each is a task of under a minute or so.

Install the [harness hooks](../docs/harness.md#install-it-on-a-device) on both devices first. Windows Codex users with the old command need a one-time `grokbot-dispatcher harness update --trust` from the main install. Leave the compute queue enabled and run the benchmark outside any other compute job.

## What it does

1. Makes throwaway repos from [`fixture/`](fixture/) in the temp folder (`--work-dir`), one for each side. The harness's also gets [`harness-rules/`](harness-rules/).
2. For each run, makes a new worktree and gives the agent the task's `prompt.md` from [`tasks/`](tasks/). The plain side runs `claude -p` or `codex exec` without the user's settings, instructions, skills, plugins or MCP servers. The harness side runs `grokbot-dispatcher launch --worktree --review off --wait`.
3. Runs the task's `check.mjs`, which the agent never sees, and the repo's own tests. Both must pass.
4. Counts tokens from the CLIs' own session files, subagents included. `--codex-home` points to a separate T3 instance's sessions. Plain Codex always uses its own home.
5. Settles the thread and removes the worktree.

Both sides run with full access, since nobody is there to approve anything.

## Comparing two runs

Two results compare only if their `suite.tasks` hash is the same: it covers the fixture, the prompts and the checks. `suite.rules` covers `harness-rules/` and may differ, since the rules are part of the harness. Use the same machine, and keep the models and efforts the same too.

**Changes the benchmark sees:** anything installed for the user (skills, plugins, hooks, MCP servers), T3 Code's settings, the dispatcher in this checkout, and `harness-rules/`.

## Reading the measurements

Both sides get exactly the task prompt. The harness repo alone has [rules.json](harness-rules/.grokbot-dispatcher/rules.json). The installed user hooks deliver applicable rules at startup, prompt or tool use. A missing session or no fixture rules counts as `no-routed-rules`. The launch dry run resolves model aliases for both sides. An unverified or mismatched root model or effort excludes the run from comparison. Helpers can use other models. Their calls count toward totals and the JSON lists their selections separately.

The root session's `context.ruleBytes` counts UTF-8 bytes of unique fixture rule texts delivered since the last clear or compaction, compared with `allRuleBytes`. Rules still waiting for room are excluded. The hook's `contextBytes` counter includes framing, notes and fleet rules across the entire root session. It is unavailable on older installs and simultaneous hook writes can undercount. These figures are separate from first-call tokens. `beforeMs` and `afterMs` split the overhead on either side of the T3 turn.

The two providers run in parallel. A batch can add load during the other provider's turn. Use `--providers codex` or `--providers claude` for separate measurements. A queue timeout after 11 minutes or a report worker timeout after 60 seconds is an infrastructure error and excludes the run from the medians.

After `report-last-day`, two monthly reports each process five million orders through the edited code. Both sides submit the same jobs together. Plain runs them directly. Harness uses the device's compute queue with one shared report output reservation, so the jobs still contend after the queue learns their durations. Passing requires correct totals, and on the harness side a wait for that reservation with no execution overlap. The batch is timed separately from the agent comparison. The JSON includes each job's start, end and wait in milliseconds. The workload changes the tasks hash, so use a fresh label and baseline.

## What it leaves behind

It changes no settings. T3 Code keeps a project for each provider (`harness-bench claude`, `harness-bench codex`) with the settled threads, the dispatcher keeps a bot named `Bench` with no webhook, and the repos stay in the work folder. The projects can be deleted in T3 Code at any time; the next run adds them again.

## Adding a task

A folder in `tasks/` with a `prompt.md`, a `check.mjs` and a reference `solution/`, and a row in `TASKS` ([`lib/suite.mjs`](lib/suite.mjs)). `test/bench.test.js` makes sure the check fails on the fixture and passes on the solution. Say in the prompt everything the check looks at. A new task changes the suite's hash, so earlier results no longer compare.
