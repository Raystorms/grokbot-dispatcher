import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BENCH = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const FIXTURE = path.join(BENCH, "fixture");
export const RULES = path.join(BENCH, "harness-rules");

/** The tasks in the order they run; `parts` is how many independent pieces each has. */
export const TASKS = [
  { id: "split-remainder", parts: 1 },
  { id: "report-last-day", parts: 1 },
  { id: "csv-quotes", parts: 1 },
  { id: "three-fixes", parts: 3 },
  { id: "three-features", parts: 3 },
];

const text = (file) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");

/** Every file under `dir` as `{ "relative/path": text }`, sorted, with LF line endings whatever the checkout has. */
export function filesIn(dir) {
  const names = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  const files = names.map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/")).sort();
  return Object.fromEntries(files.map((file) => [file, text(path.join(dir, file))]));
}

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);

/** Same `tasks` hash: the same fixture, prompts and checks, so results can be compared. `rules` is the harness's repo side. */
export const suiteHashes = () => ({ tasks: hash([filesIn(FIXTURE), filesIn(path.join(BENCH, "tasks"))]), rules: hash(filesIn(RULES)) });

/** What both sides end their prompt with: the harness's usual pull request can't happen on a repo with no host. */
const ENDING = "Leave the change uncommitted in the working tree; don't commit or push.";

export const promptOf = (task) => `${text(path.join(BENCH, "tasks", task, "prompt.md")).trim()}\n\n${ENDING}\n`;
export const checkOf = (task) => path.join(BENCH, "tasks", task, "check.mjs");
export const solutionOf = (task) => path.join(BENCH, "tasks", task, "solution");

/**
 * The harness's prompt for Claude. Claude Code loads a repo's AGENTS.md only once the user has trusted the repo, which
 * is a setting this benchmark must not change, so the rules travel with the prompt. Codex loads the file itself.
 */
export const withRules = (prompt) => `${prompt}\n<repo-instructions file="AGENTS.md">\n${text(path.join(RULES, "AGENTS.md")).trim()}\n</repo-instructions>\n`;
