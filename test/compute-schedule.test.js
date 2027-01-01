// The compute queue's order (lib/compute/schedule.js): short jobs pass long ones, benchmarks run alone, one Unity editor
// at a time, and what the machine and its owner are doing. Pure decisions on a made-up clock; no process is started.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { kindsFor, queueConfig } from "../lib/compute/kinds.js";
import { decide, explain, inOrder, isLong, LOAD_WAIT_MS, QUIET_WAIT_MS } from "../lib/compute/schedule.js";

const MIN = 60_000;
const NOW = 1_000 * MIN;
const KINDS = kindsFor();
const CONFIG = queueConfig();

/** A job of a built-in kind: joined `joined` min ago, expected to take `minutes`; `started` min ago when it runs. */
const job = (id, kind, { minutes = KINDS[kind].minutes, joined = 0, started, ...rest } = {}) => ({
  id,
  kind,
  label: id,
  ...KINDS[kind],
  estimateMs: minutes * MIN,
  joinedAtMs: NOW - joined * MIN,
  state: started === undefined ? "waiting" : "running",
  ...(started === undefined ? {} : { startedAtMs: NOW - started * MIN }),
  ...rest,
});

/** A quiet machine with nobody at it, as lib/compute/machine.js reads it. */
const idle = (over = {}) => ({ atMs: NOW, cpuPercent: 5, ramTotalGb: 64, ramFreeGb: 50, gpuPercent: 0, gpuMemoryPercent: 5, ownerIdleMs: 600 * MIN, outside: {}, ...over });

const judge = (jobs, { machine = idle(), config = CONFIG, now = NOW } = {}) => decide({ jobs, machine, config, now });
const starts = (jobs, opts) => [...judge(jobs, opts)].filter(([, v]) => v.start).map(([id]) => id);
const whyNot = (id, jobs, opts) => judge(jobs, opts).get(id).blocks.map((b) => b.why);

describe("compute queue: order", () => {
  it("considers short jobs before long ones that joined earlier", () => {
    const order = inOrder([job("bake", "render", { joined: 10 }), job("build", "unity-build", { joined: 12 }), job("lint", "tests", { minutes: 1, joined: 0 }), job("unit", "tests", { minutes: 2, joined: 0.5 })]);
    assert.deepEqual(order.map((j) => j.id), ["lint", "unit", "bake", "build"]);
  });

  it("lets a long job be passed only by jobs that joined within about its own length of it", () => {
    const long = job("suite", "tests", { minutes: 30, joined: 31 });
    assert.deepEqual(inOrder([long, job("new", "tests", { minutes: 2, joined: 0 })]).map((j) => j.id), ["suite", "new"]);
  });

  it("starts a short job beside long ones that fill the CPU, at once", () => {
    const jobs = [job("build", "build", { minutes: 40, started: 5 }), job("suite", "tests", { minutes: 30, joined: 20 }), job("unit", "tests", { minutes: 2 })];
    assert.deepEqual(starts(jobs), ["unit"]);
    assert.deepEqual(whyNot("suite", jobs), ["cpu"]);
  });

  it("keeps short jobs waiting only for each other when the machine is full of them", () => {
    const shorts = ["a", "b", "c"].map((id, i) => job(id, "tests", { minutes: 2, joined: 3 - i }));
    const long = job("build", "build", { minutes: 40, started: 5 });
    assert.deepEqual(starts([long, ...shorts]), ["a", "b"]);
    const [blocked] = judge([long, ...shorts]).get("c").blocks;
    assert.deepEqual([blocked.why, blocked.by], ["cpu", ["a", "b"]]);
  });

  it("treats a job that runs past a short one's length as long from then on", () => {
    const over = job("claimed-short", "tests", { minutes: 1, started: 6 });
    assert.equal(isLong(over, { now: NOW, config: CONFIG }), true);
    assert.deepEqual(starts([over, job("a", "tests", { minutes: 2 }), job("b", "tests", { minutes: 2 })]), ["a", "b"]);
  });

  it("runs one Unity editor at a time, and never a bake beside one that needs the same GPU", () => {
    const running = job("import", "unity", { started: 3 });
    const jobs = [running, job("player", "unity-build"), job("tests", "unity", { minutes: 2 }), job("bake", "render")];
    assert.deepEqual(starts(jobs), []);
    assert.deepEqual(judge(jobs).get("tests").blocks, [{ why: "lock", lock: "unity-editor", by: ["import"] }]);
    assert.deepEqual(whyNot("bake", jobs), ["gpu"]);
    const two = queueConfig({ limits: { "unity-editor": 2 } });
    assert.deepEqual(starts([running, job("tests", "unity", { minutes: 2 })], { config: two }), ["tests"]);
  });

  it("keeps two jobs off the same build folder", () => {
    const into = { locks: ["output:/builds/player"] };
    assert.deepEqual(whyNot("b", [job("a", "other", { started: 1, ...into }), job("b", "other", { minutes: 1, ...into })]), ["lock"]);
  });

  it("holds the next place for the first long job kept out, and starts behind it only what won't delay it", () => {
    const jobs = [job("sim", "gpu", { minutes: 20, started: 12, gpu: 50 }), job("bake", "render", { minutes: 30, joined: 29 })];
    // A second simulation would fit beside the first and then keep the bake off the GPU; the suite needs no GPU.
    const second = [...jobs, job("sim2", "gpu", { minutes: 60, gpu: 50 })];
    assert.deepEqual(whyNot("bake", second), ["gpu"]);
    assert.deepEqual(judge(second).get("sim2").blocks, [{ why: "reserved", by: ["bake"] }]);
    assert.deepEqual(starts([...jobs, job("suite", "tests", { minutes: 50 })]), ["suite"]);
  });
});

