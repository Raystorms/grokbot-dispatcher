import { readFileSync } from "node:fs";
import { RUNTIME_MODES } from "./config.js";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestration-constants.js";
import { attachmentRefs, discardAttachments, uploadAttachments } from "./attachments.js";
import { newCommandId, orchestrationRpc } from "./ws-rpc.js";
import { getShellSnapshot } from "./client.js";
import { pathsEqual } from "../../worktree/paths.js";

const LAUNCH_TAG = ORCHESTRATION_V2_WS_METHODS.launchThread;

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

export function readPromptSync(values, deps = {}) {
  const read = deps.readFileSync ?? readFileSync;
  if (values["prompt-file"]) {
    return read(values["prompt-file"], "utf8").trimEnd();
  }
  if (values.prompt) return values.prompt;
  throw new Error("requires --prompt or --prompt-file");
}
