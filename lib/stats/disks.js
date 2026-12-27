import { readFile, statfs } from "node:fs/promises";
import { withTimeout } from "../timeouts.js";
import { round1 } from "../usage/numbers.js";
import { probe, PROBE_TIMEOUT_MS } from "./probe.js";

const MAC_DATA = "/System/Volumes/Data";

/**
 * The volumes worth reporting, from macOS `mount` output: local, writable disks the Finder shows. An APFS install
 * splits one container into a sealed `/` and several hidden volumes that all have its free space, so only its Data
 * volume is reported (`/` where there is none).
 */
export function parseMacMounts(text) {
  const found = [];
  for (const line of text.split("\n")) {
    const match = /^(\S+) on (.+) \(([^()]*)\)$/.exec(line.trim());
    if (!match) continue;
    const [, device, mount, raw] = match;
    const options = raw.split(", ");
    if (!device.startsWith("/dev/") || !options.includes("local")) continue;
    const shown = !options.includes("nobrowse") && !options.includes("read-only") && !mount.startsWith("/System/Volumes/");
    if (mount === "/" || mount === MAC_DATA || shown) found.push(mount);
  }
  return found.includes(MAC_DATA) ? found.filter((mount) => mount !== "/") : found;
}

const IMAGE_TYPES = new Set(["squashfs", "iso9660", "udf", "overlay", "tmpfs", "devtmpfs"]);
const SYSTEM_MOUNTS = /^\/(boot|snap|var\/lib\/docker|var\/lib\/kubelet|run(?!\/media\/))(\/|$)/;

/** `/proc/mounts` writes a space, tab, newline or backslash in a path as `\ooo`. */
const unescapeMount = (text) => text.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));

/**
 * The volumes worth reporting, from Linux `/proc/mounts`: block devices and ZFS pools, not images (snaps, ISOs) or
 * boot and container mounts. A device mounted more than once (bind mounts, btrfs subvolumes, a pool's datasets) is
 * reported at its shortest mount point. `/` is always among them, also when it is a container's overlay.
 */
export function parseLinuxMounts(text) {
  const byDevice = new Map();
  for (const line of text.split("\n")) {
    const [device, rawMount, type] = line.split(" ");
    if (!type) continue;
    const mount = unescapeMount(rawMount);
    const block = device.startsWith("/dev/") && !device.startsWith("/dev/loop");
    if ((!block && type !== "zfs") || IMAGE_TYPES.has(type) || SYSTEM_MOUNTS.test(mount)) continue;
    const key = type === "zfs" ? device.split("/")[0] : device;
    const kept = byDevice.get(key);
    if (kept === undefined || mount.length < kept.length) byDevice.set(key, mount);
  }
  const mounts = [...byDevice.values()];
  return mounts.includes("/") ? mounts : ["/", ...mounts];
}

/** One volume as `stats` reports it, or null for one with no size (an empty card reader). */
export function diskEntry(mount, totalBytes, freeBytes) {
  if (!(totalBytes > 0) || !(freeBytes >= 0)) return null;
  return { mount, totalBytes, freeBytes, usedPercent: round1(((totalBytes - freeBytes) / totalBytes) * 100) };
}

/** `free` is what a normal user can still write (`bavail`). A volume that can't be read in time is left out. */
async function statVolume(mount, deps) {
  try {
    const s = await withTimeout((deps.statfs ?? statfs)(mount), PROBE_TIMEOUT_MS);
    return diskEntry(mount, s.blocks * s.bsize, s.bavail * s.bsize);
  } catch {
    return null;
  }
}

async function mountPoints(platform, deps) {
  if (platform === "darwin") {
    const mount = await (deps.probe ?? probe)("/sbin/mount", []);
    const found = parseMacMounts(mount.stdout);
    return found.length ? found : ["/"];
  }
  if (platform === "linux") {
    try {
      return parseLinuxMounts(await (deps.readFile ?? readFile)("/proc/mounts", "utf8"));
    } catch {
      return ["/"];
    }
  }
  return ["/"];
}

/** `[{ mount, totalBytes, freeBytes, usedPercent }]` on macOS and Linux (Windows drives come from lib/stats/windows.js). */
export async function readDisks(deps = {}) {
  const mounts = await mountPoints(deps.platform ?? process.platform, deps);
  return (await Promise.all(mounts.map((mount) => statVolume(mount, deps)))).filter(Boolean);
}

/** The system drive alone, for a Windows where the drive list couldn't be read. */
export async function readSystemDrive(deps = {}) {
  const drive = (deps.env ?? process.env).SystemDrive ?? "C:";
  const volume = await statVolume(`${drive}\\`, deps);
  return volume ? [{ ...volume, mount: drive }] : [];
}
