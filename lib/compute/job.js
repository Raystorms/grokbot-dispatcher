/**
 * A command as a job for the compute queue: its kind and what it needs, how long it should take, and the key its past
 * durations are kept under. What it asks for comes from, in order: the caller's own numbers, the device's settings for
 * the kind, the kind's row (lib/compute/kinds.js).
 */
import { createHash } from "node:crypto";
import { existsSync, statfsSync, statSync } from "node:fs";
import path from "node:path";
import { codedError } from "../coded-error.js";
import { callingT3ThreadId } from "../env.js";
import { normalizePathForCompare, realpathOr } from "../fs-paths.js";
import { readText } from "../json-store.js";
import { redactStrict } from "../redact.js";
import { measuredMs, readComputeQueue } from "../state/compute-store.js";
import { oneLine } from "../text.js";
import { round1 } from "../usage/numbers.js";
import { classifyCommand } from "./classify.js";
import { COLD_UNITY_MINUTES, kindFields, kindsFor } from "./kinds.js";

const GB = 1024 ** 3;
const LABEL_MAX = 80;

/**
 * The checkout `dir` is in, read from its `.git` alone (no git call): `root`, `shared` (the repository's common git
 * folder, the same for all its worktrees) and `linked` (a worktree, not the main checkout). Null outside one.
 */
export function checkoutOf(dir) {
  for (let at = realpathOr(dir); ; at = path.dirname(at)) {
    const dotGit = path.join(at, ".git");
    if (existsSync(dotGit)) {
      if (statSync(dotGit).isDirectory()) return { root: at, shared: dotGit, linked: false };
      const gitDir = /^gitdir:\s*(.+?)\s*$/m.exec(readText(dotGit) ?? "")?.[1];
      const own = gitDir ? path.resolve(at, gitDir) : dotGit;
      const linked = path.basename(path.dirname(own)) === "worktrees";
      return { root: at, shared: linked ? path.dirname(path.dirname(own)) : own, linked };
    }
    if (path.dirname(at) === at) return null;
  }
}

/** The Unity project a command opens (`-projectPath`, else where it runs), when it has never been imported there. */
function coldUnityProject(argv, cwd) {
  const at = argv.findIndex((a) => /^-projectpath$/i.test(a));
  const project = path.resolve(cwd, at >= 0 && argv[at + 1] ? argv[at + 1] : ".");
  return existsSync(path.join(project, "ProjectSettings", "ProjectVersion.txt")) && !existsSync(path.join(project, "Library", "ArtifactDB")) ? project : null;
}

/** The same work in any worktree of a repository has one key, so what one measured serves the next. */
function keyOf({ name, argv, cwd, cold }) {
  const checkout = checkoutOf(cwd);
  const where = checkout ? [checkout.shared, path.relative(checkout.root, realpathOr(cwd))] : [realpathOr(cwd)];
  return createHash("sha256").update(JSON.stringify([...where.map((p) => normalizePathForCompare(p)), name ?? argv, cold])).digest("hex").slice(0, 20);
}

/**
 * @param {{ argv: string[], cwd: string, kind?: string, needs?: object, label?: string, name?: string, output?: string,
 *   once?: string, ignoreOwner?: boolean }} request `needs` as kindFields takes them; `name`: what its durations are kept under when
 *   its words change from run to run (a check given the changed files); `output`: the folder it writes, which one job
 *   uses at a time; `once`: a key shared with runs whose result would be this one's, which so run one after the other
 * @param {object} [settings] `settings.json`'s `compute`
 * @returns {object} the job for withTurn (lib/compute/queue.js), with `measured` (its length was measured before),
 *   `diskGb`, `diskPath` and, for a Unity project never imported there, `coldProject`
 */
export function buildJob({ argv, cwd, kind, needs = {}, label, name, output, once, ignoreOwner = false }, settings = {}, deps = {}) {
  const kinds = kindsFor(settings);
  const id = kind ?? classifyCommand(argv);
  if (!Object.hasOwn(kinds, id)) throw codedError(`Unknown job kind "${id}" (one of ${Object.keys(kinds).join(", ")})`, "compute-unknown-kind", { hint: "A device adds its own in settings.json under compute.kinds." });
  const given = kindFields(needs);
  const row = { ...kinds[id], ...given };
  const coldProject = row.locks.includes("unity-editor") ? coldUnityProject(argv, cwd) : null;
  const key = keyOf({ name, argv, cwd, cold: Boolean(coldProject) });
  const measured = measuredMs(readComputeQueue(deps), key);
  const minutes = coldProject ? (given.minutes ?? COLD_UNITY_MINUTES) : row.minutes;
  const outputDir = output ? path.resolve(cwd, output) : null;
  return {
    kind: id,
    key,
    // Shown to every thread on the device and kept in the queue's file: a command line can hold a credential.
    label: oneLine(redactStrict(label ?? name ?? argv.join(" ")), LABEL_MAX),
    cwd: realpathOr(cwd),
    cpu: row.cpu,
    gpu: row.gpu,
    ramGb: row.ramGb,
    locks: [...row.locks, ...(outputDir ? [`output:${normalizePathForCompare(outputDir)}`] : []), ...(once ? [`once:${once}`] : [])],
    exclusive: Boolean(row.exclusive),
    estimateMs: Math.round(measured ?? minutes * 60_000),
    measured: measured !== null,
    ignoreOwner: Boolean(ignoreOwner),
    thread: callingT3ThreadId(deps.env ?? process.env),
    diskGb: row.diskGb,
    diskPath: outputDir ?? realpathOr(cwd),
    ...(coldProject ? { coldProject } : {}),
  };
}

/** Free disk space in GB where `dir` is (or will be), or null when it can't be read. */
export function freeDiskGb(dir, deps = {}) {
  let at = path.resolve(dir);
  while (!existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  try {
    const { bavail, bsize } = (deps.statfs ?? statfsSync)(at);
    return (bavail * bsize) / GB;
  } catch {
    return null;
  }
}

/** Refuses (`compute-disk-low`) when the disk the job writes to has less free than it asks for. */
export function assertDiskSpace(job, deps = {}) {
  const free = job.diskGb > 0 ? freeDiskGb(job.diskPath, deps) : null;
  if (free === null || free >= job.diskGb) return;
  throw codedError(`Only ${round1(free)} GB free on the disk of ${job.diskPath}, and a ${job.kind} job wants ${job.diskGb} GB`, "compute-disk-low", {
    hint: "Write to the repository's one build folder instead of a new one per run, remove old build output (`compute clean` removes what the repository lists), or pass --disk <GB> when it really needs less.",
  });
}
