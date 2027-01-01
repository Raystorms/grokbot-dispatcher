# Harness benchmark: before

The harness (grokbot-dispatcher launching T3 Code threads, with the skills installed on the machine and repo rules) against the plain Claude Code and Codex CLIs, on the same small tasks with the same model and effort. Written by `npm run bench`; the raw runs are in [before.json](before.json) and how it works is in the [benchmark's README](../README.md).

Below 1× the harness took less, above 1× it took more. Group figures add up the median of each task.

## claude: claude-opus-5-6, effort low

| Tasks | Measure | Plain | Harness | Harness ÷ plain |
| --- | --- | --- | --- | --- |
| All tasks | Passed | 15/15 | 15/15 |  |
| All tasks | Wall time | 90.3 s | 118.3 s | 1.31× |
| All tasks | of which the agent's turn | 90.0 s | 96.0 s | 1.07× |
| All tasks | Model calls | 18 | 16 | 0.89× |
| All tasks | Uncached input tokens | 58.1k | 179.6k | 3.09× |
| All tasks | Cached input tokens | 360.4k | 842.0k | 2.34× |
| All tasks | Output tokens | 8805 | 10.2k | 1.15× |
| Single-edit fixes | Passed | 9/9 | 9/9 |  |
| Single-edit fixes | Wall time | 42.8 s | 56.2 s | 1.31× |
| Single-edit fixes | of which the agent's turn | 42.7 s | 42.0 s | 0.98× |
| Single-edit fixes | Model calls | 12 | 10 | 0.83× |
| Single-edit fixes | Uncached input tokens | 30.7k | 102.2k | 3.33× |
| Single-edit fixes | Cached input tokens | 238.8k | 528.1k | 2.21× |
| Single-edit fixes | Output tokens | 3393 | 3867 | 1.14× |
| Tasks with independent parts | Passed | 6/6 | 6/6 |  |
| Tasks with independent parts | Wall time | 47.5 s | 62.2 s | 1.31× |
| Tasks with independent parts | of which the agent's turn | 47.4 s | 54.0 s | 1.14× |
| Tasks with independent parts | Model calls | 6 | 6 | 1.00× |
| Tasks with independent parts | Uncached input tokens | 27.4k | 77.4k | 2.82× |
| Tasks with independent parts | Cached input tokens | 121.7k | 313.9k | 2.58× |
| Tasks with independent parts | Output tokens | 5412 | 6300 | 1.16× |

Before doing anything, the agent's first model call held 20.6k tokens on the plain side and 53.4k on the harness side. The harness's own time around the agent's turn (launching, the worktree, noticing the end) was 3.9 s per run at the median, 2.2 s to 26.5 s.

| Task | Side | Passed | Wall time, median (range) | Calls | Uncached input | Cached input | Output | Wrote tests | Used subagents |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| split-remainder | plain | 3/3 | 15.8 s (14–17) | 4 | 9734 | 79.0k | 1221 | 3/3 | 0/3 |
| split-remainder | harness | 3/3 | 18.6 s (18–44) | 4 | 33.9k | 219.6k | 1304 | 3/3 | 0/3 |
| report-last-day | plain | 3/3 | 13.5 s (12–14) | 4 | 11.2k | 80.6k | 1038 | 3/3 | 0/3 |
| report-last-day | harness | 3/3 | 19.3 s (16–24) | 3 | 34.6k | 155.0k | 1323 | 3/3 | 0/3 |
| csv-quotes | plain | 3/3 | 13.5 s (12–15) | 4 | 9759 | 79.2k | 1134 | 3/3 | 0/3 |
| csv-quotes | harness | 3/3 | 18.3 s (16–19) | 3 | 33.8k | 153.6k | 1240 | 3/3 | 0/3 |
| three-fixes | plain | 3/3 | 19.4 s (19–20) | 3 | 13.0k | 60.8k | 1992 | 3/3 | 0/3 |
| three-fixes | harness | 3/3 | 26.0 s (23–29) | 3 | 38.0k | 156.7k | 2296 | 3/3 | 0/3 |
| three-features | plain | 3/3 | 28.1 s (27–31) | 3 | 14.4k | 60.9k | 3420 | 3/3 | 0/3 |
| three-features | harness | 3/3 | 36.2 s (35–43) | 3 | 39.3k | 157.2k | 4004 | 3/3 | 0/3 |

## codex: gpt-6.3-astra, effort medium

| Tasks | Measure | Plain | Harness | Harness ÷ plain |
| --- | --- | --- | --- | --- |
| All tasks | Passed | 15/15 | 15/15 |  |
| All tasks | Wall time | 150.3 s | 172.3 s | 1.15× |
| All tasks | of which the agent's turn | 149.9 s | 155.9 s | 1.04× |
| All tasks | Model calls | 24 | 24 | 1.00× |
| All tasks | Uncached input tokens | 43.0k | 69.2k | 1.61× |
| All tasks | Cached input tokens | 346.9k | 448.5k | 1.29× |
| All tasks | Output tokens | 4573 | 4828 | 1.06× |
| Single-edit fixes | Passed | 9/9 | 9/9 |  |
| Single-edit fixes | Wall time | 70.2 s | 82.6 s | 1.18× |
| Single-edit fixes | of which the agent's turn | 70.0 s | 73.3 s | 1.05× |
| Single-edit fixes | Model calls | 15 | 15 | 1.00× |
| Single-edit fixes | Uncached input tokens | 22.9k | 37.6k | 1.64× |
| Single-edit fixes | Cached input tokens | 214.1k | 279.6k | 1.31× |
| Single-edit fixes | Output tokens | 1705 | 1798 | 1.05× |
| Tasks with independent parts | Passed | 6/6 | 6/6 |  |
| Tasks with independent parts | Wall time | 80.1 s | 89.7 s | 1.12× |
| Tasks with independent parts | of which the agent's turn | 79.9 s | 82.7 s | 1.03× |
| Tasks with independent parts | Model calls | 9 | 9 | 1.00× |
| Tasks with independent parts | Uncached input tokens | 20.1k | 31.5k | 1.57× |
| Tasks with independent parts | Cached input tokens | 132.9k | 168.9k | 1.27× |
| Tasks with independent parts | Output tokens | 2868 | 3030 | 1.06× |

Before doing anything, the agent's first model call held 14.7k tokens on the plain side and 20.2k on the harness side. The harness's own time around the agent's turn (launching, the worktree, noticing the end) was 4.3 s per run at the median, 2.6 s to 30.0 s.

| Task | Side | Passed | Wall time, median (range) | Calls | Uncached input | Cached input | Output | Wrote tests | Used subagents |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| split-remainder | plain | 3/3 | 22.2 s (22–23) | 5 | 7483 | 71.1k | 527 | 3/3 | 0/3 |
| split-remainder | harness | 3/3 | 26.3 s (24–29) | 5 | 10.8k | 94.8k | 511 | 3/3 | 0/3 |
| report-last-day | plain | 3/3 | 23.7 s (23–25) | 5 | 8062 | 72.1k | 583 | 3/3 | 0/3 |
| report-last-day | harness | 3/3 | 30.0 s (29–76) | 5 | 11.3k | 95.4k | 684 | 3/3 | 0/3 |
| csv-quotes | plain | 3/3 | 24.2 s (19–26) | 5 | 7338 | 70.8k | 595 | 3/3 | 0/3 |
| csv-quotes | harness | 3/3 | 26.3 s (26–33) | 5 | 15.5k | 89.4k | 603 | 3/3 | 0/3 |
| three-fixes | plain | 3/3 | 35.5 s (35–38) | 5 | 10.4k | 76.5k | 1190 | 3/3 | 0/3 |
| three-fixes | harness | 3/3 | 42.4 s (40–45) | 5 | 12.4k | 97.6k | 1272 | 3/3 | 0/3 |
| three-features | plain | 3/3 | 44.6 s (43–47) | 4 | 9637 | 56.4k | 1678 | 3/3 | 0/3 |
| three-features | harness | 3/3 | 47.4 s (47–52) | 4 | 19.1k | 71.3k | 1758 | 3/3 | 0/3 |

## Method

- 5 tasks on a small throwaway Node repo, 3 runs of each on each side: `split-remainder`, `report-last-day`, `csv-quotes`, `three-fixes` (3 independent parts), `three-features` (3 independent parts).
- Every run starts in a new worktree and a new session. A run passes when a check the agent never sees and the repo's own tests both pass.
- **Plain** is `claude -p` or `codex exec` without the user's settings, instructions, skills, plugins or MCP servers, on a repo with no rules file. **Harness** is `grokbot-dispatcher launch --worktree --wait` into T3 Code, with whatever the machine has installed, on the same repo with an `AGENTS.md`. Both have full access and get the same task text.
- Wall time runs from asking for the work to its end, the worktree included. Tokens come from each CLI's own session files, read the same way for both sides, subagents included.
- The sides take turns going first. The Claude and Codex runs go on at the same time, one run of each at a time.

Environment: darwin arm64, 15 cores, Node v26.15.1; T3 Code 0.1.19-nightly.20261231.7098; claude CLI 2.1.358 (plain) and 2.1.358 (harness); codex CLI 0.180.0 (plain) and 0.180.0 (harness). Run on 2027-01-01. Suite `7cc808ae30b1`, harness rules `d42461e86e92`, dispatcher `8f2d97a43e9e`.

## Caveats

- 3 runs per case is few: read small differences as noise, and look at the range next to each median.
- The tasks are small, which is where fixed overhead shows most. Nothing here says how the two compare on long work.
- The dispatcher's pull request and review loop is off (`--review off`), because the throwaway repo has no host. Real launches spend more time and tokens on it, and may catch more.
- The harness side is this machine's own setup: another machine's skills, plugins and MCP servers give other numbers.
- Claude Code loads a repo's `AGENTS.md` only in a repo the user has trusted, and the benchmark changes no settings, so the harness's Claude prompt carries the rules inline. Hooks and settings kept in the repo itself would be skipped the same way; ones installed for the user do run.
- The plain Codex side still sees the connectors and skills that come with its ChatGPT account.
- Other work on the machine and the providers' own load are in the wall times. The load average at the start of a run went from 7 to 80, on 15 cores. A busy machine slows the harness's own time most, as the plain side has nearly none. T3's small calls for thread titles are not in the tokens.
