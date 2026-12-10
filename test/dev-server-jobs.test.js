import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isDevServerCmd, isLauncherCmd } from "../lib/worktree/jobs/dev-servers.js";
import { jobHoldRelease } from "../lib/watcher/core/holds-jobs-release.js";
import { nextHint } from "../lib/wake/hints.js";
import { isDevServerJob, jobRecord, summarizeJobs } from "../lib/worktree/jobs/index.js";
import { MIN, DONE_MS, at, WT, proc, processTable, shell, setup } from "./job-hold-helpers.js";
import { flush } from "./helpers/core-harness.js";

const NODE = '"C:\\Program Files\\nodejs\\node.exe"';
const NPM_BIN = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin";

describe("dev servers: by their command line", () => {
  const servers = [
    "npx wrangler dev --port 8791",
    `${NODE} "${NPM_BIN}\\npx-cli.js" wrangler dev --port 8791`,
    `${NODE} --no-warnings --experimental-vm-modules ${WT}\\node_modules\\wrangler\\wrangler-dist\\cli.js dev --port 8791`,
    "npx wrangler pages dev ./dist",
    "vite",
    "vite --port 5173 --host",
    `${NODE} ${WT}\\node_modules\\vite\\bin\\vite.js --port 5173`,
    "vite preview",
    "next dev",
    `${NODE} ${WT}\\node_modules\\next\\dist\\bin\\next dev -p 3000`,
    "nuxt dev",
    "npx nuxi dev",
    "astro dev",
    "webpack-dev-server --hot",
    "webpack serve --mode development",
    "npx http-server dist -p 8080",
    "npx serve build",
    `${NODE} "${NPM_BIN}\\npm-cli.js" run dev`,
    "npm run dev -- --port 3000",
    "pnpm dev",
    "pnpm --filter web dev",
    "pnpm exec vite",
    "yarn workspace web dev",
    "npx wrangler -c wrangler.local.toml dev",
    "vite --outDir build",
    "bun run dev",
    "ng serve",
    "python -m http.server 8000",
    "C:\\Python312\\python.exe manage.py runserver",
    "python -m flask run",
    "flask --debug run",
    "npx wrangler --local dev",
    "pnpm -w dev",
    "npx -p wrangler wrangler dev --port 8791",
    `${NODE} -r dotenv/config ${WT}\\node_modules\\vite\\bin\\vite.js`,
    `${NODE} ${WT}\\node_modules\\@docusaurus\\core\\bin\\docusaurus.mjs start`,
    '"C:\\Users\\me\\scoop\\shims\\hugo.exe" server',
    "ruby C:/Ruby/bin/jekyll serve",
    "cross-env NODE_ENV=development vite",
  ];
  const notServers = [
    "vite build",
    `${NODE} ${WT}\\node_modules\\vite\\bin\\vite.js build`,
    "next build",
    "npx wrangler deploy",
    "npm run build",
    "npm test",
    "npm run test:e2e",
    "npx vitest run",
    `${NODE} ${WT}\\node_modules\\vitest\\vitest.mjs run`,
    "node scripts/replay.mjs",
    `${WT}\\node_modules\\@cloudflare\\workerd-windows-64\\bin\\workerd.exe serve --binary`,
    "node scripts/build.mjs serve",
    "python serve.py",
    "node scripts/serve.mjs",
    `${NODE} ${WT}\\tools\\http-server.js`,
    "npm run dev:test",
    "node serve.mjs",
    "node vite.js",
    `${NODE} ${WT}\\node_modules\\@docusaurus\\core\\lib\\commands\\serve.js`,
    "npm run vite",
    "yarn run next start",
    "parcel watch src/index.html",
    // A flag's value is no sub-command or script; a flag known to take none doesn't hide one.
    "flask --app run db upgrade",
    "npx wrangler --env dev deploy",
    "pnpm --filter dev build",
    "npm --prefix preview run build",
    "pnpm -F serve test",
    "npm -w dev test",
    "vite --force build",
    "parcel --no-cache build src/index.html",
    'bash.exe -c "npm run dev"',
    "",
  ];
  for (const cmd of servers) it(`serves: ${cmd}`, () => assert.equal(isDevServerCmd(cmd), true));
  for (const cmd of notServers) it(`does not serve: ${cmd || "(empty)"}`, () => assert.equal(isDevServerCmd(cmd), false));

  it("a package manager or npx only launches what runs; node running a script does not", () => {
    for (const cmd of ["npm start", "npm run dev:web", `${NODE} "${NPM_BIN}\\npm-cli.js" start`, "npx vitest", "cross-env A=b vite"]) assert.equal(isLauncherCmd(cmd), true, cmd);
    for (const cmd of ["node server.js", "vite", "bash.exe -c npm start", ""]) assert.equal(isLauncherCmd(cmd), false, cmd);
  });
});