describe("compute queue: benchmarks run alone", () => {
  it("starts one only on an empty machine, and nothing beside it, not even a short job", () => {
    const bench = job("bench", "benchmark");
    assert.deepEqual(starts([bench]), ["bench"]);
    assert.deepEqual(whyNot("bench", [bench, job("unit", "tests", { minutes: 1, started: 0.1 })]), ["exclusive"]);
    const running = job("bench", "benchmark", { started: 1 });
    const others = [job("unit", "tests", { minutes: 1 }), job("install", "install"), job("bake", "render"), job("bench2", "benchmark")];
    assert.deepEqual(starts([running, ...others]), []);
    for (const o of others) assert.deepEqual(whyNot(o.id, [running, ...others]), ["benchmark"]);
  });

  it("empties the machine for a waiting one: only jobs that end before the running ones do may still start", () => {
    const jobs = [
      job("bake", "render", { minutes: 20, started: 12 }),
      job("bench", "benchmark", { minutes: 5, joined: 30 }),
      job("unit", "tests", { minutes: 2 }),
      job("suite", "tests", { minutes: 15 }),
    ];
    assert.deepEqual(starts(jobs), ["unit"]);
    assert.deepEqual(judge(jobs).get("suite").blocks, [{ why: "reserved", by: ["bench"] }]);
  });

  it("waits for the machine to go quiet with nothing else starting, for a while, then runs anyway", () => {
    const busy = { machine: idle({ cpuPercent: 60 }) };
    const jobs = (o) => [job("bench", "benchmark", { joined: 30, ...o }), job("unit", "tests", { minutes: 2 })];
    assert.deepEqual(starts(jobs(), busy), []);
    assert.deepEqual(whyNot("bench", jobs(), busy), ["not-quiet"]);
    assert.deepEqual(whyNot("unit", jobs(), busy), ["reserved"]);
    assert.deepEqual(starts(jobs({ loadSinceMs: NOW - QUIET_WAIT_MS }), busy), ["bench"]);
  });

  it("never lets two benchmarks, or a benchmark and anything else, overlap over a whole day of jobs", () => {
    // A queue run through on a clock: every job's real length is off from what was expected.
    const kinds = ["unity-build", "render", "tests", "install", "benchmark", "unity", "docker", "build", "gpu", "tests"];
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const jobs = Array.from({ length: 120 }, (_, i) => {
      const kind = kinds[i % kinds.length];
      const minutes = kind === "tests" && i % 2 ? 1 + random() * 3 : KINDS[kind].minutes;
      return job(`${kind}-${i}`, kind, { minutes, joined: -i * 9, real: minutes * (0.5 + random()) });
    });
    for (let t = 0; jobs.some((j) => j.state !== "done"); t += 0.5) {
      const now = NOW + t * MIN;
      assert.ok(t < 5000, `the queue got stuck: ${jobs.filter((j) => j.state !== "done").map((j) => j.id)}`);
      for (const j of jobs) if (j.state === "running" && now - j.startedAtMs >= j.real * MIN) j.state = "done";
      const here = jobs.filter((j) => j.state === "running" || (j.state === "waiting" && j.joinedAtMs <= now));
      for (const [id, v] of decide({ jobs: here, machine: idle({ atMs: now }), config: CONFIG, now })) if (v.start) Object.assign(jobs.find((j) => j.id === id), { state: "running", startedAtMs: now });
      const running = jobs.filter((j) => j.state === "running");
      if (running.some((j) => j.exclusive)) assert.equal(running.length, 1, running.map((j) => j.id).join(", "));
      assert.ok(running.filter((j) => j.locks.includes("unity-editor")).length <= 1);
      assert.ok(running.reduce((n, j) => n + j.gpu, 0) <= 100);
    }
  });
});

