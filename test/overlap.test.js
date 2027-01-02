// Two active threads or workers that edit the same lines (lib/repo/overlap.js) against real repositories, and the one wake
// their bot gets for it (lib/watcher/overlap-watch.js).
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { activeLanes, editedRanges, findOverlaps, sharedLines } from "../lib/repo/overlap.js";
import { settleThreads, upsertThread } from "../lib/state/thread-store.js";
import { recordWorkerCheckout } from "../lib/state/worker-checkouts.js";
import { createOverlapWatch } from "../lib/watcher/overlap-watch.js";
import { runCli, withHome } from "./cli-env.js";
import { BOT_ID, OTHER_BOT_ID } from "./fixtures.js";
import { removeAtEnd, tempDir } from "./helpers/temp.js";
import { commitFile, gitIn, makeRepos } from "./repo-helpers.js";

const LINES = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
/** The file's 20 lines with some changed: `{ 3: "text" }`. */
const lines = (changes = {}) => `${LINES.map((l, i) => changes[i + 1] ?? l).join("\n")}\n`;

describe("overlapping edits", () => {
  let r;
  let a;
  let b;
  beforeEach(() => {
    r = makeRepos();
    removeAtEnd(r.root);
    gitIn(r.app, "remote", "set-head", "origin", "main");
    commitFile(r.app, "code.txt", lines(), { push: "main" });
    [a, b] = ["a", "b"].map((name) => {
      const at = path.join(r.root, `wt-${name}`);
      gitIn(r.app, "worktree", "add", "-q", "-b", name, at, "main");
      return at;
    });
  });
  const put = (dir, text, file = "code.txt") => writeFileSync(path.join(dir, file), text);
  const find = async (opts, lanes = [a, b].map((at) => ({ path: at, bot: BOT_ID }))) => {
    const { overlaps, problems } = await findOverlaps(lanes, opts);
    assert.deepEqual(problems, []);
    return overlaps.map((o) => o.files);
  };

  it("are found by line, committed on one side and not on the other", async () => {
    commitFile(a, "code.txt", lines({ 5: "A", 6: "A" }));
    put(b, lines({ 6: "B", 7: "B" }));
    assert.deepEqual(await find(), [[{ file: "code.txt", lines: [6, 6] }]]);
    put(b, lines({ 15: "B" }));
    assert.deepEqual(await find(), [], "other lines of the same file");
  });

  it("mean the same lines though one branch is further on main", async () => {
    put(a, lines({ 10: "A" }));
    commitFile(r.app, "code.txt", `new top\n${lines()}`, { push: "main" });
    gitIn(b, "merge", "-q", "origin/main");
    put(b, `new top\n${lines({ 10: "B" })}`);
    assert.deepEqual(await find(), [[{ file: "code.txt", lines: [10, 10] }]]);
  });

  it("are none once one side landed, or both made the same edit", async () => {
    put(a, lines({ 5: "same" }));
    put(b, lines({ 5: "same" }));
    assert.deepEqual(await find(), []);
    commitFile(a, "code.txt", lines({ 5: "A" }));
    gitIn(r.app, "merge", "-q", "a");
    gitIn(r.app, "push", "-q", "origin", "main");
    put(b, lines({ 5: "B" }));
    assert.deepEqual(await find(), []);
  });

  it("count a new file both add, with other content", async () => {
    put(a, "one\n", "new.txt");
    put(b, "two\n", "new.txt");
    assert.deepEqual(await find(), [[{ file: "new.txt", lines: null }]]);
  });

  it("work in a Git LFS repository, git-lfs there or not: an asset by its content, text by its lines", async () => {
    const filter = (commands) => commands.forEach(([k, v]) => gitIn(r.app, "config", `filter.lfs.${k}`, v));
    // The filter of whoever runs the tests stays out of it.
    filter([["clean", "cat"], ["smudge", "cat"], ["process", ""], ["required", "false"]]);
    const pointer = (text) => `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash("sha256").update(text).digest("hex")}\nsize ${text.length}\n`;
    commitFile(r.app, "art.bin", pointer("asset"), {});
    commitFile(r.app, ".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n", { push: "main" });
    for (const at of [a, b]) gitIn(at, "merge", "-q", "main");
    filter([["clean", "no-such-git-lfs clean"], ["smudge", "no-such-git-lfs smudge"], ["process", "no-such-git-lfs process"], ["required", "true"]]);
    // One has the asset as committed, where git has its pointer: no edit.
    put(a, "asset", "art.bin");
    put(b, "asset, edited", "art.bin");
    put(a, lines({ 3: "A" }));
    put(b, lines({ 3: "B" }));
    assert.deepEqual(await find(), [[{ file: "code.txt", lines: [3, 3] }]]);
    put(a, pointer("another"), "art.bin");
    assert.deepEqual(await find(), [[{ file: "art.bin", lines: null }, { file: "code.txt", lines: [3, 3] }]]);
  });

  it("are looked for among unsettled threads and active workers, and shown by `worktree --overlaps`", async () => {
    put(a, lines({ 5: "A" }));
    put(b, lines({ 5: "B" }));
    await withHome(r.home, async () => {
      upsertThread({ bot: BOT_ID, threadId: "th_1", title: "CoreBot · One", worktreePath: a });
      upsertThread({ bot: BOT_ID, threadId: "th_2", title: "CoreBot · Done", worktreePath: r.wt });
      settleThreads([{ threadId: "th_2" }]);
      assert.deepEqual(activeLanes().map((l) => l.threadId), ["th_1"]);
      recordWorkerCheckout({ path: b, repo: r.app, branch: "b", bot: BOT_ID });
    });
    const cli = async (...args) => (await runCli(["worktree", "--overlaps", ...args], { home: r.home })).json.overlaps;
    const [found] = await cli();
    assert.deepEqual(found.between.map((l) => [l.branch, l.threadId ?? null, l.worker ?? false]), [["a", "th_1", false], ["b", null, true]]);
    assert.equal((await cli("--repo-path", r.app)).length, 1);
    assert.deepEqual(await cli("--repo-path", r.origin), []);
  });

  it("reads hunks: changed lines, and lines only added between two", () => {
    assert.deepEqual(editedRanges("@@ -5,2 +5,3 @@ x\n@@ -9 +10 @@\n@@ -12,0 +14,2 @@\n"), [[5, 6], [9, 9], [12.5, 12.5]]);
    assert.deepEqual(sharedLines([[12.5, 12.5]], [[12.5, 12.5]]), [12, 12]);
    assert.equal(sharedLines([[12.5, 12.5]], [[12, 12]]), null);
    assert.deepEqual(sharedLines([[1, 4]], [[3, 9]]), [3, 4]);
  });
});

