import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseNotifyConfig } from "../lib/state/notify-config.js";
import {
  cleanCmd,
  DEFAULT_JOB_HOLD_MS,
  findWorktreeJobs,
  JOBS_MAX,
  resolveJobHoldMs,
  summarizeJobs,
  updateJobSample,
} from "../lib/worktree/jobs/index.js";
import { watchJobExits } from "../lib/worktree/jobs/exit-watch-win.js";
import { listProcesses, parseProcessList } from "../lib/worktree/jobs/list-processes-win.js";
import { MIN, T_DONE, DONE_MS, at, WT, proc, processTable } from "./job-hold-helpers.js";

describe("background jobs: which processes count", () => {
  it("finds the turn's jobs and leaves out runtimes, T3, the watcher, the user's terminal and later processes", () => {
    const jobs = findWorktreeJobs(processTable(), { worktreePath: WT, beforeMs: DONE_MS + 5000, excludePids: [40] });
    assert.deepEqual(
      jobs.map((j) => [j.pid, j.rootPid]),
      [
        // Each job is rooted at the shell it runs in (the replay's bash, pytest's PowerShell).
        [22, 22],
        [62, 62],
        [70, 70],
        [23, 22],
        [24, 22],
        [63, 62],
        [25, 22],
      ],
    );
  });

  it("leaves out the watcher by its command line", () => {
    const extra = [
      proc(42, 998, "node.exe", { cmd: `"C:\\Program Files\\nodejs\\node.exe" ${WT}\\bin\\grokbot-dispatcher.mjs watch --run`, cwd: `${WT}\\` }),
      proc(43, 42, "powershell.exe", { cwd: `${WT}\\` }),
    ];
    const jobs = findWorktreeJobs(processTable({ extra }), { worktreePath: WT, beforeMs: DONE_MS + 5000 });
    const pids = jobs.flatMap((j) => [j.pid, j.rootPid]);
    for (const pid of [40, 41, 42, 43]) assert.ok(!pids.includes(pid), `pid ${pid} is the watcher or its child`);
    assert.ok(pids.includes(22), "the turn's jobs still count");
  });

  it("matches paths case-insensitively and with either slash, and a pid reused by a newer process is no parent", () => {
    const table = processTable({ replay: { cwd: `${WT.toUpperCase().replace(/\\/g, "/")}/` } });
    // pid 23 reused by a process created after the replay: the replay's real shell is gone.
    const reused = table.map((p) => (p.pid === 23 ? { ...p, createdMs: DONE_MS - MIN } : p));
    const jobs = findWorktreeJobs(reused, { worktreePath: `${WT.toLowerCase()}\\`, beforeMs: DONE_MS + 5000, runStartedMs: DONE_MS - 15 * MIN, excludePids: [40] });
    assert.ok(jobs.some((j) => j.pid === 24), "an orphan still counts when it ran during the turn");
    assert.ok(!findWorktreeJobs(reused, { worktreePath: WT, beforeMs: DONE_MS + 5000, runStartedMs: DONE_MS - 5 * MIN, excludePids: [40] }).some((j) => j.pid === 24), "…and not when it started before the turn");
  });

  it("parses the scan output and keeps a wake's command lines bounded and redacted", () => {
    const rows = parseProcessList(JSON.stringify([{ pid: 5, ppid: 1, name: "node.exe", cmd: "node a.js", cwd: "C:\\x\\", created: T_DONE, cpuMs: 12 }, { pid: "x" }]));
    assert.deepEqual(rows, [{ pid: 5, ppid: 1, name: "node.exe", exe: "", cmd: "node a.js", cwd: "C:\\x\\", createdMs: DONE_MS, cpuMs: 12 }]);
    assert.deepEqual(parseProcessList(JSON.stringify({ pid: 6, created: T_DONE })).map((r) => r.pid), [6], "PowerShell writes one row as an object");
    // Windows PowerShell 5.1 can leave a control character raw inside a string.
    const raw = `[{"pid":7,"ppid":1,"cmd":"a${String.fromCharCode(1)}b","created":"${T_DONE}"}]`;
    assert.equal(parseProcessList(raw)[0].cmd, "a b");
    const long = cleanCmd(`node run.js --api_key=sk-live-0123456789abcdefghij ${"x".repeat(5000)}`);
    assert.ok(long.length <= 300 && !long.includes("sk-live"), long.slice(0, 80));
    const paths = cleanCmd(`${"C:\\a\\b ".repeat(200)}${"\u0001".repeat(300)}`);
    assert.ok(Buffer.byteLength(JSON.stringify(paths)) <= 602, "backslashes and control characters count as sent");
  });

  it("re-sampling ends what is gone, adds a job's new child and tells whether the CPU time grew", () => {
    const recs = findWorktreeJobs(processTable(), { worktreePath: WT, beforeMs: DONE_MS + 5000, excludePids: [40] }).map((p) => ({
      pid: p.pid,
      rootPid: p.rootPid,
      name: p.name,
      cmd: p.cmd,
      startedAt: new Date(p.createdMs).toISOString(),
      cpuMs: p.cpuMs,
      sampledAt: T_DONE,
      ...(p.wrapper ? { wrapper: true } : {}),
    }));
    // pytest and its PowerShell are gone; the replay started another process.
    const later = processTable({ replay: { cpuMs: 9000 }, extra: [proc(90, 24, "node.exe", { createdMs: DONE_MS + MIN, cpuMs: 10 })] }).filter((p) => p.pid !== 63 && p.pid !== 62);
    assert.equal(updateJobSample(recs, later, DONE_MS + 2 * MIN), true);
    const s = summarizeJobs(recs, DONE_MS + 2 * MIN);
    const replay = s.jobs.find((j) => j.pid === 24);
    assert.equal(replay.processes, 5, "its two shells, the replay, esbuild and the new child");
    assert.equal(replay.shellPid, 22);
    assert.equal(replay.running, true);
    assert.equal(replay.cpuActive, true);
    assert.equal(replay.cpuSec, 9.3);
    const pytest = s.jobs.find((j) => j.pid === 63);
    assert.equal(pytest.running, false);
    assert.equal(pytest.endedAt, at(2 * MIN));
    // Nothing more used: not active.
    updateJobSample(recs, later, DONE_MS + 3 * MIN);
    assert.equal(summarizeJobs(recs, DONE_MS + 3 * MIN).jobs.find((j) => j.pid === 24).cpuActive, false);
  });

  it("lists at most JOBS_MAX jobs and counts the rest", () => {
    const recs = Array.from({ length: JOBS_MAX + 2 }, (_, i) => ({ pid: 100 + i, rootPid: 100 + i, name: "n", cmd: "c", startedAt: T_DONE, cpuMs: 0 }));
    const s = summarizeJobs(recs, DONE_MS);
    assert.equal(s.jobs.length, JOBS_MAX);
    assert.equal(s.jobsMore, 2);
  });

  it("the cap: env wins over notify.json, clamped, default 40 minutes", () => {
    assert.equal(DEFAULT_JOB_HOLD_MS, 40 * MIN);
    assert.equal(resolveJobHoldMs({}), 40 * MIN);
    assert.equal(resolveJobHoldMs({ config: { jobHoldMinutes: 30 } }), 30 * MIN);
    assert.equal(resolveJobHoldMs({ env: { GROKBOT_DISPATCHER_JOB_HOLD_MINUTES: "50" }, config: { jobHoldMinutes: 30 } }), 50 * MIN);
    assert.equal(resolveJobHoldMs({ env: { GROKBOT_DISPATCHER_JOB_HOLD_MINUTES: "0.1" } }), MIN);
    assert.equal(resolveJobHoldMs({ env: { GROKBOT_DISPATCHER_JOB_HOLD_MINUTES: "99999" } }), 24 * 60 * MIN);
    for (const bad of ["0", "-1", "soon", ""]) assert.equal(resolveJobHoldMs({ env: { GROKBOT_DISPATCHER_JOB_HOLD_MINUTES: bad } }), 40 * MIN);
    assert.equal(parseNotifyConfig(JSON.stringify({ bots: {}, jobHoldMinutes: 25 })).jobHoldMinutes, 25);
  });

  it("a shell that is itself the job counts; T3's terminal shell does not", () => {
    const extra = [
      proc(64, 60, "powershell.exe", { cmd: "powershell -Command Start-Sleep -Seconds 3600", cwd: `${WT}\\` }),
      proc(65, 10, "pwsh.exe", { cwd: `${WT}\\` }),
    ];
    const pids = findWorktreeJobs(processTable({ extra }), { worktreePath: WT, beforeMs: DONE_MS + 5000, excludePids: [40] }).map((j) => j.pid);
    assert.ok(pids.includes(64));
    assert.ok(!pids.includes(65));
  });

  it("an MCP server started through `cmd /c npx`, or with the session, is a runtime, not a job", () => {
    const extra = [
      proc(66, 20, "cmd.exe", { cmd: 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "npx.cmd -y @scope/mcp-server"', createdMs: DONE_MS - 30 * MIN }),
      proc(67, 66, "node.exe", { cmd: "node mcp-server.js", cwd: `${WT}\\`, createdMs: DONE_MS - 30 * MIN }),
      // Started with the session but named as an MCP server on its command line.
      proc(68, 20, "cmd.exe", { cmd: "cmd.exe /c uvx --from git+https://example.com/serena serena start-mcp-server", createdMs: DONE_MS - 60 * MIN + 1000 }),
      proc(69, 68, "python.exe", { cwd: `${WT}\\`, createdMs: DONE_MS - 60 * MIN + 1500 }),
    ];
    const pids = findWorktreeJobs(processTable({ extra }), { worktreePath: WT, beforeMs: DONE_MS + 5000, excludePids: [40] }).map((j) => j.pid);
    assert.ok(!pids.includes(67) && !pids.includes(69), String(pids));
    assert.ok(pids.includes(24));
  });

  it("a new process started within the dedupe window of a recorded one, with another pid, still joins the job", () => {
    const recs = [{ pid: 24, rootPid: 24, name: "node.exe", cmd: "c", startedAt: at(-10 * MIN), cpuMs: 0, sampledAt: T_DONE }];
    // Started at the same moment as the replay, but a different process.
    const table = [proc(24, 23, "node.exe", { cmd: "c" }), proc(93, 24, "node.exe", { createdMs: DONE_MS - 10 * MIN + 500 })];
    updateJobSample(recs, table, DONE_MS + MIN);
    assert.deepEqual(recs.map((r) => r.pid), [24, 93]);
  });

  it("`cmd /c npm test` or `cmd /c node …` from the provider is a job; `cmd /c npm exec …` is a launcher", () => {
    const extra = [
      proc(94, 20, "cmd.exe", { cmd: 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "npm test"', createdMs: DONE_MS - 5 * MIN }),
      proc(95, 94, "node.exe", { cwd: `${WT}\\`, createdMs: DONE_MS - 5 * MIN }),
      proc(96, 20, "cmd.exe", { cmd: "cmd.exe /c node scripts/replay.mjs", createdMs: DONE_MS - 5 * MIN }),
      proc(97, 96, "node.exe", { cwd: `${WT}\\`, createdMs: DONE_MS - 5 * MIN }),
      proc(98, 20, "cmd.exe", { cmd: "cmd.exe /c npm exec @scope/mcp-server", createdMs: DONE_MS - 5 * MIN }),
      proc(99, 98, "node.exe", { cwd: `${WT}\\`, createdMs: DONE_MS - 5 * MIN }),
    ];
    const pids = findWorktreeJobs(processTable({ extra }), { worktreePath: WT, beforeMs: DONE_MS + 5000, excludePids: [40] }).map((j) => j.pid);
    assert.ok(pids.includes(95) && pids.includes(97), String(pids));
    assert.ok(!pids.includes(99), String(pids));
  });

  it("MCP launchers are known by their command line, whenever started; `cmd /c npx playwright test` is a job", () => {
    const late = DONE_MS - 5 * MIN;
    const extra = [
      proc(100, 20, "cmd.exe", { cmd: 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "npx.cmd playwright test"', createdMs: late }),
      proc(101, 100, "node.exe", { cwd: `${WT}\\`, createdMs: late }),
      proc(102, 20, "cmd.exe", { cmd: "cmd.exe /c npx vitest run test/mcp.test.ts", createdMs: late }),
      proc(103, 102, "node.exe", { cwd: `${WT}\\`, createdMs: late }),
      // Lazily started MCP servers, long after the session began.
      proc(104, 20, "cmd.exe", { cmd: 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "npx.cmd -y @playwright/mcp@0.0.30"', createdMs: late }),
      proc(105, 104, "node.exe", { cwd: `${WT}\\`, createdMs: late }),
      proc(106, 20, "cmd.exe", { cmd: "cmd.exe /c node C:\\tools\\github-mcp-server\\dist\\index.js", createdMs: late }),
      proc(107, 106, "node.exe", { cwd: `${WT}\\`, createdMs: late }),
      proc(108, 20, "cmd.exe", { cmd: "cmd.exe /c docker run -i --rm mcp/github", createdMs: late }),
      proc(109, 108, "docker.exe", { cwd: `${WT}\\`, createdMs: late }),
    ];
    const pids = findWorktreeJobs(processTable({ extra }), { worktreePath: WT, beforeMs: DONE_MS + 5000, excludePids: [40] }).map((j) => j.pid);
    assert.ok(pids.includes(101) && pids.includes(103), String(pids));
    for (const pid of [105, 107, 109]) assert.ok(!pids.includes(pid), `${pid} in ${pids}`);
  });

  it("a child of a process that reused an ended job process's pid is not part of the job", () => {
    const recs = [{ pid: 24, rootPid: 24, name: "node.exe", cmd: "c", startedAt: at(-10 * MIN), cpuMs: 0, sampledAt: T_DONE }];
    const table = [
      // Started by the replay before it exited: still the job.
      proc(96, 24, "node.exe", { createdMs: DONE_MS + 10_000 }),
      // pid 24 now belongs to an unrelated process, which started a child of its own.
      proc(24, 777, "svchost.exe", { cmd: "svchost", createdMs: DONE_MS + 30_000 }),
      proc(97, 24, "conhost2.exe", { createdMs: DONE_MS + 40_000 }),
    ];
    updateJobSample(recs, table, DONE_MS + MIN);
    assert.deepEqual(recs.map((r) => [r.pid, Boolean(r.endedAt)]), [[24, true], [96, false]]);
  });
});

describe("background jobs: the process scan", () => {
  it("a failed or empty process scan rejects rather than reading as every job gone", async () => {
    const run = (out, err = null) => (_bin, _args, _opts, cb) => cb(err, out);
    await assert.rejects(listProcesses({ platform: "win32", execFile: run("[]") }), /no processes/);
    await assert.rejects(listProcesses({ platform: "win32", execFile: run("", new Error("exit 3")) }), /scan failed/);
  });
});

describe("background jobs: secrets in command lines are redacted", () => {
  it("redacts secrets passed as separate command-line arguments", () => {
    const c = cleanCmd("node replay.js --runs 3 --password hunter2 --token short-test-token -ApiKey 'abc def'");
    assert.ok(!/hunter2|short-test-token|abc def/.test(c), c);
    assert.equal(c, "node replay.js --runs 3 --password [redacted]");
  });

  it("a quoted secret with escaped quotes is redacted whole, and an unclosed one to the end", () => {
    const c = cleanCmd('node replay.js --password "abc\\"def ghi" --runs 3');
    assert.ok(!/abc|def|ghi/.test(c), c);
    assert.equal(c, "node replay.js --password [redacted]");
    const open = cleanCmd("node replay.js --token 'abc\\'def ghi");
    assert.ok(!/abc|def|ghi/.test(open), open);
  });

  it("an unclosed quoted secret ending in a backslash is redacted whole", () => {
    const bs = String.fromCharCode(92);
    for (const cmd of [`node replay.js --password "abc def${bs}`, `node replay.js --token 'abc def${bs}`]) {
      const c = cleanCmd(cmd);
      assert.ok(!/abc|def/.test(c), c);
    }
  });

  it("a secret flag's value is redacted up to the next --flag or the end, whatever its quoting", () => {
    const bs = String.fromCharCode(92);
    const leaks = [
      // escaped outer quotes, as in a powershell -Command string
      `powershell.exe -Command "node replay.js --password ${bs}"abc def${bs}""`,
      `powershell.exe -Command "node replay.js --token ${bs}'abc def${bs}'"`,
      // escaped quotes inside the value (round 4)
      `node replay.js --password "abc${bs}"def ghi"`,
      `node replay.js --token 'abc${bs}'def ghi`,
      // an unclosed quote ending in a backslash (round 5)
      `node replay.js --password "abc def${bs}`,
      `node replay.js --token 'abc def${bs}`,
      // unquoted values with spaces, and = / : forms
      "node replay.js --api-key=abc def ghi",
      "node replay.js -Token:abc def",
      "node replay.js --secret abc; node next.js def ghi",
    ];
    for (const cmd of leaks) {
      const c = cleanCmd(cmd);
      assert.ok(!/abc|def|ghi/.test(c), `${cmd} -> ${c}`);
      assert.match(c, /\[redacted\]$/);
    }
  });

  it("a secret flag redacts everything after it to the end of the line, quoted or not", () => {
    const bs = String.fromCharCode(92);
    const cases = [
      // a flag-shaped word inside the quoted secret
      `node replay.js --password "abc --bravo def ghi" --runs 3`,
      `node replay.js --token 'abc --bravo def' --runs 3`,
      `powershell.exe -Command "node replay.js --password ${bs}"abc --bravo def${bs}" --runs 3"`,
      // the earlier leaks, now with arguments after them
      `node replay.js --password ${bs}"abc def${bs}" --runs 3 --token 'ghi jkl' --out x.json`,
      `node replay.js --password "abc${bs}"def ghi" --runs 3`,
      `node replay.js --password "abc def${bs} --runs 3`,
      "node replay.js --api-key=abc def --runs 3",
    ];
    for (const cmd of cases) {
      const c = cleanCmd(cmd);
      assert.ok(!/abc|def|ghi|jkl|bravo|runs/.test(c), `${cmd} -> ${c}`);
      assert.match(c, /^(?:powershell\.exe -Command "node|node) replay\.js --(?:password|token|api-key)[ =]\[redacted\]$/);
    }
  });

  it("arguments before the secret flag are kept", () => {
    assert.equal(cleanCmd("node replay.js --runs 3 --out x.json --token abc def"), "node replay.js --runs 3 --out x.json --token [redacted]");
  });

  it("a secret flag inside quotes redacts everything from the flag to the end of the line", () => {
    assert.equal(cleanCmd(`node replay.js "--password=alpha bravo charlie" --runs 3`), `node replay.js "--password=[redacted]`);
    assert.equal(cleanCmd(`node replay.js "--password" "alpha bravo" --runs 3`), `node replay.js "--password [redacted]`);
    assert.equal(cleanCmd(`node replay.js '--token alpha bravo'`), `node replay.js '--token [redacted]`);
  });

  it("no secret survives from any leak case found so far", () => {
    const bs = String.fromCharCode(92);
    const leaks = [
      // round 8: the flag itself inside quotes
      `node replay.js "--password=alpha bravo charlie" --runs 3`,
      `node replay.js "--password" "alpha bravo" --runs 3`,
      `node replay.js '--token alpha bravo'`,
      `powershell.exe -Command "node replay.js ${bs}"--password=alpha bravo${bs}" --runs 3"`,
      // round 7: a flag-shaped word inside the quoted secret
      `node replay.js --password "alpha --bravo charlie" --runs 3`,
      `node replay.js --token 'alpha --bravo charlie' --runs 3`,
      // round 6: escaped outer quotes, unquoted values with spaces, = and : forms
      `powershell.exe -Command "node replay.js --password ${bs}"alpha bravo${bs}" --runs 3"`,
      `powershell.exe -Command "node replay.js --token ${bs}'alpha bravo${bs}'"`,
      "node replay.js --api-key=alpha bravo charlie --runs 3",
      "node replay.js -Token:alpha bravo",
      "node replay.js --secret alpha; node next.js bravo charlie",
      // round 5: an unclosed quote ending in a backslash
      `node replay.js --password "alpha bravo${bs}`,
      `node replay.js --token 'alpha bravo${bs}`,
      // round 4: escaped quotes inside the value
      `node replay.js --password "alpha${bs}"bravo charlie" --runs 3`,
      `node replay.js --token 'alpha${bs}'bravo charlie`,
      // round 1: separate arguments, a single-dash flag
      "node replay.js --runs 3 --password alpha --token bravo -ApiKey 'charlie delta'",
      "node replay.js -ApiKey 'alpha bravo' --runs 3",
    ];
    for (const cmd of leaks) {
      const c = cleanCmd(cmd);
      assert.ok(!/alpha|bravo|charlie|delta|next\.js/.test(c), `${cmd} -> ${c}`);
      assert.match(c, /\[redacted\]$/, `${cmd} -> ${c}`);
    }
  });
});

describe("background jobs on Windows (real processes)", { skip: process.platform !== "win32" && "Windows only" }, () => {
  it("the scan reads a process's working directory, and the exit watcher reports its exit code", async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "gd-job-")));
    // The child exits (3) when told to, once the watcher holds it: the two PowerShell starts take
    // seconds on a cold CI runner, so a fixed lifetime could end before the watcher looks.
    const child = spawn(process.execPath, ["-e", "process.stdin.once('data', () => process.exit(3)); setTimeout(() => process.exit(9), 120000)"], {
      cwd: dir,
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
    try {
      await new Promise((r) => setTimeout(r, 300));
      const procs = await listProcesses();
      const me = procs.find((p) => p.pid === child.pid);
      assert.ok(me, "the child is listed");
      assert.equal(me.cwd.replace(/\\$/, "").toLowerCase(), dir.toLowerCase());
      const events = [];
      const done = new Promise((resolve) => {
        const w = watchJobExits([{ pid: child.pid, startedAt: new Date(me.createdMs).toISOString() }], (e) => {
          events.push(e);
          if (e.watching) child.stdin.write("exit\n");
          if ("exitCode" in e || e.gone) resolve(w);
        });
        assert.ok(w);
      });
      const w = await done;
      w.stop();
      assert.deepEqual(events.map((e) => Object.keys(e).sort().join()), ["pid,watching", "endedAt,exitCode,pid"]);
      assert.equal(events.at(-1).pid, child.pid);
      assert.equal(events.at(-1).exitCode, 3);
    } finally {
      child.kill();
    }
  });
});