describe("dev servers: a job that is one", () => {
  const rec = (pid, ppid, name, cmd, o = {}) => ({ ...jobRecord({ pid, ppid, rootPid: 1, name, cmd, createdMs: DONE_MS - 10 * MIN, cpuMs: 0 }), ...o });
  const shellRec = rec(1, 0, "bash.exe", 'bash.exe -c "npm run dev"', { wrapper: true });
  const npm = rec(2, 1, "node.exe", `${NODE} "${NPM_BIN}\\npm-cli.js" run dev`);
  const viteShell = rec(3, 2, "cmd.exe", 'cmd.exe /d /s /c "vite"');
  const vite = rec(4, 3, "node.exe", `${NODE} ${WT}\\node_modules\\vite\\bin\\vite.js`);
  const esbuild = rec(5, 4, "esbuild.exe", `${WT}\\node_modules\\@esbuild\\win32-x64\\esbuild.exe --service`);

  it("a server, its shells and what it starts are a dev server", () => {
    assert.equal(isDevServerJob([shellRec, npm, viteShell, vite, esbuild]), true);
    // Its launcher gone, the server itself still is one.
    assert.equal(isDevServerJob([shellRec, { ...npm, endedAt: at(0) }, viteShell, vite, esbuild]), true);
  });

  it("other work in the same shell, a shell alone, or a record without its parent is not", () => {
    const tests = rec(6, 1, "node.exe", `${NODE} ${WT}\\node_modules\\vitest\\vitest.mjs run`);
    assert.equal(isDevServerJob([shellRec, npm, viteShell, vite, tests]), false, "`vite & npm test`");
    assert.equal(isDevServerJob([shellRec]), false);
    const { ppid: _, ...old } = esbuild;
    assert.equal(isDevServerJob([shellRec, npm, viteShell, vite, old]), false, "a hold from before `ppid` was kept");
  });

  it("a script by another name above the server it starts (`npm run dev:web`, `npm start`) is the server's launcher", () => {
    for (const script of ["run dev:web", "start"]) {
      const launcher = rec(2, 1, "node.exe", `${NODE} "${NPM_BIN}\\npm-cli.js" ${script}`);
      assert.equal(launcher.launcher, true);
      assert.equal(isDevServerJob([shellRec, launcher, viteShell, vite, esbuild]), true, script);
    }
    // A launcher beside the server, not above it, is its own work: `vite & npm ci`.
    const install = rec(7, 1, "node.exe", `${NODE} "${NPM_BIN}\\npm-cli.js" ci`);
    assert.equal(isDevServerJob([shellRec, npm, viteShell, vite, install]), false);
    // Nor does a launcher above other work count: `npx vitest`.
    const npx = rec(2, 1, "node.exe", `${NODE} "${NPM_BIN}\\npx-cli.js" vitest`);
    const vitest = rec(4, 3, "node.exe", `${NODE} ${WT}\\node_modules\\vitest\\vitest.mjs`);
    assert.equal(isDevServerJob([shellRec, npx, viteShell, vitest]), false);
  });

  it("the wake marks a running dev server and counts them", () => {
    const t = new Date(DONE_MS).toISOString();
    const recs = [shellRec, npm, viteShell, vite, esbuild].map((r) => ({ ...r, sampledAt: t }));
    const summary = summarizeJobs(recs, DONE_MS);
    assert.equal(summary.jobs[0].devServer, true);
    assert.equal(summary.devServersRunning, 1);
    const ended = summarizeJobs(recs.map((r) => ({ ...r, endedAt: t })), DONE_MS);
    assert.equal(ended.jobs[0].devServer, undefined);
    assert.equal(ended.devServersRunning, undefined);
  });
});

