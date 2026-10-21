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

// redactStrict adds, for text that leaves this machine (wake payloads): credentials in URLs, env-style and
// JSON names (DB_PASSWORD=…, "api_key": "…", quoted values whole), Authorization lines and private
// key blocks. Every repeat is bounded and a name only starts at a token boundary, so a long message
// can't make them backtrack quadratically.
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/@:]{1,200}:[^\s/@]{1,200}@/gi;
const SECRET_NAME_RE =
  /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,40}?(?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)[A-Za-z0-9_.-]{0,40})(["']?[ \t]{0,5}[=:][ \t]{0,5})(?:"([^"\r\n]{0,500})"|'([^'\r\n]{0,500})'|([^\s"'&,;}]+))/gi;
const AUTH_HEADER_RE = /\b((?:proxy-)?authorization["']?[ \t]{0,5}[=:][ \t]{0,5}["']?)[^\r\n"']{1,1000}/gi;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g;

export function redactStrict(text) {
  if (typeof text !== "string") return text;
  const s = text
    .replace(PRIVATE_KEY_RE, "[redacted private key]")
    .replace(AUTH_HEADER_RE, "$1[redacted]")
    .replace(URL_USERINFO_RE, "$1[redacted]@")
    .replace(SECRET_NAME_RE, (m, name, sep, dq, sq, bare) => {
      if (dq !== undefined) return `${name}${sep}"[redacted]"`;
      if (sq !== undefined) return `${name}${sep}'[redacted]'`;
      return bare === "[redacted]" ? m : `${name}${sep}[redacted]`;
    });
  return redactSecrets(s);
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
