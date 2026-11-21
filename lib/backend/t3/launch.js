import { RUNTIME_MODES } from "./config.js";
import { FALLBACK_RUNTIME_MODE } from "../default.js";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestration-constants.js";
import { attachmentRefs, discardAttachments, uploadAttachments } from "./attachments.js";
import { newCommandId, orchestrationRpc } from "./ws-rpc.js";
import { getShellSnapshot } from "./client.js";
import { pathsEqual } from "../../worktree/paths.js";

const LAUNCH_TAG = ORCHESTRATION_V2_WS_METHODS.launchThread;

/** T3's runtime modes, narrowest first (its RUNTIME_MODE_RANK). */
const RUNTIME_MODE_RANK = ["approval-required", "auto-accept-edits", "auto", "full-access"];

/**
 * The runtime mode a thread on an instance that offers `supported` is launched in. T3 runs a mode the provider doesn't
 * offer as approval-required (every command asks), so a mode it lacks is replaced here by the widest one it offers that
 * is no wider than the one asked for, and `warning` says so. `supported` null (the provider lists none): every mode.
 * @returns {{ runtimeMode: string, warning?: string }}
 */
export function fitRuntimeMode(requested, supported, instanceId) {
  if (!supported?.length || supported.includes(requested)) return { runtimeMode: requested };
  const cap = RUNTIME_MODE_RANK.indexOf(requested);
  const fallback = [...RUNTIME_MODE_RANK].reverse().find((m) => RUNTIME_MODE_RANK.indexOf(m) <= cap && supported.includes(m)) ?? "approval-required";
  return {
    runtimeMode: fallback,
    warning: `Instance ${instanceId} does not offer runtime "${requested}" (it offers ${supported.join(", ")}): the thread runs in "${fallback}".`,
  };
}

/**
 * The mode a T3 thread gets when nothing else says (`runtimeFrom: "default"`): full access, T3's own built-in default.
 * T3 leaves a default equal to its built-in one out of its settings file, so a file that names none means this.
 */
export const T3_FALLBACK_RUNTIME_MODE = "full-access";

/**
 * The runtime mode of the T3 thread that runs the launch (`parentThreadId`, from T3CODE_THREAD_ID), found among T3's
 * live threads: `{ threadId, runtimeMode }`; `{ threadId, unknown: <mode> }` when it runs in a mode this version doesn't
 * know; else null (not in a T3 thread, or one T3 doesn't list, has archived or deleted: such a thread runs no launch,
 * so a variable left over from one passes nothing on).
 */
export function parentRuntimeMode(shell, parentThreadId) {
  if (!parentThreadId) return null;
  const parent = (shell?.threads ?? []).find((t) => t?.id === parentThreadId);
  if (!parent || parent.archivedAt || parent.deletedAt) return null;
  if (RUNTIME_MODES.has(parent.runtimeMode)) return { threadId: parentThreadId, runtimeMode: parent.runtimeMode };
  return typeof parent.runtimeMode === "string" && parent.runtimeMode ? { threadId: parentThreadId, unknown: parent.runtimeMode } : null;
}

const rank = (mode) => RUNTIME_MODE_RANK.indexOf(mode);

/**
 * The runtime mode a T3 thread is launched in, and where it came from (`runtimeFrom`), first that says: the bot's
 * `--runtime` (`flag`); the runtime mode of the thread that launches it (`parent`: a worker a thread delegates runs as
 * that thread does, as T3's own delegate_task does), unless the target project's own T3 override is narrower; T3's own
 * default (`byDefault`: runtime-default.js, `t3-project` or `t3-settings`); else full access, T3's built-in default
 * (`default`). Nothing is widened on a guess: when T3's default can't be known (`byDefault.unreadable`: unread, or a
 * mode this version doesn't know), or the launching thread runs in a mode it doesn't know (`parent.unknown`), the mode
 * is at most the dispatcher's narrower fallback (`auto`; a parent's wider mode is capped to it, since a narrower project
 * override can't be ruled out), and the warning says so. Each is fitted to the provider's modes (fitRuntimeMode), so
 * `auto` from a Claude parent runs on Antigravity, which has no `auto`, in `auto-accept-edits`.
 * @param {{ flag?: string | null, parent?: { runtimeMode?: string, unknown?: string } | null, byDefault?: { runtimeMode?: string, from?: string, unreadable?: boolean } | null, supported?: string[] | null, instanceId?: string }} o
 * @returns {{ runtimeMode: string, runtimeFrom: string, warning?: string }}
 */
