/**
 * A coarse risk hint for an approval request: `low`, `normal` or `high`, with the names of the rules
 * that matched. A hint for the bot deciding how to answer, never a gate: grokbot-dispatcher approves or declines
 * only what the bot tells it to.
 *
 * The text matched is what T3 shows for the request (the approval's prompt or title) plus the command
 * or file of the tool step it is about. The first matching level wins, top to bottom: any `high` rule,
 * then any `normal` rule, then `low` for a read-only request or command; anything else is `normal`.
 */

/** Text looked at per request: enough for a long command line, bounded so a huge prompt costs little. */
const MATCH_TEXT_MAX = 2000;

/** Rules, most severe first. `kinds` limits a rule to those request kinds. */
export const RISK_RULES = [
  // Destructive git: history or work that can't be got back.
  { level: "high", reason: "force push", re: /\bgit\b[^\n|;&]*\bpush\b[^\n|;&]*(\s--force\b|\s-f\b|\s--force-with-lease\b|\s\+\S)/i },
  { level: "high", reason: "git reset --hard", re: /\bgit\b[^\n|;&]*\breset\b[^\n|;&]*--hard\b/i },
  { level: "high", reason: "git clean", re: /\bgit\b[^\n|;&]*\bclean\b[^\n|;&]*\s-[a-z]*f/i },
  { level: "high", reason: "discard changes", re: /\bgit\b[^\n|;&]*\b(checkout|restore)\b[^\n|;&]*(\s--\s+\.|\s\.(\s|$)|--worktree)/i },
  { level: "high", reason: "delete branch", re: /\bgit\b[^\n|;&]*\bbranch\b[^\n|;&]*\s-D\b|\bgit\b[^\n|;&]*\bpush\b[^\n|;&]*(\s--delete\b|\s:\S)/ },
  { level: "high", reason: "rewrite history", re: /\bgit\b[^\n|;&]*\b(rebase|filter-branch|filter-repo)\b|\bgit\b[^\n|;&]*\bstash\b[^\n|;&]*\b(drop|clear)\b/i },
  // Deleting files.
  { level: "high", reason: "recursive delete", re: /\brm\b[^\n|;&]*\s-[a-z]*[rR]|\b(rmdir|rd)\b[^\n|;&]*\s\/s\b|\bdel\b[^\n|;&]*\s\/[sq]\b|\bRemove-Item\b[^\n|;&]*-Recurse\b|\bshutil\.rmtree\b|\brimraf\b/i },
  { level: "high", reason: "delete files", re: /\b(rm|del|erase|unlink)\s+(-[a-z]+\s+)*[^\s-]|\bRemove-Item\b|\bdelet(e|es|ing)\b/i },
  { level: "high", reason: "wipe disk", re: /\b(format|mkfs(\.\w+)?|diskpart|Clear-Disk)\b\s|\bdd\b[^\n]*\bof=/i },
  // Credentials and secrets.
  { level: "high", reason: "credentials", re: /(^|[\s"'\\/=])\.env(\.[\w-]+)?\b|\bid_(rsa|ed25519|ecdsa)\b|[\\/]\.ssh[\\/]|\bauth\.json\b|\.npmrc\b|\.pypirc\b|\.netrc\b|\bcredentials?(\.json)?\b|\b(api[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?token)\b|\.token\b/i },
  { level: "high", reason: "auth change", re: /\b(gh|az|gcloud|npm|docker)\s+(auth\s+)?(login|logout|token)\b|\baws\s+configure\b|\bcodex\s+login\b/i },
  // Running code fetched from the network, or with more rights.
  { level: "high", reason: "pipe to shell", re: /\b(curl|wget|iwr|Invoke-WebRequest|irm|Invoke-RestMethod)\b[^\n]*\|\s*(sh|bash|zsh|pwsh|powershell|iex|Invoke-Expression)\b|\b(iex|Invoke-Expression)\b/i },
  { level: "high", reason: "elevated or system change", re: /\b(sudo|runas|doas)\s|\bSet-ExecutionPolicy\b|\breg(\.exe)?\s+(add|delete|import)\b|\b(icacls|takeown|chown|Set-Acl)\b|\bchmod\b[^\n]*\b(777|-R)\b|\b(shutdown|Restart-Computer|Stop-Computer)\b/i },
  { level: "high", reason: "kill processes", re: /\b(taskkill|pkill|killall)\b|\bStop-Process\b|\bkill\s+-9\b/i },
  // Publishing: outward-facing, hard to take back.
  { level: "high", reason: "publish", re: /\b(npm|pnpm|yarn|cargo|gem|twine|dotnet\s+nuget)\s+(publish|push|upload)\b|\bgh\s+(release\s+create|pr\s+merge|repo\s+(delete|create))\b|\bdocker\s+push\b/i },
  // Network installs and fetches: new code or data from outside.
  {
    level: "normal",
    reason: "network install",
    re: /\b(npm|pnpm|yarn|bun)\s+(i|install|ci|add)\b|\b(npx|pnpx|bunx|uvx)\s|\bpip3?\s+install\b|\buv\s+(pip\s+install|add|sync)\b|\b(cargo|go|gem)\s+install\b|\b(brew|winget|choco|scoop|apt|apt-get|dnf|yum)\s+install\b|\bdotnet\s+add\b[^\n]*\bpackage\b|\bInstall-(Module|Package)\b/i,
  },
  { level: "normal", reason: "git push", re: /\bgit\b[^\n|;&]*\bpush\b/i },
  { level: "normal", reason: "network fetch", re: /\b(curl|wget|iwr|Invoke-WebRequest|irm|Invoke-RestMethod)\b|\bgit\s+(clone|fetch|pull)\b/i },
  // Read-only: looking, listing, testing.
  {
    level: "low",
    reason: "read-only command",
    kinds: ["command"],
    re: /^\s*(git\s+(status|diff|log|show|branch(\s+(-a|-r|--list|-v+))*\s*$|rev-parse|ls-files|blame)|ls|dir|cat|type|head|tail|less|more|pwd|echo|grep|rg|findstr|find|tree|wc|which|where|Get-ChildItem|Get-Content|Select-String|Get-Item|Test-Path|node\s+--test|npm\s+(test|run\s+(test|lint|typecheck|build))|pnpm\s+(test|lint|typecheck)|pytest|cargo\s+(test|check|build)|go\s+(test|vet|build))\b/i,
  },
];

/** Request kinds that only read. */
const READ_KINDS = new Set(["file-read"]);

function matchText(parts) {
  return parts
    .filter((p) => typeof p === "string" && p.trim())
    .join("\n")
    .slice(0, MATCH_TEXT_MAX);
}

/**
 * @param {{ kind?: string, text?: string | string[] }} request `kind`: T3's request kind (`command`,
 *   `file-change`, `file-read`, `permission`, `mcp-elicitation`, …); `text`: what it is about
 * @returns {{ risk: "low" | "normal" | "high", riskReasons: string[] }}
 */
export function riskHint({ kind, text } = {}) {
  const t = matchText(Array.isArray(text) ? text : [text]);
  const hits = (level) =>
    RISK_RULES.filter((r) => r.level === level && (!r.kinds || r.kinds.includes(kind)) && r.re.test(t)).map((r) => r.reason);
  const high = hits("high");
  if (high.length) return { risk: "high", riskReasons: high.slice(0, 3) };
  const normal = hits("normal");
  if (normal.length) return { risk: "normal", riskReasons: normal.slice(0, 3) };
  if (READ_KINDS.has(kind)) return { risk: "low", riskReasons: ["read-only request"] };
  // Several commands chained: judged by the rules above only, never as read-only.
  const low = /[;&|]|\n/.test(t.trim()) ? [] : hits("low");
  if (low.length) return { risk: "low", riskReasons: low };
  return { risk: "normal", riskReasons: [] };
}

/**
 * The texts an approval request is about: its approval turn item's prompt and title, and the tool step
 * it belongs to (same native id: the command line, or the file being changed; never a reasoning item).
 */
export function approvalTexts(projection, request) {
  const items = projection?.turnItems ?? [];
  const approval = items.find((it) => it?.requestId === request?.id && it.type === "approval_request");
  const nativeId = request?.nativeRequestRef?.nativeId;
  const step = nativeId
    ? items.find((it) => it?.type !== "approval_request" && it?.type !== "reasoning" && it?.nativeItemRef?.nativeId === nativeId)
    : null;
  const stepText = step
    ? [typeof step.input === "string" ? step.input : null, step.fileName, typeof step.command === "string" ? step.command : null]
    : [];
  return [approval?.prompt, approval?.title, ...stepText].filter((v) => typeof v === "string" && v.trim());
}