describe("the overlap wake", () => {
  const lane = (name, bot = BOT_ID) => ({ path: `/repo-wt-${name}`, branch: name, bot, threadId: `th_${name}`, title: `CoreBot · ${name}` });
  const overlap = (files = ["code.txt"], bots = []) => ({ repo: "/repo", between: [lane("a", bots[0]), lane("b", bots[1])], files: files.map((file) => ({ file, lines: [1, 2] })) });

  function watch(found, { answer = () => ({ ok: true }), canSend = () => true, overlapsFile = path.join(tempDir("gd-overlap-"), "told.json") } = {}) {
    const sent = [];
    const w = createOverlapWatch(
      { log: () => {}, canSend, readConfig: () => ({ bots: { [BOT_ID]: {}, [OTHER_BOT_ID]: {} } }), deliver: async (_entry, payload) => (sent.push(payload.payload), answer()) },
      { overlapsFile, lanes: () => [{}, {}], find: async () => ({ overlaps: found(), problems: [] }) },
    );
    return { ...w, sent, overlapsFile };
  }

  it("is sent once per pair and file, after a restart too, and again for another file", async () => {
    let files = ["code.txt"];
    const w = watch(() => [overlap(files)]);
    await w.look();
    await w.look();
    assert.equal(w.sent.length, 1);
    assert.deepEqual([w.sent[0].status, w.sent[0].overlaps[0].files], ["overlap", [{ file: "code.txt", lines: [1, 2] }]]);
    const again = watch(() => [overlap(files)], { overlapsFile: w.overlapsFile });
    await again.look();
    assert.equal(again.sent.length, 0);
    files = ["code.txt", "more.txt"];
    await again.look();
    assert.deepEqual(again.sent[0].overlaps[0].files.map((f) => f.file), ["more.txt"]);
  });

  it("goes to both bots, and is tried again when it failed or wakes are held", async () => {
    let ok = false;
    let can = false;
    const w = watch(() => [overlap(["code.txt"], [BOT_ID, OTHER_BOT_ID])], { answer: () => ({ ok }), canSend: () => can });
    await w.look();
    assert.equal(w.sent.length, 0);
    can = true;
    await w.look();
    assert.equal(w.sent.length, 2);
    ok = true;
    await w.look();
    await w.look();
    assert.deepEqual(w.sent.slice(2).map((p) => p.bot), [BOT_ID, OTHER_BOT_ID]);
  });
});
