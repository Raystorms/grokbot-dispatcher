// Secrets: "Bearer <anything>", T3 session tokens (base64url segments joined by dots), secret-named
// query/JSON values, and long random-looking strings (API keys, webhook keys). Ids stay readable:
// UUIDs, "thread:project:<uuid>:<uuid>", instance names ("codex_secondary"), error tags
// ("OrchestrationCommandRejectedError"), git shas.
const BEARER_RE = /\bBearer\s+[^\s"',;]+/gi;
const DOTTED_TOKEN_RE = /[A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]{16,}){1,2}/g;
const SECRET_FIELD_RE =
  /\b((?:ws)?ticket|token|access_token|api[_-]?key|key|secret|password|signature|sig)(["']?\s*[=:]\s*["']?)([^\s"'&,;}]+)/gi;
const LONG_RUN_RE = /[A-Za-z0-9_+=-]{24,}/g;

/** A long run is kept only when it reads as an id or words: UUIDs, kebab/snake names, CamelCase tags. */
function looksLikeSecret(run) {
  // A bare hex string this long is a key or digest (trace ids and git shas go too; ids with
  // hyphens, like UUIDs, are kept below).
  if (/^[0-9a-fA-F]{32,}$/.test(run)) return true;
  // UUID / kebab / snake: every piece short (an id or words, not one long random blob).
  if (run.split(/[-_]/).every((part) => part.length <= 12)) return false;
  // Identifier made of words ("OrchestrationV2CommandRejectedError"): mostly 3+ letter words,
  // where random keys are short case-flipping fragments.
  const wordy = (run.match(/[A-Z]?[a-z]{3,}/g) ?? []).join("").length;
  if (wordy >= run.length * 0.7) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(run)).length;
  return classes >= 2 || run.length >= 32;
}

export function redactSecrets(text) {
  if (typeof text !== "string") return text;
  return text
    .replace(BEARER_RE, "Bearer [redacted]")
    .replace(DOTTED_TOKEN_RE, "[redacted]")
    .replace(SECRET_FIELD_RE, (m, name, sep, value) => (value === "[redacted]" ? m : `${name}${sep}[redacted]`))
    .replace(LONG_RUN_RE, (run) => (looksLikeSecret(run) ? "[redacted]" : run));
}

export function printJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export function fail(error, code = 1, extra = {}) {
  const message =
    typeof error === "string"
      ? redactSecrets(error)
      : redactSecrets(error?.message ?? String(error));
  printJson({ ok: false, error: message, ...extra });
  process.exit(code);
}
