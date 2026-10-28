import { describe, it } from "node:test";
import assert from "node:assert/strict";

/** Old import path -> where the module lives now (lib/backend/t3/). The old paths re-export until they are deleted. */
const MOVED = {
  "backends/index.js": "backend/index.js",
  "backends/t3.js": "backend/t3/backend.js",
  "t3-client.js": "backend/t3/client.js",
  ...Object.fromEntries(
    [
      "ws-rpc", "manifest", "auth", "token-pick", "config", "launch", "attachments", "send-landing", "thread-manage",
      "thread-read", "thread-compact", "thread-control", "thread-id", "thread-access", "thread-wait", "project-add",
      "orchestration-constants",
    ].map((n) => [`${n}.js`, `backend/t3/${n}.js`]),
  ),
};

const lib = (rel) => import(new URL(`../lib/${rel}`, import.meta.url).href);

describe("old import paths of the backend modules", () => {
  for (const [oldPath, newPath] of Object.entries(MOVED)) {
    it(`lib/${oldPath} gives the same exports as lib/${newPath}`, async () => {
      const [before, now] = await Promise.all([lib(oldPath), lib(newPath)]);
      const names = Object.keys(now).sort();
      assert.ok(names.length > 0);
      assert.deepEqual(Object.keys(before).sort(), names);
      for (const n of names) assert.equal(before[n], now[n], n);
    });
  }

  it("the backend registry is shared, whichever path registers", async () => {
    const [before, now] = await Promise.all([lib("backends/index.js"), lib("backend/index.js")]);
    const name = "shimtest";
    const unregister = before.registerBackend({ name, connect: async () => ({}) });
    try {
      assert.ok(now.knownBackends().includes(name));
    } finally {
      unregister();
    }
    assert.ok(!now.knownBackends().includes(name));
  });
});
