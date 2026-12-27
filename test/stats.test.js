import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCliSync } from "./cli-env.js";
import { SESSION_TOKEN } from "./fixtures.js";
import { tempHome } from "./helpers/temp.js";
import { run } from "../lib/cli/commands/stats.js";
import { parsePmset, readBattery } from "../lib/stats/battery.js";
import { cpuUsagePercent } from "../lib/stats/cpu.js";
import { parseLinuxMounts, parseMacMounts, readDisks } from "../lib/stats/disks.js";
import { parseNvidiaSmi, readGpu } from "../lib/stats/gpu.js";
import { machineStats } from "../lib/stats/index.js";
import { parseMemoryPressure, parseVmStat, readMemory } from "../lib/stats/memory.js";
import { probe } from "../lib/stats/probe.js";
import { parseWindowsProbe, readWindows } from "../lib/stats/windows.js";

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    1000.
Pages wired down:                              2000.
Pages purgeable:                                100.
Anonymous pages:                              5100.
Pages occupied by compressor:                  1000.
Pages tag-storage:                             4915.
`;

const MAC_MOUNTS = `/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)
devfs on /dev (devfs, local, nobrowse)
/dev/disk3s6 on /System/Volumes/VM (apfs, local, noexec, journaled, noatime, nobrowse)
/dev/disk3s2 on /System/Volumes/Preboot (apfs, local, journaled, nobrowse)
/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)
map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)
/dev/disk3s3 on /Volumes/Recovery (apfs, local, journaled, nobrowse)
/dev/disk4s2 on /Volumes/Backup Drive (hfs, local, nodev, nosuid, journaled)
/dev/disk5s1 on /Volumes/Installer (hfs, local, nodev, nosuid, read-only, noowners, quarantine)
//alex@nas.example.com/share on /Volumes/share (smbfs, nodev, nosuid, mounted by me)
`;

const LINUX_MOUNTS = `overlay /var/lib/docker/overlay2/a/merged overlay rw 0 0
proc /proc proc rw 0 0
/dev/nvme0n1p2 / ext4 rw,relatime 0 0
/dev/nvme0n1p1 /boot/efi vfat rw 0 0
/dev/loop0 /snap/core/1 squashfs ro 0 0
/dev/sda1 /mnt/my\\040data ext4 rw 0 0
/dev/sda1 /srv/bind-of-data ext4 rw 0 0
/dev/sdb1 /run/media/me/USB vfat rw 0 0
/dev/sdc1 /run/credentials ext4 rw 0 0
tank/home /tank/home zfs rw 0 0
tank /tank zfs rw 0 0
C:\\134 /mnt/c 9p rw 0 0
`;

const WINDOWS = "disk|C:\\|1000|250\r\ndisk|D:\\|2000|2000\r\ndisk|E:\\||\r\nbattery|64|6\r\n";

const PMSET = (line, drawing = "AC Power") => `Now drawing from '${drawing}'\n -InternalBattery-0 (id=1234)\t${line} present: true\n`;

const cpu = (idle, busy) => ({ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } });

/** A machine for `machineStats`: two cores, half busy between the two readings, and `probe` answering by file name. */
function fakeMachine(platform, outputs = {}, extra = {}) {
  let reading = 0;
  return {
    platform,
    env: {},
    sleep: async () => {},
    os: {
      hostname: () => "test-host",
      uptime: () => 90.6,
      cpus: () => (reading++ ? [cpu(150, 150), cpu(150, 150)] : [cpu(100, 100), cpu(100, 100)]),
      loadavg: () => [1.234, 1, 0.5],
      totalmem: () => 1000,
      freemem: () => 250,
    },
    probe: async (file) => {
      const out = outputs[file.split(/[\\/]/).pop()];
      return out === undefined ? { ok: false, stdout: "", missing: true } : { ok: true, stdout: out, missing: false };
    },
    statfs: async () => ({ bsize: 10, blocks: 100, bavail: 40 }),
    ...extra,
  };
}

describe("stats parsing", () => {
  it("computes CPU usage from two readings, and null when the counters did not move", () => {
    assert.equal(cpuUsagePercent([cpu(100, 100)], [cpu(175, 125)]), 25);
    assert.equal(cpuUsagePercent([cpu(1, 1)], [cpu(1, 1)]), null);
    assert.equal(cpuUsagePercent([], []), null);
  });

  it("counts used memory from vm_stat as app, wired and compressed pages", () => {
    assert.equal(parseVmStat(VM_STAT), (5100 - 100 + 2000 + 1000) * 16384);
    assert.equal(parseVmStat("vm_stat: nothing useful"), null);
    assert.equal(parseMemoryPressure("System-wide memory free percentage: 66%\n"), 66);
    assert.equal(parseMemoryPressure(""), null);
  });

  it("reports the macOS Data volume once, plus browsable writable disks", () => {
    assert.deepEqual(parseMacMounts(MAC_MOUNTS), ["/System/Volumes/Data", "/Volumes/Backup Drive"]);
    assert.deepEqual(parseMacMounts("/dev/disk1s1 on / (apfs, local, read-only)\n"), ["/"]);
  });

  it("reports each Linux device or pool once, without images, boot or container mounts", () => {
    assert.deepEqual(parseLinuxMounts(LINUX_MOUNTS), ["/", "/mnt/my data", "/run/media/me/USB", "/tank"]);
    assert.deepEqual(parseLinuxMounts("overlay / overlay rw 0 0\n"), ["/"]);
  });

  it("reads nvidia-smi's CSV, keeping what a card does not report as null", () => {
    assert.deepEqual(parseNvidiaSmi("NVIDIA GeForce RTX 4090, 35, 1024, 24564, 51\nTest GPU, [N/A], 0, 8192, [N/A]\n"), [
      { name: "NVIDIA GeForce RTX 4090", utilizationPercent: 35, memoryUsedMB: 1024, memoryTotalMB: 24564, temperatureC: 51 },
      { name: "Test GPU", utilizationPercent: null, memoryUsedMB: 0, memoryTotalMB: 8192, temperatureC: null },
    ]);
    assert.deepEqual(parseNvidiaSmi("NVIDIA-SMI has failed because it couldn't communicate with the driver\n"), []);
  });

  it("reads each pmset battery state", () => {
    const state = (line, drawing) => parsePmset(PMSET(line, drawing)).state;
    assert.deepEqual(parsePmset(PMSET("80%; AC attached; not charging")), { percent: 80, powerSource: "ac", state: "not charging", charging: false });
    assert.deepEqual(parsePmset(PMSET("55%; discharging; 3:20 remaining", "Battery Power")), { percent: 55, powerSource: "battery", state: "discharging", charging: false });
    assert.deepEqual(parsePmset(PMSET("55%; charging; 1:00 remaining")), { percent: 55, powerSource: "ac", state: "charging", charging: true });
    assert.equal(state("99%; finishing charge; 0:10 remaining"), "charging");
    assert.equal(state("100%; charged; 0:00 remaining"), "full");
    assert.equal(parsePmset("Now drawing from 'AC Power'\n"), null);
    assert.equal(parsePmset("Now drawing from 'AC Power'\n -UPS 1500 (id=1)\t100%; charged; 0:00 remaining present: true\n"), null);
  });

  it("reads Windows drives and battery, skipping incomplete lines", () => {
    assert.deepEqual(parseWindowsProbe(WINDOWS), {
      disks: [
        { mount: "C:", totalBytes: 1000, freeBytes: 250, usedPercent: 75 },
        { mount: "D:", totalBytes: 2000, freeBytes: 2000, usedPercent: 0 },
      ],
      battery: { percent: 64, powerSource: "ac", state: "charging", charging: true },
    });
    assert.deepEqual(parseWindowsProbe("battery|40|2\n").battery, { percent: 40, powerSource: "ac", state: null, charging: null });
    assert.deepEqual(parseWindowsProbe("disk|C:\\|10"), { disks: [], battery: null });
  });
});

describe("stats probes and fallbacks", () => {
  it("answers ok: false, never throwing, for a command that is missing or cannot be spawned", async () => {
    assert.deepEqual(await probe(path.join(tmpdir(), "no-such-program-here"), []), { ok: false, stdout: "", missing: true });
    const thrown = () => {
      throw new Error("spawn failed");
    };
    assert.deepEqual(await probe("x", [], { execFile: thrown }), { ok: false, stdout: "", missing: false });
  });

  it("falls back to os.freemem where vm_stat cannot be read", async () => {
    const mac = await readMemory(fakeMachine("darwin"));
    assert.deepEqual(mac, { totalBytes: 1000, usedBytes: 750, freeBytes: 250, usedPercent: 75 });
  });

  it("leaves out a volume that cannot be read", async () => {
    const statfs = async (mount) => {
      if (mount !== "/") throw new Error("gone");
      return { bsize: 1, blocks: 100, bavail: 25 };
    };
    const disks = await readDisks(fakeMachine("linux", {}, { readFile: async () => LINUX_MOUNTS, statfs }));
    assert.deepEqual(disks, [{ mount: "/", totalBytes: 100, freeBytes: 25, usedPercent: 75 }]);
  });

  it("reads the Windows system drive itself when PowerShell gives no drives, and keeps what it printed before failing", async () => {
    const none = await readWindows(fakeMachine("win32"));
    assert.deepEqual(none.disks, [{ mount: "C:", totalBytes: 1000, freeBytes: 400, usedPercent: 60 }]);
    assert.equal(none.battery, null);
    const cut = await readWindows(fakeMachine("win32", {}, { probe: async () => ({ ok: false, stdout: "disk|C:\\|100|50\n" }) }));
    assert.deepEqual(cut.disks.map((d) => d.usedPercent), [50]);
  });

  it("runs Windows tools by full path only", async () => {
    const asked = [];
    const deps = fakeMachine("win32", {}, { env: { SystemRoot: "D:\\Windows" }, probe: async (file) => (asked.push(file), { ok: false, stdout: "", missing: true }) });
    await readWindows(deps);
    await readGpu(deps);
    assert.equal(asked.length, 3);
    for (const file of asked) assert.ok(path.win32.isAbsolute(file), file);
  });

  it("tries the second nvidia-smi only when the first is not there", async () => {
    const asked = [];
    const broken = async (file) => (asked.push(file), { ok: false, stdout: "", missing: false });
    assert.equal(await readGpu(fakeMachine("win32", {}, { probe: broken })), null);
    assert.equal(asked.length, 1);
  });

  it("reads a Linux laptop's battery and ignores a mouse's", async () => {
    const files = {
      "AC/type": "Mains\n",
      "BAT0/type": "Battery\n",
      "BAT0/capacity": "73\n",
      "BAT0/status": "Discharging\n",
      "hid-mouse/type": "Battery\n",
      "hid-mouse/scope": "Device\n",
      "hid-mouse/capacity": "5\n",
    };
    const deps = {
      platform: "linux",
      readdir: async () => ["AC", "BAT0", "hid-mouse"],
      readFile: async (file) => {
        const text = files[file.replace("/sys/class/power_supply/", "")];
        if (text === undefined) throw new Error("ENOENT");
        return text;
      },
    };
    assert.deepEqual(await readBattery(deps), { percent: 73, powerSource: "battery", state: "discharging", charging: false });
    assert.equal(await readBattery({ ...deps, readdir: async () => ["AC"] }), null);
  });

  it("keeps the rest of the report when the optional probes and the disks fail", async () => {
    const broken = async () => {
      throw new Error("no");
    };
    const stats = await machineStats(fakeMachine("linux", {}, { statfs: broken, readFile: broken, readdir: broken }));
    assert.deepEqual(stats, {
      hostname: "test-host",
      platform: "linux",
      uptimeSeconds: 91,
      cpu: { cores: 2, usagePercent: 50, loadAverage: [1.23, 1, 0.5] },
      memory: { totalBytes: 1000, usedBytes: 750, freeBytes: 250, usedPercent: 75 },
      disks: [],
      gpu: null,
      battery: null,
    });
  });

  it("gives Windows no load average, and its drives, battery and GPU", async () => {
    const stats = await machineStats(fakeMachine("win32", { "powershell.exe": WINDOWS, "nvidia-smi.exe": "Test GPU, 1, 2, 3, 4\n" }));
    assert.equal(stats.cpu.loadAverage, undefined);
    assert.deepEqual(stats.disks.map((d) => d.mount), ["C:", "D:"]);
    assert.equal(stats.battery.percent, 64);
    assert.equal(stats.gpu[0].name, "Test GPU");
  });

  it("reports macOS memory pressure when it is there", async () => {
    const stats = await machineStats(fakeMachine("darwin", { vm_stat: VM_STAT, memory_pressure: "System-wide memory free percentage: 66%", mount: MAC_MOUNTS }));
    assert.equal(stats.memory.pressureFreePercent, 66);
    assert.deepEqual(stats.disks.map((d) => d.mount), ["/System/Volumes/Data", "/Volumes/Backup Drive"]);
  });
});

describe("the stats command", () => {
  const status = { running: true, stream: "connected", lastError: null, backends: { codex: { stream: "disconnected", lastError: "boom" } } };
  const byBackend = { t3: { active: 2, settled: 5 }, codex: { active: 1, settled: 0 } };
  const summary = () => ({ total: 8, active: 3, settled: 5, byBackend });

  it("adds the watcher's state and thread counts", async () => {
    const out = await run({}, "stats", { ...fakeMachine("linux"), watcherStatus: () => status, storeSummary: summary });
    assert.equal(out.ok, true);
    assert.deepEqual(out.watcher, {
      running: true,
      stream: "connected",
      lastError: null,
      threads: { active: 3, settled: 5, byBackend },
      backends: { codex: { stream: "disconnected", lastError: "boom" } },
    });
  });

  it("shows no stream for a watcher that is not running, but keeps why", async () => {
    const stopped = { running: false, reason: "process-gone", stream: "connected", lastError: `Bearer ${SESSION_TOKEN}` };
    const out = await run({}, "stats", { ...fakeMachine("linux"), watcherStatus: () => stopped, storeSummary: summary });
    assert.equal(out.watcher.stream, null);
    assert.equal(out.watcher.reason, "process-gone");
    assert.ok(!out.watcher.lastError.includes(SESSION_TOKEN), out.watcher.lastError);
  });

  it("still reports the machine when the watcher's state cannot be read", async () => {
    const out = await run({}, "stats", {
      ...fakeMachine("linux"),
      watcherStatus: () => {
        throw new Error("unreadable");
      },
    });
    assert.equal(out.ok, true);
    assert.equal(out.watcher, null);
    assert.equal(out.hostname, "test-host");
  });

  it("prints one JSON object on this machine", () => {
    const r = runCliSync(["stats"], { home: tempHome("stats-", { dataDir: false }) });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.platform, process.platform);
    assert.ok(out.cpu.cores > 0 && out.memory.totalBytes > 0 && out.disks.length > 0);
    assert.equal(out.watcher.running, false);
  });
});
