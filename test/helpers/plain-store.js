// A home whose thread store holds one thread of the bot's (`th_own`) and one of another bot's (`th_other`), on a
// backend whose launch, send, read and organize are all faked: for commands that change a stored thread.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKEND_ENV, registerBackend } from "../../lib/backend/index.js";
import { setBotName } from "../../lib/state/bots.js";
import { upsertThread } from "../../lib/state/thread-store.js";
import { withHome } from "../cli-env.js";
import { BOT_ID, OTHER_BOT_ID } from "../fixtures.js";

/** A backend with launch, send, read and organize, all faked; `calls` logs what it was asked. */
export function plainBackend({ settleError, archived = false } = {}) {
  const calls = [];
  const backend = {
    name: "plain",
    connect: async () => ({}),
    turns: {
      launchOptions: () => ({ required: [] }),
      launch: async () => ({ threadId: "th_1", resumed: false, attachments: [], projectId: null, workspaceStrategy: null, branch: null, messageId: "msg_1" }),
      send: async (_s, threadId, _text, { beforeDispatch } = {}) => {
        beforeDispatch?.("msg_2");
        calls.push(["send", threadId]);
        return { messageId: "msg_2" };
      },
      landing: async () => ({ landed: "started" }),
      wait: async () => ({}),
    },
    models: {
      validate: (_s, args) => ({ modelSelection: { model: args.model }, warnings: [] }),
      instanceOf: async () => null,
      set: async () => ({}),
    },
    threads: {
      list: async () => [],
      get: async (_s, id) => ({ id, archived }),
      snapshot: async () => ({}),
      resolveId: async (_s, raw) => raw,
      owns: () => false,
    },
    messages: {
      read: async (_s, threadId) => ({ view: { status: "completed", messages: [] }, cursor: null, threadId }),
    },
    organize: Object.fromEntries(
      ["settle", "unsettle", "archive", "unarchive", "rename", "fork"].map((m) => [
        m,
        async (_s, threadId) => {
          calls.push([m, threadId]);
          if (m === "settle" && archived) throw Object.assign(new Error(`Thread ${threadId} is archived.`), { code: "thread-archived" });
          if (m === "settle" && settleError) throw new Error(settleError);
          return {};
        },
      ]),
    ),
  };
  return { backend, calls };
}

/** A home with the store holding one thread of the bot's and one of another bot's, on the plain backend. */
export async function withStore(fn, opts) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-keep-open-"));
  mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
  const { backend, calls } = plainBackend(opts);
  const unregister = registerBackend(backend);
  try {
    return await withHome(home, async () => {
      process.env[BACKEND_ENV] = "plain";
      setBotName(BOT_ID, "CoreBot");
      upsertThread({ bot: BOT_ID, threadId: "th_own", backend: "plain", title: "A" });
      upsertThread({ bot: OTHER_BOT_ID, threadId: "th_other", backend: "plain", title: "B" });
      return await fn(calls);
    });
  } finally {
    unregister();
    rmSync(home, { recursive: true, force: true });
  }
}