export function launchRuntimeMode({ flag, parent, byDefault, supported, instanceId }) {
  const unsure = !flag && (Boolean(byDefault?.unreadable) || Boolean(parent?.unknown));
  const projectCap = byDefault?.from === "t3-project" && Boolean(parent?.runtimeMode) && rank(byDefault.runtimeMode) < rank(parent.runtimeMode);
  let [asked, runtimeFrom] = flag
    ? [flag, "flag"]
    : parent?.runtimeMode && !projectCap
      ? [parent.runtimeMode, "parent"]
      : byDefault?.runtimeMode && !parent?.unknown
        ? [byDefault.runtimeMode, byDefault.from]
        : unsure
          ? [FALLBACK_RUNTIME_MODE, "default"]
          : [T3_FALLBACK_RUNTIME_MODE, "default"];
  const capped = unsure && rank(asked) > rank(FALLBACK_RUNTIME_MODE);
  if (capped) asked = FALLBACK_RUNTIME_MODE;
  const fitted = fitRuntimeMode(asked, supported, instanceId);
  const why = parent?.unknown
    ? `the launching thread runs in "${parent.unknown}", a runtime mode this version doesn't know`
    : "T3's default runtime mode couldn't be read, or is one this version doesn't know";
  const notes = [
    ...(unsure && (runtimeFrom === "default" || capped) ? [`${why}: the thread runs in "${fitted.runtimeMode}". Pass --runtime to choose.`] : []),
    ...(fitted.warning ? [fitted.warning] : []),
  ];
  return { runtimeMode: fitted.runtimeMode, runtimeFrom, ...(notes.length ? { warning: notes.join(" ") } : {}) };
}

/**
 * Build launchThread payload (without commandId).
 * Contract: pingdotgg/t3code OrchestrationV2ThreadLaunchInput.
 */
export function buildLaunchPayload({
  projectId,
  title,
  modelSelection,
  runtimeMode,
  workspaceStrategy,
  promptText,
  messageId,
}) {
  if (!RUNTIME_MODES.has(runtimeMode)) {
    throw new Error(`Invalid runtimeMode "${runtimeMode}"`);
  }
  return {
    projectId,
    title,
    modelSelection,
    runtimeMode,
    interactionMode: "default",
    workspaceStrategy,
    initialMessage: {
      // Chosen here (T3's UI does the same) so the bot can recognise its own prompt in `read`.
      ...(messageId ? { messageId } : {}),
      text: promptText,
      attachments: [],
    },
  };
}

/**
 * @param {string | null | undefined} rootBranch
 *   Branch for `type: "root"` launches (T3 stores this on the thread record).
 */
export function workspaceStrategyFromFlags(flags, worktreeInfo, rootBranch = null) {
  if (flags.worktree) {
    if (!worktreeInfo?.path || !worktreeInfo?.branch) {
      throw new Error(
        "--worktree requires --worktree-path and --branch, or --repo-path to prepare a worktree",
      );
    }
    return {
      type: "existing_worktree",
      worktreePath: worktreeInfo.path,
      branch: worktreeInfo.branch,
    };
  }
  if (rootBranch) {
    return { type: "root", branch: rootBranch };
  }
  return { type: "root" };
}

/**
 * After a launch whose answer was lost: the thread T3 created anyway on `worktreePath`, if any.
 * Only threads missing from the snapshot taken before the launch count, so an older (settled)
 * thread on a reused worktree is never taken for it. Returns null if T3 can't be asked.
 */
export async function findThreadFromLostLaunch(token, { worktreePath, threadIdsBefore }, deps = {}) {
  let shell;
  try {
    shell = await (deps.getShellSnapshot ?? getShellSnapshot)(token, deps);
  } catch {
    return null;
  }
  const all = [...(shell.threads ?? []), ...(shell.archivedThreads ?? [])];
  return (
    all.find((t) => t.worktreePath && pathsEqual(t.worktreePath, worktreePath) && !threadIdsBefore.has(t.id)) ?? null
  );
}

/**
 * Launch thread via WebSocket RPC (Effect protocol).
 * Verified against t3-launch.mjs + t3code environmentHttp webSocketTicket endpoint.
 */
export function launchThreadOverWs(token, payload, deps = {}) {
  const timeoutMs = deps.timeoutMs ?? 120_000;
  const fullPayload = { commandId: newCommandId(), ...payload };
  return orchestrationRpc(token, LAUNCH_TAG, fullPayload, { ...deps, timeoutMs }).then(
    (value) => ({
      threadId: value.threadId,
      resumed: value.resumed ?? false,
    }),
  );
}

/**
 * Upload `attachments` (checked by inspectAttachmentPaths) and launch with them on the first message.
 * T3 claims them before the thread starts: if it refuses, this throws and no thread or turn exists.
 * @returns {{ threadId, resumed, attachments }} attachments: the uploaded files
 */
export async function launchThreadWithAttachments(token, payload, attachments, deps = {}) {
  if (!attachments?.length) return { ...(await launchThreadOverWs(token, payload, deps)), attachments: [] };
  const uploaded = await (deps.uploadAttachments ?? uploadAttachments)(token, attachments, deps);
  try {
    const launched = await launchThreadOverWs(
      token,
      {
        ...payload,
        // T3 claims the uploads against a thread id chosen here (the MCP launch does the same).
        threadId: payload.threadId ?? newCommandId(),
        initialMessage: { ...payload.initialMessage, attachments: attachmentRefs(uploaded) },
      },
      deps,
    );
    return { ...launched, attachments: uploaded };
  } catch (e) {
    await discardAttachments(token, uploaded, deps);
    throw e;
  }
}
