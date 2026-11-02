// The POSIX process scan: every process's working directory, from /proc on Linux (no lsof needed) and from lsof elsewhere.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { guardChildProcesses } from "./helpers/child-guard.js";
import { listProcessesPosix, readCwdTable } from "../lib/worktree/jobs/list-processes-posix.js";

guardChildProcesses();

/** A fake /proc: `entries` is what listing it returns, `links` maps pid -> cwd (a pid not in it is unreadable, as another user's is). */
const fakeProc = (entries, links) => ({
  readdir: async (dir) => {
    assert.equal(dir, "/proc");
    return entries;
  },
  readlink: async (file) => {
    const m = /^\/proc\/(\d+)\/cwd$/.exec(file);
    assert.ok(m, `unexpected read of ${file}`);
    if (!(m[1] in links)) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return links[m[1]];
  },
});

const noExec = async (cmd) => {
  throw new Error(`${cmd} must not run on Linux`);
};

describe("readCwdTable", () => {
  it("on Linux reads /proc/<pid>/cwd, skips what isn't a pid or can't be read, and runs nothing", async () => {
    const procFs = fakeProc(["1", "42", "77", "self", "net", "0", "007x", "cpuinfo"], { 1: "/", 42: "/Users/me/app-wt-CoreBot-1/web" });
    const table = await readCwdTable({ platform: "linux", exec: noExec, procFs });
    assert.deepEqual([...table], [[1, "/"], [42, "/Users/me/app-wt-CoreBot-1/web"]]);
  });

  it("on Linux is null (can't tell) when /proc can't be listed, is empty, or no link in it can be read", async () => {
    const unlisted = { readdir: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); }, readlink: async () => "/" };
    assert.equal(await readCwdTable({ platform: "linux", exec: noExec, procFs: unlisted }), null);
    assert.equal(await readCwdTable({ platform: "linux", exec: noExec, procFs: fakeProc([], {}) }), null);
    assert.equal(await readCwdTable({ platform: "linux", exec: noExec, procFs: fakeProc(["1", "2"], {}) }), null);
  });

  it("keeps lsof elsewhere (macOS), and is null when lsof fails", async () => {
    const calls = [];
    const exec = async (cmd, args) => {
      calls.push([cmd, args.join(" ")]);
      return { stdout: "p1\nn/\np42\nn/Users/me/app\n" };
    };
    const table = await readCwdTable({ platform: "darwin", exec, procFs: { readdir: noExec, readlink: noExec } });
    assert.deepEqual([...table], [[1, "/"], [42, "/Users/me/app"]]);
    assert.deepEqual(calls, [["lsof", "-Fpn -d cwd -n -P"]]);
    assert.equal(await readCwdTable({ platform: "darwin", exec: async () => { throw new Error("lsof ENOENT"); } }), null);
  });

  it("lists the processes in a worktree through a fake /proc and ps", async () => {
    const wt = "/Users/me/app-wt-CoreBot-1";
    const procFs = fakeProc(["10", "11", "12"], { 10: wt, 11: `${wt}/web`, 12: `${wt}-2` });
    const exec = async (cmd, args) => {
      assert.equal(cmd, "ps");
      assert.equal(args.at(-1), "10,11", "only the processes inside the worktree");
      return { stdout: "10 01:05 node node server.js\n11 00:09 vite vite --port 1\n" };
    };
    const list = await listProcessesPosix(wt, { platform: "linux", exec, procFs });
    assert.deepEqual(list.map((p) => [p.pid, p.elapsedSec, p.comm]), [[10, 65, "node"], [11, 9, "vite"]]);
    assert.equal(await listProcessesPosix(wt, { platform: "linux", exec, procFs: fakeProc([], {}) }), null, "no table is unknown, not none");
  });
});

describe("the process scan on Linux (real processes)", { skip: process.platform !== "linux" && "Linux only" }, () => {
  it("sees a child's working directory from /proc, without lsof", async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "gd-proc-")));
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: dir, stdio: "ignore" });
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      const table = await readCwdTable({ exec: noExec });
      assert.ok(table, "the table can be read");
      assert.equal(table.get(child.pid), dir);
      assert.equal(table.get(process.pid), realpathSync(process.cwd()));
      const list = await listProcessesPosix(dir);
      assert.deepEqual(list?.map((p) => p.pid), [child.pid]);
    } finally {
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
    }
  });
});
