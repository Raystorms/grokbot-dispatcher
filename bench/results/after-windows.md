# Harness benchmark: after-windows

The harness (grokbot-dispatcher launching T3 Code threads, with the skills installed on the machine and repo rules) against the plain Claude Code and Codex CLIs, on the same small tasks with the same model and effort. Written by `npm run bench`; the raw runs are in [after-windows.json](after-windows.json) and how it works is in the [benchmark's README](../README.md).

Below 1× the harness took less, above 1× it took more. Group figures add up the median of each task.

## claude: claude-opus-5-6, effort low

| Tasks | Measure | Plain | Harness | Harness ÷ plain |
| --- | --- | --- | --- | --- |
| All tasks | Passed | 15/15 | 15/15 |  |
| All tasks | Wall time | 99.4 s | 217.6 s | 2.19× |
| All tasks | of which the agent's turn | 98.3 s | 107.5 s | 1.09× |
| All tasks | Model calls | 18 | 15 | 0.83× |
| All tasks | Uncached input tokens | 60.1k | 175.7k | 2.92× |
| All tasks | Cached input tokens | 467.0k | 780.7k | 1.67× |
| All tasks | Output tokens | 8925 | 9305 | 1.04× |
| Single-edit fixes | Passed | 9/9 | 9/9 |  |
| Single-edit fixes | Wall time | 46.6 s | 92.2 s | 1.98× |
| Single-edit fixes | of which the agent's turn | 45.8 s | 49.5 s | 1.08× |
| Single-edit fixes | Model calls | 12 | 9 | 0.75× |
| Single-edit fixes | Uncached input tokens | 31.4k | 101.4k | 3.22× |
| Single-edit fixes | Cached input tokens | 309.7k | 463.5k | 1.50× |
| Single-edit fixes | Output tokens | 3464 | 3367 | 0.97× |
| Tasks with independent parts | Passed | 6/6 | 6/6 |  |
| Tasks with independent parts | Wall time | 52.9 s | 125.4 s | 2.37× |
| Tasks with independent parts | of which the agent's turn | 52.5 s | 58.0 s | 1.11× |
| Tasks with independent parts | Model calls | 6 | 6 | 1.00× |
| Tasks with independent parts | Uncached input tokens | 28.7k | 74.3k | 2.59× |
| Tasks with independent parts | Cached input tokens | 157.3k | 317.1k | 2.02× |
| Tasks with independent parts | Output tokens | 5461 | 5938 | 1.09× |

Before doing anything, the agent's first model call held 26.6k tokens on the plain side and 58.0k on the harness side. The harness's own time around the agent's turn (launching, the worktree, noticing the end) was 14.3 s per run at the median, 4.9 s to 66.3 s.

| Task | Side | Passed | Wall time, median (range) | Calls | Uncached input | Cached input | Output | Wrote tests | Used subagents |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| split-remainder | plain | 3/3 | 16.8 s (16–17) | 4 | 9775 | 102.3k | 1210 | 3/3 | 0/3 |
| split-remainder | harness | 3/3 | 30.7 s (31–31) | 3 | 33.5k | 152.6k | 1118 | 3/3 | 0/3 |
| report-last-day | plain | 3/3 | 14.7 s (14–16) | 4 | 11.4k | 104.4k | 1084 | 3/3 | 0/3 |
| report-last-day | harness | 3/3 | 30.7 s (31–31) | 3 | 34.5k | 155.8k | 1137 | 3/3 | 0/3 |
| csv-quotes | plain | 3/3 | 15.1 s (15–17) | 4 | 10.2k | 103.0k | 1170 | 3/3 | 0/3 |
| csv-quotes | harness | 3/3 | 30.8 s (31–31) | 3 | 33.4k | 155.2k | 1112 | 3/3 | 0/3 |
| three-fixes | plain | 3/3 | 22.0 s (20–23) | 3 | 14.2k | 78.6k | 2139 | 3/3 | 0/3 |
| three-fixes | harness | 3/3 | 30.8 s (31–31) | 3 | 36.8k | 158.4k | 2331 | 3/3 | 0/3 |
| three-features | plain | 3/3 | 30.9 s (30–31) | 3 | 14.5k | 78.7k | 3322 | 3/3 | 0/3 |
| three-features | harness | 3/3 | 94.6 s (95–99) | 3 | 37.6k | 158.7k | 3607 | 3/3 | 0/3 |

## codex: gpt-6.3-astra, effort medium

| Tasks | Measure | Plain | Harness | Harness ÷ plain |
| --- | --- | --- | --- | --- |
| All tasks | Passed | 15/15 | 15/15 |  |
| All tasks | Wall time | 160.2 s | 474.8 s | 2.96× |
| All tasks | of which the agent's turn | 159.3 s | 195.2 s | 1.22× |
| All tasks | Model calls | 25 | 25 | 1.00× |
| All tasks | Uncached input tokens | 43.5k | 120.5k | 2.77× |
| All tasks | Cached input tokens | 377.2k | 455.7k | 1.21× |
| All tasks | Output tokens | 4609 | 4771 | 1.04× |
| Single-edit fixes | Passed | 9/9 | 9/9 |  |
| Single-edit fixes | Wall time | 74.3 s | 285.1 s | 3.84× |
| Single-edit fixes | of which the agent's turn | 73.8 s | 91.3 s | 1.24× |
| Single-edit fixes | Model calls | 15 | 14 | 0.93× |
| Single-edit fixes | Uncached input tokens | 23.1k | 69.3k | 3.00× |
| Single-edit fixes | Cached input tokens | 220.4k | 244.5k | 1.11× |
| Single-edit fixes | Output tokens | 1731 | 1678 | 0.97× |
| Tasks with independent parts | Passed | 6/6 | 6/6 |  |
| Tasks with independent parts | Wall time | 85.9 s | 189.7 s | 2.21× |
| Tasks with independent parts | of which the agent's turn | 85.6 s | 103.8 s | 1.21× |
| Tasks with independent parts | Model calls | 10 | 11 | 1.10× |
| Tasks with independent parts | Uncached input tokens | 20.3k | 51.2k | 2.52× |
| Tasks with independent parts | Cached input tokens | 156.8k | 211.2k | 1.35× |
| Tasks with independent parts | Output tokens | 2878 | 3093 | 1.07× |

Before doing anything, the agent's first model call held 15.3k tokens on the plain side and 21.6k on the harness side. The harness's own time around the agent's turn (launching, the worktree, noticing the end) was 62.0 s per run at the median, 37.3 s to 69.0 s.

| Task | Side | Passed | Wall time, median (range) | Calls | Uncached input | Cached input | Output | Wrote tests | Used subagents |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| split-remainder | plain | 3/3 | 22.6 s (22–34) | 5 | 7296 | 73.6k | 491 | 3/3 | 0/3 |
| split-remainder | harness | 3/3 | 95.0 s (95–96) | 4 | 22.9k | 66.2k | 439 | 3/3 | 0/3 |
| report-last-day | plain | 3/3 | 26.5 s (25–27) | 5 | 8010 | 73.9k | 645 | 3/3 | 0/3 |
| report-last-day | harness | 3/3 | 94.9 s (95–95) | 5 | 23.4k | 89.4k | 633 | 3/3 | 0/3 |
| csv-quotes | plain | 3/3 | 25.2 s (23–25) | 5 | 7821 | 72.9k | 595 | 3/3 | 0/3 |
| csv-quotes | harness | 3/3 | 95.3 s (94–96) | 5 | 23.0k | 88.8k | 606 | 3/3 | 0/3 |
| three-fixes | plain | 3/3 | 38.7 s (38–40) | 5 | 10.3k | 78.3k | 1193 | 3/3 | 0/3 |
| three-fixes | harness | 3/3 | 95.2 s (95–96) | 6 | 25.0k | 116.2k | 1206 | 3/3 | 0/3 |
| three-features | plain | 3/3 | 47.1 s (46–52) | 5 | 9996 | 78.6k | 1685 | 3/3 | 0/3 |
| three-features | harness | 3/3 | 94.5 s (94–95) | 5 | 26.2k | 95.0k | 1887 | 3/3 | 0/3 |

## Method

- 5 tasks on a small throwaway Node repo, 3 runs of each on each side: `split-remainder`, `report-last-day`, `csv-quotes`, `three-fixes` (3 independent parts), `three-features` (3 independent parts).
- Every run starts in a new worktree and a new session. A run passes when a check the agent never sees and the repo's own tests both pass.
- **Plain** is `claude -p` or `codex exec` without the user's settings, instructions, skills, plugins or MCP servers, on a repo with no rules file. **Harness** is `grokbot-dispatcher launch --worktree --wait` into T3 Code, with whatever the machine has installed, on the same repo with an `AGENTS.md`. Both have full access and get the same task text.
- Wall time runs from asking for the work to its end, the worktree included. Tokens come from each CLI's own session files, read the same way for both sides, subagents included.
- The sides take turns going first. The Claude and Codex runs go on at the same time, one run of each at a time.

Environment: win32 x64, 12 cores, Node v26.7.0; T3 Code 0.1.19-nightly.20261231.7098; claude CLI 2.1.358 (plain) and 2.1.358 (harness); codex CLI 0.179.0 (plain) and 0.179.0 (harness). Run on 2027-01-01. Suite `7cc808ae30b1`, harness rules `d42461e86e92`, dispatcher `ce2c5f5a9425`.

## Caveats

- 3 runs per case is few: read small differences as noise, and look at the range next to each median.
- The tasks are small, which is where fixed overhead shows most. Nothing here says how the two compare on long work.
- The dispatcher's pull request and review loop is off (`--review off`), because the throwaway repo has no host. Real launches spend more time and tokens on it, and may catch more.
- The harness side is this machine's own setup: another machine's skills, plugins and MCP servers give other numbers.
- Claude Code loads a repo's `AGENTS.md` only in a repo the user has trusted, and the benchmark changes no settings, so the harness's Claude prompt carries the rules inline. Hooks and settings kept in the repo itself would be skipped the same way; ones installed for the user do run.
- The plain Codex side still sees the connectors and skills that come with its ChatGPT account.
- Other work on the machine and the providers' own load are in the wall times. T3's small calls for thread titles are not in the tokens.
