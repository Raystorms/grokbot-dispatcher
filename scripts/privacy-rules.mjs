/**
 * Generic patterns for personal info the public check (scripts/privacy-scan.mjs) refuses in added lines
 * and commit messages. Personal strings themselves never go here: they belong in the private denylist
 * the local hooks read (.githooks/). This file is scanned too (any allowlisted text may appear in it),
 * so keep it to patterns and the allowlist below.
 */

/** Home-folder names that are fine in examples and tests (compared case-insensitively). */
export const NEUTRAL_USERS = new Set(["me", "you", "user", "runner"]);

/** Email domains that are fine: GitHub's noreply addresses and the reserved example/test domains. */
const FAKE_EMAIL_DOMAIN_RE = /(?:^|\.)(?:users\.noreply\.github\.com|example\.(?:com|net|org)|example|test|invalid|localhost)$/i;

/** A high-DPI image suffix such as `@2x.png`, which the email pattern would otherwise match. */
const IMAGE_SCALE_RE = /^\d+(?:\.\d+)?x\.(?:png|jpe?g|gif|webp|svg|ico)$/i;

/** The one file allowed to hold UUIDs: the fake ids the tests share. */
export const UUID_FILE = "test/fixtures.js";

export const RULES_FILE = "scripts/privacy-rules.mjs";

/**
 * Each rule: `id`, a global regex `re`, and optionally `allow(match, where)` returning true for a
 * harmless match. `where.file` is the repo-relative path, or null for a commit message.
 */
export const RULES = [
  {
    id: "home-path",
    // C:\Users\<name> (any number of backslashes, or slashes), /Users/<name>, /home/<name>, also nested
    // under the usual mount points (/mnt/c/Users/<name>, /var/home/<name>, /Volumes/Data/Users/<name>),
    // but not a relative or URL path (./components/users/list.js, example.com/home/page).
    re: /(?:(?<![\p{L}\p{N}_])[a-z]:(?:\\+|\/)users|(?:(?<![\p{L}\p{N}_.~\/-])|(?<=\/mnt\/[a-z]|^\/var|[\s"'`=(]\/var|\/Volumes\/[^\/\s"'`]+|file:\/\/))\/(?:users|home))(?:\\+|\/)([\p{L}\p{N}_-](?:[\p{L}\p{N}._-]*[\p{L}\p{N}_-])?)/giu,
    allow: (m) => NEUTRAL_USERS.has(m[1].toLowerCase()),
  },
  {
    id: "email",
    re: /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})(?![a-z0-9-])/giu,
    // git@host is an SSH remote, not a person; name@2x.png is a high-DPI image file name.
    allow: (m) =>
      FAKE_EMAIL_DOMAIN_RE.test(m[1]) || m[0].toLowerCase().startsWith("git@") || IMAGE_SCALE_RE.test(m[1]),
  },
  { id: "private-key", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g },
  { id: "github-token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g },
  { id: "api-key", re: /\b(?:sk|xai)-[A-Za-z0-9_-]{20,}/g },
  { id: "aws-key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: "google-key", re: /\bAIza[0-9A-Za-z_-]{35}/g },
  { id: "slack-token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { id: "npm-token", re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { id: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { id: "bearer", re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g },
  {
    id: "uuid",
    re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    allow: (_m, where) => where.file === UUID_FILE,
  },
];

/**
 * Matches already in the repo that are not personal: `rule`, `file` (null for a commit message) and the
 * exact matched `text`. Keep it short; a new fake id belongs in test/fixtures.js instead.
 */
export const ALLOWLIST = [
  { rule: "uuid", file: "test/launch-retry.test.js", text: "258EAFA5-E914-47DA-95CA-C5AB0DC85B11", why: "WebSocket handshake GUID (RFC 6455)" },
  { rule: "uuid", file: "lib/backend/codex/ws-socket.js", text: "258EAFA5-E914-47DA-95CA-C5AB0DC85B11", why: "WebSocket handshake GUID (RFC 6455)" },
  { rule: "uuid", file: "test/helpers/fake-codex-daemon.js", text: "258EAFA5-E914-47DA-95CA-C5AB0DC85B11", why: "WebSocket handshake GUID (RFC 6455)" },
  { rule: "home-path", file: "test/project-add.test.js", text: "/home/x", why: "placeholder path" },
  // Made-up secrets the redaction tests check are hidden.
  { rule: "bearer", file: "test/limit-risk-attention.test.js", text: "Bearer abcdefghijklmnopqrstuvwxyz0123456789" },
  { rule: "api-key", file: "test/robustness.test.js", text: "sk-ant-api03-AbCdEfGh1234567890XyZ" },
  { rule: "api-key", file: "test/wake-result.test.js", text: "sk-live-abcdefghijklmnopqrstuvwxyz0123" },
  { rule: "bearer", file: "test/wake-result.test.js", text: "Bearer sk-live-abcdefghijklmnopqrstuvwxyz0123" },
  { rule: "private-key", file: "test/wake-result.test.js", text: "-----BEGIN RSA PRIVATE KEY-----" },
  { rule: "private-key", file: "test/wake-result.test.js", text: "-----BEGIN PRIVATE KEY-----" },
  { rule: "bearer", file: "test/watcher-core.test.js", text: "Bearer abcdefghijklmnopqrstuvwxyz0123" },
  { rule: "api-key", file: "test/worktree-jobs.test.js", text: "sk-live-0123456789abcdefghij" },
];
