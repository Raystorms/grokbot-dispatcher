# Harness benchmark: after

The harness (grokbot-dispatcher launching T3 Code threads, with the skills installed on the machine and repo rules) against the plain Claude Code and Codex CLIs, on the same small tasks with the same model and effort. Written by `npm run bench`; the raw runs are in [after.json](after.json) and how it works is in the [benchmark's README](../README.md).

Below 1× the harness took less, above 1× it took more. Group figures add up the median of each task.

## claude: claude-opus-5-6, effort low

| Tasks | Measure | Plain | Harness | Harness ÷ plain |
| --- | --- | --- | --- | --- |
| All tasks | Passed | 15/15 | 15/15 |  |
| All tasks | Wall time | 89.9 s | 128.0 s | 1.42× |
| All tasks | of which the agent's turn | 89.6 s | 97.1 s | 1.08× |
| All tasks | Model calls | 18 | 16 | 0.89× |
| All tasks | Uncached input tokens | 58.4k | 180.5k | 3.09× |
| All tasks | Cached input tokens | 360.2k | 841.1k | 2.33× |
| All tasks | Output tokens | 8863 | 10.2k | 1.15× |
| Single-edit fixes | Passed | 9/9 | 9/9 |  |
| Single-edit fixes | Wall time | 41.3 s | 64.2 s | 1.55× |
| Single-edit fixes | of which the agent's turn | 41.2 s | 44.3 s | 1.08× |
| Single-edit fixes | Model calls | 12 | 10 | 0.83× |
| Single-edit fixes | Uncached input tokens | 30.3k | 102.4k | 3.38× |
| Single-edit fixes | Cached input tokens | 238.5k | 527.4k | 2.21× |
| Single-edit fixes | Output tokens | 3331 | 3739 | 1.12× |
| Tasks with independent parts | Passed | 6/6 | 6/6 |  |
| Tasks with independent parts | Wall time | 48.5 s | 63.8 s | 1.32× |
| Tasks with independent parts | of which the agent's turn | 48.4 s | 52.7 s | 1.09× |
| Tasks with independent parts | Model calls | 6 | 6 | 1.00× |
| Tasks with independent parts | Uncached input tokens | 28.1k | 78.1k | 2.78× |
| Tasks with independent parts | Cached input tokens | 121.7k | 313.7k | 2.58× |
| Tasks with independent parts | Output tokens | 5532 | 6471 | 1.17× |

Before doing anything, the agent's first model call held 20.6k tokens on the plain side and 53.4k on the harness side. The harness's own time around the agent's turn (launching, the worktree, noticing the end) was 3.6 s per run at the median, 2.4 s to 19.4 s.

| Task | Side | Passed | Wall time, median (range) | Calls | Uncached input | Cached input | Output | Wrote tests | Used subagents |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| split-remainder | plain | 3/3 | 15.5 s (15–16) | 4 | 9324 | 78.8k | 1229 | 3/3 | 0/3 |
| split-remainder | harness | 3/3 | 19.8 s (17–25) | 3 | 33.7k | 153.4k | 1198 | 3/3 | 0/3 |
| report-last-day | plain | 3/3 | 12.8 s (12–14) | 4 | 11.3k | 80.5k | 1081 | 3/3 | 0/3 |
| report-last-day | harness | 3/3 | 16.8 s (14–18) | 3 | 34.4k | 154.3k | 1310 | 3/3 | 0/3 |
| csv-quotes | plain | 3/3 | 13.1 s (12–14) | 4 | 9730 | 79.3k | 1021 | 3/3 | 0/3 |
| csv-quotes | harness | 3/3 | 27.6 s (14–30) | 4 | 34.2k | 219.6k | 1231 | 3/3 | 0/3 |
| three-fixes | plain | 3/3 | 19.8 s (18–20) | 3 | 13.8k | 60.8k | 2028 | 3/3 | 0/3 |
| three-fixes | harness | 3/3 | 23.4 s (23–26) | 3 | 38.5k | 156.7k | 2421 | 3/3 | 0/3 |
| three-features | plain | 3/3 | 28.7 s (28–29) | 3 | 14.3k | 60.9k | 3504 | 3/3 | 0/3 |
| three-features | harness | 3/3 | 40.4 s (37–51) | 3 | 39.7k | 157.0k | 4050 | 3/3 | 0/3 |

## codex: gpt-6.3-astra, effort medium

| Tasks | Measure | Plain | Harness | Harness ÷ plain |
| --- | --- | --- | --- | --- |
| All tasks | Passed | 15/15 | 15/15 |  |
| All tasks | Wall time | 151.7 s | 166.8 s | 1.10× |
| All tasks | of which the agent's turn | 151.5 s | 149.7 s | 0.99× |
| All tasks | Model calls | 24 | 23 | 0.96× |
| All tasks | Uncached input tokens | 43.6k | 81.8k | 1.88× |
| All tasks | Cached input tokens | 348.6k | 408.5k | 1.17× |
| All tasks | Output tokens | 4571 | 4696 | 1.03× |
| Single-edit fixes | Passed | 9/9 | 9/9 |  |
| Single-edit fixes | Wall time | 75.0 s | 78.7 s | 1.05× |
| Single-edit fixes | of which the agent's turn | 74.9 s | 68.8 s | 0.92× |
| Single-edit fixes | Model calls | 15 | 14 | 0.93× |
| Single-edit fixes | Uncached input tokens | 23.5k | 44.7k | 1.90× |
| Single-edit fixes | Cached input tokens | 215.3k | 246.1k | 1.14× |
| Single-edit fixes | Output tokens | 1743 | 1723 | 0.99× |
| Tasks with independent parts | Passed | 6/6 | 6/6 |  |
| Tasks with independent parts | Wall time | 76.7 s | 88.1 s | 1.15× |
| Tasks with independent parts | of which the agent's turn | 76.6 s | 80.9 s | 1.06× |
| Tasks with independent parts | Model calls | 9 | 9 | 1.00× |
| Tasks with independent parts | Uncached input tokens | 20.0k | 37.1k | 1.85× |
| Tasks with independent parts | Cached input tokens | 133.2k | 162.4k | 1.22× |
| Tasks with independent parts | Output tokens | 2828 | 2973 | 1.05× |

Before doing anything, the agent's first model call held 14.7k tokens on the plain side and 20.2k on the harness side. The harness's own time around the agent's turn (launching, the worktree, noticing the end) was 3.1 s per run at the median, 2.3 s to 14.2 s.

| Task | Side | Passed | Wall time, median (range) | Calls | Uncached input | Cached input | Output | Wrote tests | Used subagents |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| split-remainder | plain | 3/3 | 26.5 s (22–30) | 5 | 7476 | 71.2k | 517 | 3/3 | 0/3 |
| split-remainder | harness | 3/3 | 22.0 s (22–25) | 4 | 12.0k | 68.4k | 496 | 3/3 | 0/3 |
| report-last-day | plain | 3/3 | 24.7 s (24–25) | 5 | 8504 | 73.0k | 605 | 3/3 | 0/3 |
| report-last-day | harness | 3/3 | 29.5 s (25–35) | 5 | 10.8k | 94.6k | 630 | 3/3 | 0/3 |
| csv-quotes | plain | 3/3 | 23.9 s (22–26) | 5 | 7538 | 71.2k | 621 | 3/3 | 0/3 |
| csv-quotes | harness | 3/3 | 27.3 s (25–43) | 5 | 21.9k | 83.2k | 597 | 3/3 | 0/3 |
| three-fixes | plain | 3/3 | 34.4 s (34–35) | 5 | 10.1k | 76.0k | 1165 | 3/3 | 0/3 |
| three-fixes | harness | 3/3 | 38.9 s (36–51) | 5 | 23.5k | 86.3k | 1191 | 3/3 | 0/3 |
| three-features | plain | 3/3 | 42.2 s (40–43) | 4 | 9893 | 57.3k | 1663 | 3/3 | 0/3 |
| three-features | harness | 3/3 | 49.2 s (48–53) | 4 | 13.6k | 76.1k | 1782 | 3/3 | 0/3 |

## Method

- 5 tasks on a small throwaway Node repo, 3 runs of each on each side: `split-remainder`, `report-last-day`, `csv-quotes`, `three-fixes` (3 independent parts), `three-features` (3 independent parts).
- Every run starts in a new worktree and a new session. A run passes when a check the agent never sees and the repo's own tests both pass.
- **Plain** is `claude -p` or `codex exec` without the user's settings, instructions, skills, plugins or MCP servers, on a repo with no rules file. **Harness** is `grokbot-dispatcher launch --worktree --wait` into T3 Code, with whatever the machine has installed, on the same repo with an `AGENTS.md`. Both have full access and get the same task text.
- Wall time runs from asking for the work to its end, the worktree included. Tokens come from each CLI's own session files, read the same way for both sides, subagents included.
- The sides take turns going first. The Claude and Codex runs go on at the same time, one run of each at a time.

Environment: darwin arm64, 15 cores, Node v26.15.1; T3 Code 0.1.19-nightly.20261231.7098; claude CLI 2.1.358 (plain) and 2.1.358 (harness); codex CLI 0.180.0 (plain) and 0.180.0 (harness). Run on 2027-01-01. Suite `7cc808ae30b1`, harness rules `d42461e86e92`, dispatcher `ce2c5f5a9425`.

## Caveats

- 3 runs per case is few: read small differences as noise, and look at the range next to each median.
- The tasks are small, which is where fixed overhead shows most. Nothing here says how the two compare on long work.
- The dispatcher's pull request and review loop is off (`--review off`), because the throwaway repo has no host. Real launches spend more time and tokens on it, and may catch more.
- The harness side is this machine's own setup: another machine's skills, plugins and MCP servers give other numbers.
- Claude Code loads a repo's `AGENTS.md` only in a repo the user has trusted, and the benchmark changes no settings, so the harness's Claude prompt carries the rules inline. Hooks and settings kept in the repo itself would be skipped the same way; ones installed for the user do run.
- The plain Codex side still sees the connectors and skills that come with its ChatGPT account.
- Other work on the machine and the providers' own load are in the wall times. The load average at the start of a run went from 7 to 103, on 15 cores. A busy machine slows the harness's own time most, as the plain side has nearly none. T3's small calls for thread titles are not in the tokens.
