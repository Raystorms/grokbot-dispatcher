/**
 * Redaction of secrets from text: `redactSecrets` for what stays on this machine (stdout errors, stderr,
 * `watch.log`), `redactStrict` for what leaves it (wake payloads). Used by every layer, so it depends on nothing.
 */

// Secrets: "Bearer <anything>", T3 session tokens (base64url segments joined by dots), secret-named
// query/JSON values, and long random-looking strings (API keys, webhook keys). Ids stay readable:
// UUIDs, "thread:project:<uuid>:<uuid>", instance names ("codex_secondary"), error tags
// ("OrchestrationCommandRejectedError"), git shas.
const BEARER_RE = /\bBearer\s+[^\s"',;]+/gi;
// An OpenBot routine's signing secret: `whsec_` and base64url characters.
const WHSEC_RE = /whsec_[A-Za-z0-9_-]{8,}/g;
// A login in a URL: git repeats a remote's or an LFS server's in its errors.
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/@:]{1,200}:[^\s/@]{1,200}@/gi;
// Starts only at the beginning of a run: from every position inside one, a long unbroken run would be rescanned (quadratic).
const DOTTED_TOKEN_RE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]{16,}){1,2}/g;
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

// A full commit sha (40 hex, or 64 for sha256 repos) is kept in message text only right after a word
// that marks it as one ("commit <sha>", "merged <sha>", ".../commit/<sha>"); any other bare hex run
// this long stays redacted, since it may be a key or digest.
const COMMIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const COMMIT_CONTEXT_RE = /(?:\b(?:commit|commits|sha|head|merged?|cherry-picked?|reverts?|reverted)[ \t]{0,3}[:=]?[ \t]{0,3}[`'"(]?|\/commits?\/)$/i;

export function redactSecrets(text, { keepCommitShas = false } = {}) {
  if (typeof text !== "string") return text;
  return text
    .replace(BEARER_RE, "Bearer [redacted]")
    .replace(WHSEC_RE, "[redacted]")
    .replace(URL_USERINFO_RE, "$1[redacted]@")
    .replace(DOTTED_TOKEN_RE, "[redacted]")
    .replace(SECRET_FIELD_RE, (m, name, sep, value) => (value === "[redacted]" ? m : `${name}${sep}[redacted]`))
    .replace(LONG_RUN_RE, (run, offset, whole) => {
      if (keepCommitShas && COMMIT_SHA_RE.test(run) && COMMIT_CONTEXT_RE.test(whole.slice(Math.max(0, offset - 24), offset))) return run;
      return looksLikeSecret(run) ? "[redacted]" : run;
    });
}

// redactStrict adds, for text that leaves this machine (wake payloads): env-style and
// JSON names (DB_PASSWORD=…, "api_key": "…", quoted values whole), Authorization lines and private
// key blocks. A name only starts at a token boundary, and a quoted value is a run of disjoint
// alternatives (an escape is one unit) with an optional closing quote, so a long message can't make
// them backtrack quadratically, and an escaped quote or a long value is redacted whole.
const SECRET_NAME_RE =
  /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,40}?(?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)[A-Za-z0-9_.-]{0,40})(["']?[ \t]{0,5}[=:][ \t]{0,5})(?:"((?:[^"\\\r\n]|\\.)*)"?|'((?:[^'\\\r\n]|\\.)*)'?|([^\s"'&,;}]+))/gi;
const AUTH_HEADER_RE = /\b((?:proxy-)?authorization["']?[ \t]{0,5}[=:][ \t]{0,5}["']?)[^\r\n"']{1,1000}/gi;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g;

export function redactStrict(text) {
  if (typeof text !== "string") return text;
  const s = text
    .replace(PRIVATE_KEY_RE, "[redacted private key]")
    .replace(AUTH_HEADER_RE, "$1[redacted]")
    // Before the names: in `https://x-access-token:…@host` the name would take the rest of the URL with it.
    .replace(URL_USERINFO_RE, "$1[redacted]@")
    .replace(SECRET_NAME_RE, (m, name, sep, dq, sq, bare) => {
      if (dq !== undefined) return `${name}${sep}"[redacted]"`;
      if (sq !== undefined) return `${name}${sep}'[redacted]'`;
      return bare === "[redacted]" ? m : `${name}${sep}[redacted]`;
    });
  return redactSecrets(s, { keepCommitShas: true });
}

/** An error's message (or the thrown value as text) with secrets redacted, for stderr, `watch.log` and stdout errors. */
export const redactedError = (e) => redactSecrets(e?.message ?? String(e));
