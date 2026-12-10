// A stand-in backend for the command tests, and the register / home / env / bot-name / seed / unregister run around it.
// A capability group is on the backend only when the test names it (threads and turns, which every command needs, are
// always there): a test that relies on a group being absent leaves it out, or builds its backend by hand.
import { BACKEND_ENV, registerBackend } from "../../lib/backend/index.js";
import { setBotName } from "../../lib/state/bots.js";
import { upsertThread } from "../../lib/state/thread-store.js";
import { withHome } from "../cli-env.js";
import { BOT_ID } from "../fixtures.js";

/** Each group's methods as no-ops. A test overrides the ones it asserts on, per method. */
const GROUPS = {
  projects: () => ({ list: async () => [], add: async () => ({}) }),
  threads: () => ({
    list: async () => [],
    get: async (_s, id) => ({ id, settled: false }),
    snapshot: async () => ({}),
    resolveId: async (_s, id) => id,
    owns: (_s, id) => String(id).startsWith("th_"),
  }),
  turns: () => ({
    launchOptions: () => ({ required: [] }),
    launch: async () => ({}),
    send: async () => ({}),
    landing: async () => ({}),
    wait: async () => ({}),
  }),
  models: () => ({
    validate: (_s, args) => ({ modelSelection: { model: args.model }, warnings: [] }),
    instanceOf: async () => null,
    set: async () => ({}),
  }),
  organize: () => ({ settle: async () => ({}), unsettle: async () => ({}), archive: async () => ({}), unarchive: async () => ({}), rename: async () => ({}), fork: async () => ({}) }),
  worktrees: () => ({ prepare: async () => ({}), holders: async () => ({ holders: [], checked: true }) }),
  requests: () => ({ answer: async () => ({}), approve: async () => ({}), pending: async () => [] }),
  control: () => ({ interrupt: async () => ({}), stop: async () => ({}), compact: async () => ({}) }),
};

/**
 * A backend named `name`. `connect` replaces its connect; every other key is a capability group: an object (its
 * methods over the no-op ones of that group), `true` (the no-ops as they are) or, for `threads` and `turns`, `false`
 * (the group left out).
 */
export function fakeBackend({ name, connect = async () => ({}), ...groups }) {
  const backend = { name, connect };
  for (const group of ["threads", "turns", ...Object.keys(groups).filter((g) => g !== "threads" && g !== "turns")]) {
    const given = groups[group];
    if (given === false) continue;
    backend[group] = { ...GROUPS[group]?.(), ...(given === true || given === undefined ? {} : given) };
  }
  return backend;
}

/**
 * Registers `backend`, runs `fn` in `home` with it selected and `bot` named `botName` (`null`: not named), after
 * running `setup` and seeding `threads` (each an `upsertThread` record for `bot` on this backend, created now; a
 * `bot` of its own overrides), and unregisters it when `fn` is done.
 */
export async function withFakeBackend(backend, { home, bot = BOT_ID, botName = "CoreBot", threads = [], setup }, fn) {
  const unregister = registerBackend(backend);
  try {
    return await withHome(home, async () => {
      process.env[BACKEND_ENV] = backend.name;
      if (botName) setBotName(bot, botName);
      await setup?.();
      for (const t of threads) upsertThread({ bot, backend: backend.name, createdAt: new Date().toISOString(), ...t });
      return await fn();
    });
  } finally {
    unregister();
  }
}
