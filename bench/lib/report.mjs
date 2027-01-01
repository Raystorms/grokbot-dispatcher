/** The middle value (the mean of the middle two), or null for none. */
export function median(values) {
  const sorted = values.filter((value) => value !== null && value !== undefined).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export const SIDES = ["plain", "harness"];
const METRICS = ["wallMs", "agentMs", "freshInput", "cachedInput", "output", "modelCalls", "startContext"];
const FROM_USAGE = new Set(["freshInput", "cachedInput", "output", "modelCalls", "startContext"]);
const metric = (run, name) => (FROM_USAGE.has(name) ? run.usage?.[name] : run[name]) ?? null;

/** One task on one side: how many runs passed, and each metric's median over the runs that finished their turn. */
function cellOf(runs) {
  const finished = runs.filter((run) => !run.error);
  const walls = finished.map((run) => run.wallMs);
  return {
    runs: runs.length,
    passed: runs.filter((run) => run.passed).length,
    finished: finished.length,
    wroteTests: runs.filter((run) => run.wroteTests).length,
    subagentRuns: finished.filter((run) => run.usage?.subagents > 0).length,
    wallRange: walls.length ? [Math.min(...walls), Math.max(...walls)] : null,
    median: Object.fromEntries(METRICS.map((name) => [name, median(finished.map((run) => metric(run, name)))])),
  };
}

/** A side's tasks together: counts added up, and the sum of the per-task medians (null if a task has none). */
function totalOf(cells) {
  const add = (values) => (values.some((value) => value === null) ? null : values.reduce((a, b) => a + b, 0));
  const counts = Object.fromEntries(["runs", "passed", "finished", "wroteTests", "subagentRuns"].map((name) => [name, add(cells.map((cell) => cell[name]))]));
  return { ...counts, sumOfMedians: Object.fromEntries(METRICS.filter((name) => name !== "startContext").map((name) => [name, add(cells.map((cell) => cell.median[name]))])), startContext: median(cells.map((cell) => cell.median.startContext)) };
}

/** `{ <provider>: { tasks: { <task>: { plain, harness } }, groups: { single, parts, all: { plain, harness } } } }` from the raw runs. */
export function summarize({ config, runs }) {
  return Object.fromEntries(config.comparisons.map(({ provider }) => {
    const cells = Object.fromEntries(config.tasks.map(({ id }) => [id, Object.fromEntries(SIDES.map((side) => [side, cellOf(runs.filter((run) => run.provider === provider && run.task === id && run.side === side))]))]));
    const group = (keep) => {
      const ids = config.tasks.filter(keep).map((task) => task.id);
      return ids.length ? Object.fromEntries(SIDES.map((side) => [side, totalOf(ids.map((id) => cells[id][side]))])) : null;
    };
    return [provider, { tasks: cells, groups: { single: group((task) => task.parts === 1), parts: group((task) => task.parts > 1), all: group(() => true) } }];
  }));
}

const seconds = (ms) => (ms === null ? "–" : `${(ms / 1000).toFixed(1)} s`);
const count = (value) => (value === null ? "–" : value >= 10_000 ? `${(value / 1000).toFixed(1)}k` : String(Math.round(value)));
const change = (from, to) => (from && to !== null ? `${(to / from).toFixed(2)}×` : "–");
const table = (head, rows) => [head, head.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n");

const GROUPS = { all: "All tasks", single: "Single-edit fixes", parts: "Tasks with independent parts" };

/** The smallest and largest of `values`, shown by `show`, or null for none. */
const rangeText = (values, show) => (values.length ? `${show(Math.min(...values))} to ${show(Math.max(...values))}` : null);

/** What the harness adds around the agent's turn: launching, the worktree, and noticing the end. */
function ownTimeText(runs) {
  const own = runs.filter((run) => run.side === "harness" && !run.error && run.agentMs !== null).map((run) => run.wallMs - run.agentMs);
  return own.length ? `The harness's own time around the agent's turn (launching, the worktree, noticing the end) was ${seconds(median(own))} per run at the median, ${rangeText(own, seconds)}.` : "";
}

function harnessText(runs) {
  const live = runs.filter((r) => r.context);
  if (!live.length) return "";
  const routed = live.filter((r) => r.context.rules.length);
  const mid = (fn) => median(routed.filter((r) => !r.error).map(fn));
  const lines = [
    `Routed fixture rules in ${routed.length}/${live.length} harness runs. Median injected rule text was ${count(mid((r) => r.context.ruleBytes))} of ${live[0].context.allRuleBytes} UTF-8 bytes. Total hook context per root session, including framing and fleet notes, was ${count(mid((r) => r.context.contextBytes))} bytes at the median (– when unavailable).`,
    `Median time before the turn was ${seconds(mid((r) => r.beforeMs))} and after it was ${seconds(mid((r) => r.afterMs))}.`,
  ];
  const attempts = runs.filter((r) => r.side === "harness" && r.batch);
  if (attempts.length) {
    const on = (side) => runs.filter((r) => !r.error && r.batch && r.side === side).map((r) => r.batch);
    const queued = on("harness");
    const longest = queued.map((b) => Math.max(...b.jobs.map((j) => j.waitedMs ?? 0)));
    lines.push(`Report batches (measured separately from wall time) contended in ${attempts.filter((r) => r.batch.contended).length}/${attempts.length} harness runs. Median batch time was ${seconds(median(on("plain").map((b) => b.ms)))} plain and ${seconds(median(queued.map((b) => b.ms)))} queued. Median longest queue wait was ${seconds(median(longest))}.`);
  }
  return "\n\n" + lines.join(" ");
}

function comparisonText({ provider, model, effort }, { tasks, groups }, runs) {
  const groupRows = Object.entries(GROUPS).filter(([key]) => groups[key]).flatMap(([key, name]) => {
    const { plain, harness } = groups[key];
    const row = (label, pick, show) => [name, label, show(pick(plain)), show(pick(harness)), change(pick(plain), pick(harness))];
    return [
      [name, "Passed", `${plain.passed}/${plain.runs}`, `${harness.passed}/${harness.runs}`, ""],
      row("Wall time", (side) => side.sumOfMedians.wallMs, seconds),
      row("of which the agent's turn", (side) => side.sumOfMedians.agentMs, seconds),
      row("Model calls", (side) => side.sumOfMedians.modelCalls, count),
      row("Uncached input tokens", (side) => side.sumOfMedians.freshInput, count),
      row("Cached input tokens", (side) => side.sumOfMedians.cachedInput, count),
      row("Output tokens", (side) => side.sumOfMedians.output, count),
    ];
  });
  const taskRows = Object.entries(tasks).flatMap(([id, cell]) =>
    SIDES.map((side) => {
      const { passed, runs, wallRange, wroteTests, subagentRuns, median: mid } = cell[side];
      const range = wallRange ? ` (${wallRange.map((ms) => (ms / 1000).toFixed(0)).join("–")})` : "";
      return [id, side, `${passed}/${runs}`, `${seconds(mid.wallMs)}${range}`, count(mid.modelCalls), count(mid.freshInput), count(mid.cachedInput), count(mid.output), `${wroteTests}/${runs}`, `${subagentRuns}/${runs}`];
    }),
  );
  const { plain, harness } = groups.all;
  return `## ${provider}: ${model}, effort ${effort}

${table(["Tasks", "Measure", "Plain", "Harness", "Harness ÷ plain"], groupRows)}

Before doing anything, the agent's first model call held ${count(plain.startContext)} tokens on the plain side and ${count(harness.startContext)} on the harness side. ${ownTimeText(runs)}${harnessText(runs)}

${table(["Task", "Side", "Passed", "Wall time, median (range)", "Calls", "Uncached input", "Cached input", "Output", "Wrote tests", "Used subagents"], taskRows)}
`;
}

/** The markdown summary of a results file. */
export function renderReport(results) {
  const { label, config, environment, runs } = results;
  const routed = results.schema >= 2;
  const caveats = routed ? [
    "- Fixture bytes cover the current context since the last clear or compaction. Total hook bytes cover the entire root session. Missing or mismatched root model or effort excludes a run. Helper selections may differ.",
    ...(config.comparisons.length > 1 && config.tasks.some((task) => task.batch) ? ["- A report batch may add CPU load during the other provider's timed turn."] : []),
  ] : [];
  const summary = summarize(results);
  const lost = runs.filter((run) => run.error);
  const noUsage = runs.filter((run) => !run.error && !run.usage).length;
  const days = [...new Set(runs.map((run) => run.at.slice(0, 10)))].sort().join(", ");
  const load = rangeText(runs.map((run) => run.load).filter((value) => value !== null), (value) => value.toFixed(0));
  const list = (values) => (values.length ? values.join(", ") : "unknown");
  return `# Harness benchmark: ${label}

The harness (grokbot-dispatcher launching T3 Code threads, with the skills installed on the machine and repo rules) against the plain Claude Code and Codex CLIs, on the same small tasks with the same model and effort. Written by \`npm run bench\`; the raw runs are in [${label}.json](${label}.json) and how it works is in the [benchmark's README](../README.md).

Below 1× the harness took less, above 1× it took more. Group figures add up the median of each task.

${config.comparisons.map((comparison) => comparisonText(comparison, summary[comparison.provider], runs.filter((run) => run.provider === comparison.provider))).join("\n")}
## Method

- ${config.tasks.length} tasks on a small throwaway Node repo, ${config.reps} runs of each on each side: ${config.tasks.map((task) => `\`${task.id}\`${task.parts > 1 ? ` (${task.parts} independent parts)` : ""}`).join(", ")}.
- Every run starts in a new worktree and a new session. A run passes when a check the agent never sees and the repo's own tests both pass.
- **Plain** is \`claude -p\` or \`codex exec\` without the user's settings, instructions, skills, plugins or MCP servers, on a repo with no rules file. **Harness** is \`grokbot-dispatcher launch --worktree --wait\` into T3 Code, with whatever the machine has installed, on the same repo with ${routed ? "rules in \`.grokbot-dispatcher/rules.json\`" : "an \`AGENTS.md\`"}. Both have full access and get the same task text.
- Wall time runs from asking for the work to its end, the worktree included. Tokens come from each CLI's own session files, read the same way for both sides, subagents included.
- The sides take turns going first. ${config.comparisons.length > 1 ? "The Claude and Codex runs go on at the same time, one run of each at a time." : "One run at a time."}

Environment: ${environment.platform} ${environment.arch}, ${environment.cores} cores, Node ${environment.node}; T3 Code ${environment.t3}; ${config.comparisons.map(({ provider }) => `${provider} CLI ${SIDES.map((side) => `${list(environment.cli[provider]?.[side] ?? [])} (${side})`).join(" and ")}`).join("; ")}. Run on ${days}. Suite \`${config.suite.tasks}\`, harness rules \`${config.suite.rules}\`, dispatcher \`${environment.dispatcher}\`.

## Caveats

- ${config.reps} runs per case is few: read small differences as noise, and look at the range next to each median.
- The tasks are small, which is where fixed overhead shows most. Nothing here says how the two compare on long work.
- The dispatcher's pull request and review loop is off (\`--review off\`), because the throwaway repo has no host. Real launches spend more time and tokens on it, and may catch more.
- The harness side is this machine's own setup: another machine's skills, plugins and MCP servers give other numbers.
- ${routed ? "Harness runs need evidence of routed rules to pass. The report case also requires both batch jobs to pass and the queue to serialize them." : "Claude Code loads a repo's \`AGENTS.md\` only in a repo the user has trusted, and the benchmark changes no settings, so the harness's Claude prompt carries the rules inline. Hooks and settings kept in the repo itself would be skipped the same way; ones installed for the user do run."}
- The plain Codex side still sees the connectors and skills that come with its ChatGPT account.
- Other work on the machine and the providers' own load are in the wall times.${load ? ` The load average at the start of a run went from ${load}, on ${environment.cores} cores. A busy machine slows the harness's own time most, as the plain side has nearly none.` : ""} T3's small calls for thread titles are not in the tokens.
${[
  ...caveats.map((line) => line + "\n"),
  lost.length ? `- ${lost.length} of ${runs.length} runs ${routed ? "were excluded" : "did not finish their turn"} (${[...new Set(lost.map((run) => run.error))].join(", ")}). They count as not passed and are left out of the medians.\n` : "",
  noUsage ? `- ${noUsage} finished runs have no token figures, because their session file was not found.\n` : "",
].join("")}`;
}
