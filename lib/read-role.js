/**
 * `read --role assistant|user|all` (`--assistant-only` is `--role assistant`): which messages a `read` returns,
 * the same on every backend's view builder (lib/backend/t3/thread-read.js, claude/read-view.js, codex/read.js).
 *
 * The role decides which messages are counted by `--last <n>` and which are returned; tool steps (`--steps`) belong
 * to the agent, so they come with `assistant` and `all` and not with `user`. It never touches the read position:
 * a message the role hides is read all the same (the view says how many in `hiddenByRole`).
 */
export const READ_ROLES = Object.freeze(["all", "assistant", "user"]);

/** The role from `--role` and `--assistant-only` (default `all`); throws on a bad value or on two that disagree. */
export function parseReadRole(values, flags) {
  const given = values.role;
  if (given !== undefined && !READ_ROLES.includes(given)) {
    throw new Error(`Invalid --role "${given}" (expected ${READ_ROLES.join(", ")})`);
  }
  if (flags["assistant-only"]) {
    if (given !== undefined && given !== "assistant") throw new Error(`--assistant-only means --role assistant: it can't be combined with --role ${given}`);
    return "assistant";
  }
  return given ?? "all";
}

/** Whether a message by `messageRole` ("user" or "assistant") is one the role asks for. */
export function roleWants(role, messageRole) {
  return !role || role === "all" || role === messageRole;
}

/**
 * The items a role keeps, and how many messages it hid. `roleOf(item)` is "user", "assistant", or null for a step.
 * @returns {{ kept: any[], hidden: number }}
 */
export function filterByRole(items, roleOf, role) {
  if (!role || role === "all") return { kept: items, hidden: 0 };
  const kept = [];
  let hidden = 0;
  for (const item of items) {
    const r = roleOf(item);
    if (r === null || r === undefined) {
      if (role !== "user") kept.push(item);
    } else if (r === role) kept.push(item);
    else hidden++;
  }
  return { kept, hidden };
}

/** The view fields a role adds: which role it was and how many messages it hid. Nothing for `all`. */
export function roleFields(role, hidden) {
  if (!role || role === "all") return {};
  return { role, ...(hidden ? { hiddenByRole: hidden } : {}) };
}