describe("compute queue: the machine and its owner", () => {
  it("holds a long job at 85% CPU or memory and a GPU job at 85% GPU; a short job goes on", () => {
    const suite = job("suite", "tests", { minutes: 30 });
    const unit = job("unit", "tests", { minutes: 2 });
    assert.deepEqual(whyNot("suite", [suite, unit], { machine: idle({ cpuPercent: 90 }) }), ["cpu-busy"]);
    assert.deepEqual(starts([suite, unit], { machine: idle({ cpuPercent: 90 }) }), ["unit"]);
    assert.deepEqual(whyNot("suite", [suite], { machine: idle({ ramFreeGb: 8 }) }), ["ram-busy"]);
    assert.deepEqual(whyNot("bake", [job("bake", "render")], { machine: idle({ gpuPercent: 92 }) }), ["gpu-busy"]);
  });

  it("starts no job the free memory can't hold, counting jobs that only just started", () => {
    const small = idle({ ramTotalGb: 24, ramFreeGb: 12 });
    const jobs = [job("player", "unity-build", { started: 0.2 }), job("suite", "tests", { minutes: 2 })];
    assert.deepEqual(whyNot("suite", jobs, { machine: small }), ["ram-busy"]);
  });

  it("waits for memory or CPU that never comes free only for a while, then starts once no long job of the queue adds to it", () => {
    const small = { machine: idle({ ramTotalGb: 16, ramFreeGb: 3, cpuPercent: 95 }) };
    const suite = (held) => job("suite", "tests", { joined: 30, loadSinceMs: NOW - held });
    assert.deepEqual(whyNot("suite", [suite(LOAD_WAIT_MS - MIN)], small), ["ram-busy", "cpu-busy"]);
    assert.deepEqual(starts([suite(LOAD_WAIT_MS)], small), ["suite"]);
    // A long one runs: it goes next, and no other long job takes the place before it. Short ones still pass.
    const busy = { machine: idle({ cpuPercent: 95 }) };
    const jobs = [job("import", "install", { minutes: 20, started: 5 }), suite(LOAD_WAIT_MS), job("later", "other", { minutes: 20 }), job("unit", "other", { minutes: 1 })];
    assert.deepEqual(starts(jobs, busy), ["unit"]);
    assert.deepEqual(whyNot("later", jobs, { machine: idle({ cpuPercent: 84 }) }), ["cpu"]);
    assert.ok(whyNot("suite", jobs, busy).includes("cpu-busy"));
  });

  it("while the owner is at the machine: GPU work waits for a while, benchmarks until they leave, long jobs go one at a time", () => {
    const here = { machine: idle({ ownerIdleMs: 20_000 }) };
    assert.deepEqual(whyNot("bake", [job("bake", "render", { joined: 10 })], here), ["owner"]);
    assert.deepEqual(starts([job("bake", "render", { joined: 31 })], here), ["bake"]);
    assert.deepEqual(whyNot("import", [job("import", "unity")], here), ["owner"]);
    assert.deepEqual(starts([job("tests", "unity", { minutes: 3 })], here), ["tests"]);
    assert.deepEqual(whyNot("bench", [job("bench", "benchmark", { joined: 600 })], here), ["owner"]);
    const two = [job("suite", "tests", { minutes: 30, started: 2 }), job("small", "other", { minutes: 20 })];
    assert.deepEqual(starts(two), ["small"]);
    assert.deepEqual(starts(two, here), []);
    assert.deepEqual(starts([...two, job("unit", "tests", { minutes: 2 })], here), ["unit"]);
    assert.deepEqual(starts([job("bake", "render", { ignoreOwner: true })], here), ["bake"]);
    assert.deepEqual(starts([job("bake", "render")], { ...here, config: queueConfig({ owner: false }) }), ["bake"]);
  });

  it("keeps no place for a job the owner holds: the rest go on", () => {
    const here = { machine: idle({ ownerIdleMs: 20_000 }) };
    assert.deepEqual(starts([job("bench", "benchmark", { joined: 60 }), job("suite", "tests", { minutes: 30 })], here), ["suite"]);
  });

  it("counts an editor opened outside the queue, and not the queue's own twice", () => {
    const open = { machine: idle({ outside: { "unity-editor": 1 } }) };
    assert.deepEqual(whyNot("tests", [job("tests", "unity")], open), ["outside"]);
    const two = { ...open, config: queueConfig({ limits: { "unity-editor": 2 } }) };
    assert.deepEqual(starts([job("own", "unity", { started: 1, minutes: 2 }), job("tests", "unity", { minutes: 2 })], two), ["tests"]);
  });

  it("holds nothing for a machine that can't be read, or a reading from long ago", () => {
    for (const machine of [null, idle({ atMs: NOW - 10 * MIN, cpuPercent: 100, ramFreeGb: 0, ownerIdleMs: 0 })]) assert.deepEqual(starts([job("bake", "render")], { machine }), ["bake"]);
  });

  it("says in words what a job waits for, and for how long still", () => {
    const jobs = [job("import", "unity", { minutes: 20, started: 12 }), job("tests", "unity", { minutes: 2 })];
    const { blocks } = judge(jobs).get("tests");
    assert.deepEqual(explain(blocks, { jobs, now: NOW }), ['the Unity editor is taken by "import" (unity, 12 min in, about 8 min left)']);
  });
});

describe("compute queue: settings", () => {
  it("takes a device's usable numbers and leaves the rest at their defaults", () => {
    const c = queueConfig({ shortMinutes: 3, busyPercent: 900, limits: { docker: 2, install: 0 }, owner: { holdMinutes: 10, idleMinutes: "soon" } });
    assert.deepEqual([c.shortMs, c.busyPercent, c.limits.docker, c.limits.install, c.owner.holdMs, c.owner.idleMs], [3 * MIN, 85, 2, 2, 10 * MIN, 5 * MIN]);
    assert.equal(queueConfig({ enabled: false }).enabled, false);
  });

  it("lets a device change a kind and add its own", () => {
    const kinds = kindsFor({ kinds: { render: { ramGb: 20 }, "cloth-sim": { gpu: 100, minutes: 30, cpu: "lots" }, "Bad Name": { gpu: 1 } } });
    assert.deepEqual([kinds.render.ramGb, kinds.render.gpu], [20, 100]);
    assert.deepEqual([kinds["cloth-sim"].gpu, kinds["cloth-sim"].minutes, kinds["cloth-sim"].cpu], [100, 30, KINDS.other.cpu]);
    assert.equal(Object.hasOwn(kinds, "Bad Name"), false);
  });
});