/** T3 and claude.exe, from the shared table. */
const base = () => processTable().filter((p) => p.pid === 10 || p.pid === 20);
/** `npx wrangler dev --port 8791` as Windows runs it, through bash under claude.exe; `cpuMs` is the server's CPU so far. */
const wrangler = (cpuMs) => [
  proc(22, 20, "bash.exe", { cmd: 'bash.exe -c "npx wrangler dev --port 8791"' }),
  proc(23, 22, "node.exe", { cmd: `${NODE} "${NPM_BIN}\\npx-cli.js" wrangler dev --port 8791`, cwd: `${WT}\\`, cpuMs: 900 }),
  proc(24, 23, "cmd.exe", { cmd: 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "wrangler dev --port 8791"', cwd: `${WT}\\` }),
  proc(25, 24, "node.exe", { cmd: `${NODE} ${WT}\\node_modules\\wrangler\\wrangler-dist\\cli.js dev --port 8791`, cwd: `${WT}\\`, cpuMs }),
  proc(26, 25, "workerd.exe", { cmd: `${WT}\\node_modules\\@cloudflare\\workerd-windows-64\\bin\\workerd.exe serve --binary`, cwd: `${WT}\\`, cpuMs: 300 }),
];
/** `npm test` in its own shell; `cpuMs` is the runner's CPU so far. */
const testRun = (cpuMs) => [
  proc(32, 20, "bash.exe", { cmd: 'bash.exe -c "npm test"', createdMs: DONE_MS - 5 * MIN }),
  proc(33, 32, "node.exe", { cmd: `${NODE} ${WT}\\node_modules\\vitest\\vitest.mjs run`, cwd: `${WT}\\`, createdMs: DONE_MS - 5 * MIN, cpuMs }),
];
/** A counter that grows by `step` each time it is read (CPU used between scans). */
const growing = (step) => {
  let ms = 5000;
  return () => (ms += step);
};

async function heldTurn(procs) {
  const s = setup({ procs });
  s.core.applyHttpSnapshot({ threads: [shell()] });
  await s.core.evaluate();
  await flush();
  assert.deepEqual(s.posts, [], "held at first");
  assert.ok(s.logs.some((l) => l.event === "hold-background-jobs"));
  return s;
}

const after = async (s, ms) => {
  await s.tick(ms);
  await s.core.evaluate();
  await flush();
};

describe("dev servers: when a hold lets go (jobHoldRelease)", () => {
  const iso = (ms) => new Date(DONE_MS + ms).toISOString();
  const server = { pid: 2, ppid: 1, rootPid: 2, name: "node.exe", devServer: true, startedAt: iso(-10 * MIN), cpuMs: 5_100, prevCpuMs: 5_000, prevSampledAt: iso(MIN), sampledAt: iso(2 * MIN) };
  const hold = (procs) => ({ since: iso(0), sampledAt: iso(2 * MIN), procs });

  it("idle dev servers over a long enough look go; a short look or an unsampled hold waits", () => {
    assert.equal(jobHoldRelease(hold([server])), "dev-servers-idle");
    assert.equal(jobHoldRelease(hold([{ ...server, prevSampledAt: iso(2 * MIN - 10_000) }])), null, "a 10 s look");
    const { prevCpuMs: _c, prevSampledAt: _s, ...first } = server;
    assert.equal(jobHoldRelease(hold([first])), null, "one look only");
  });

  it("a child that used its CPU and exited between the two looks holds that look; the next one lets go", () => {
    const compile = { pid: 3, ppid: 2, rootPid: 2, name: "esbuild.exe", startedAt: iso(70_000), cpuMs: 40_000, sampledAt: iso(MIN + 10_000), endedAt: iso(MIN + 50_000) };
    assert.equal(jobHoldRelease(hold([server, compile])), null);
    const later = { ...server, prevCpuMs: 5_100, cpuMs: 5_200, prevSampledAt: iso(2 * MIN), sampledAt: iso(3 * MIN) };
    assert.equal(jobHoldRelease({ ...hold([later, compile]), sampledAt: iso(3 * MIN) }), "dev-servers-idle");
  });

  it("every process gone: exited once a look came after the last exit", () => {
    const gone = { ...server, endedAt: iso(2 * MIN + 5_000) };
    assert.equal(jobHoldRelease(hold([gone])), "resample");
    assert.equal(jobHoldRelease({ ...hold([gone]), sampledAt: iso(3 * MIN) }), "exited");
  });
});

describe("dev servers: a completed wake held only for them", () => {
  it("an idle dev server lets the completed wake go once a look sees it idle, and the wake says it still runs", async () => {
    const idle = growing(500);
    const s = await heldTurn(() => [...base(), ...wrangler(idle())]);
    await after(s, 2 * MIN);
    assert.deepEqual(s.posts.map((p) => p.status), ["completed"]);
    const wake = s.posts[0];
    assert.equal(wake.devServersRunning, 1);
    assert.match(nextHint(wake), /^completed: review the result; a dev server is still running in the worktree/);
    const job = wake.jobs.find((j) => j.devServer);
    assert.equal(job.running, true);
    assert.match(job.cmd, /wrangler dev --port 8791/);
    const release = s.logs.find((l) => l.event === "release-background-jobs");
    assert.equal(release.reason, "dev-servers-idle");
    assert.ok(release.heldSec <= 2 * 60, "about a minute, not the 40-minute cap");
    assert.ok(s.exits.at(-1).stopped, "the exit watcher is stopped");
    await after(s, 60 * MIN);
    assert.equal(s.posts.filter((p) => !p.resend).length, 1, "no job-running wake for a released hold");
  });

  it("a dev server still working (compiling, or a dev script that is a long build) keeps holding", async () => {
    const busy = growing(20_000);
    const s = await heldTurn(() => [...base(), ...wrangler(busy())]);
    await after(s, 10 * MIN);
    assert.deepEqual(s.posts, []);
    assert.ok(!s.logs.some((l) => l.event === "release-background-jobs"));
  });

  it("a compile the idle server starts between two looks counts all the CPU it used: no release on that look", async () => {
    let compile = false;
    const esbuild = () => proc(27, 25, "esbuild.exe", { cmd: "esbuild.exe --service", cwd: `${WT}\\`, createdMs: DONE_MS + 30_000, cpuMs: 40_000 });
    const s = await heldTurn(() => [...base(), ...wrangler(5000), ...(compile ? [esbuild()] : [])]);
    compile = true;
    await after(s, 90_000);
    assert.deepEqual(s.posts, [], "the new process used 40 s of CPU since the look before");
    compile = false;
    await after(s, 3 * MIN);
    assert.deepEqual(s.posts.map((p) => p.status), ["completed"], "once it is done, the idle server lets the wake go");
  });

  it("a test run (busy or idle) is no dev server and keeps holding", async () => {
    for (const step of [20_000, 0]) {
      const cpu = growing(step);
      const s = await heldTurn(() => [...base(), ...testRun(cpu())]);
      await after(s, 10 * MIN);
      assert.deepEqual(s.posts, [], `cpu step ${step}`);
    }
  });

  it("an idle dev server beside a test run holds until the test run exits, then goes with both", async () => {
    const idle = growing(500);
    const busy = growing(20_000);
    let tests = true;
    const s = await heldTurn(() => [...base(), ...wrangler(idle()), ...(tests ? testRun(busy()) : [])]);
    await after(s, 10 * MIN);
    assert.deepEqual(s.posts, [], "the test run still works");
    tests = false;
    s.exits.at(-1).onEvent({ pid: 33, exitCode: 0, endedAt: new Date(s.clock.now).toISOString() });
    await flush();
    assert.deepEqual(s.posts, [], "not before a scan after the exit");
    await after(s, MIN);
    assert.deepEqual(s.posts, [], "nor on the look the test run exited in: its CPU went with it");
    await after(s, MIN);
    assert.deepEqual(s.posts.map((p) => p.status), ["completed"]);
    const wake = s.posts[0];
    assert.equal(wake.jobs.find((j) => j.pid === 33).exitCode, 0);
    assert.equal(wake.jobs.find((j) => j.pid === 33).running, false);
    assert.equal(wake.jobs.find((j) => j.devServer)?.running, true);
    assert.equal(wake.devServersRunning, 1);
    assert.equal(s.logs.find((l) => l.event === "release-background-jobs").reason, "dev-servers-idle");
  });
});
