const TOKEN_RE = /\b(?:Bearer\s+)?[A-Za-z0-9_-]{20,}\b/g;

export function redactSecrets(text) {
  if (typeof text !== "string") return text;
  return text.replace(TOKEN_RE, "[redacted]");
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
