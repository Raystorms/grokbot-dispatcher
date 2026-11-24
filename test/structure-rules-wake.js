/**
 * The wake-kind registry check test/structure.test.js runs (lib/wake/kinds/), as pure functions like the others in
 * test/structure-rules.js, kept apart so that file does not grow; test/structure-rules.test.js feeds it inputs built
 * to break it.
 */

/**
 * The wake table in docs/reference.md (the one headed `| \`status\` | \`reason\` | …`), as `[{ statuses, reason, resent }]`:
 * the statuses in a row's first column (a row may list several), its `reason`, and the text of its last column
 * ("Re-sent (`input-only`)"). Empty when there is no such table.
 */
export function wakeTableRows(doc) {
  const lines = doc.split("\n");
  const head = lines.findIndex((l) => /^\|\s*`status`\s*\|\s*`reason`\s*\|/.test(l));
  if (head < 0) return [];
  const rows = [];
  for (const line of lines.slice(head + 2)) {
    if (!line.startsWith("|")) break;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    rows.push({
      statuses: [...cells[0].matchAll(/`([^`]+)`/g)].map((m) => m[1]),
      reason: /^`([^`]+)`$/.exec(cells[1] ?? "")?.[1] ?? null,
      resent: cells[cells.length - 1] ?? "",
    });
  }
  return rows;
}

/** A wake kind descriptor's contract (lib/wake/kinds/index.js): each field and the type it must have (a string non-empty). */
const KIND_FIELDS = {
  status: "string",
  reason: "string",
  hint: "function",
  supersedesCompleted: "boolean",
  completedStillSent: "boolean",
  capExempt: "boolean",
};

/**
 * The wake-kind registry against its contract, its files and the wake table. Each descriptor in `kinds` (the registry's
 * rows) has every field of the contract with its type, a `resend` in `resendKinds`, a status no other row has, and a row
 * in the wake table (`rows`, wakeTableRows) with its `reason` and a re-send column that says `yes` exactly when its
 * `resend` is `input` (re-sent under the default `input-only`). Each table row names only registered statuses, and no status is in two rows. `files`
 * (`[{ rel, kind }]`, every descriptor file and what it exports as `kind`) each export a descriptor that is a row, and
 * every row comes from one of them.
 */
export function wakeKindProblems(kinds, { rows, resendKinds, files }) {
  const out = [];
  const seen = new Set();
  for (const k of kinds) {
    const name = typeof k?.status === "string" ? k.status : JSON.stringify(k?.status);
    for (const [field, type] of Object.entries(KIND_FIELDS)) if (typeof k?.[field] !== type || k[field] === "") out.push(`wake kind ${name}: ${field} is missing or not a ${type}`);
    if (!resendKinds.includes(k?.resend)) out.push(`wake kind ${name}: resend is ${JSON.stringify(k?.resend)}, not one of ${resendKinds.join(", ")}`);
    if (seen.has(k?.status)) out.push(`wake kind ${name}: registered twice`);
    seen.add(k?.status);
    const row = rows.find((r) => r.statuses.includes(k?.status));
    if (!row) {
      out.push(`wake kind ${name}: no row in the wake table in docs/reference.md`);
      continue;
    }
    if (row.reason !== k.reason) out.push(`wake kind ${name}: the wake table gives reason ${row.reason}, the descriptor ${k.reason}`);
    if (/^yes\b/.test(row.resent) !== (k.resend === "input")) out.push(`wake kind ${name}: the wake table says re-sent "${row.resent}", the descriptor's resend is ${k.resend}`);
  }
  for (const r of rows) for (const s of r.statuses) if (!seen.has(s)) out.push(`the wake table lists ${s}, which has no wake kind`);
  const listed = rows.flatMap((r) => r.statuses);
  for (const s of new Set(listed.filter((x, i) => listed.indexOf(x) !== i))) out.push(`the wake table lists ${s} in more than one row`);
  for (const f of files) if (!kinds.includes(f.kind)) out.push(`${f.rel}: its \`kind\` is not a row in the registry`);
  for (const k of kinds) if (!files.some((f) => f.kind === k)) out.push(`wake kind ${k?.status}: comes from no file in lib/wake/kinds/`);
  return out;
}
