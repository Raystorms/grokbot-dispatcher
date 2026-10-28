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

export function resolveRuntimeMode(values, flags) {
  const mode = values.runtime ?? "auto";
  if (mode === "full-access" && !flags["allow-full-access"]) {
    throw new Error('Refusing runtimeMode "full-access" without --allow-full-access');
  }
  return mode;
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
 * A command-line argument, single-quoted when it has spaces or other shell characters. Single
 * quotes keep `$`, backticks and commas (an argument separator) literal in PowerShell (and POSIX
 * shells); an embedded single quote is doubled, as PowerShell (grokbot-dispatcher.ps1) expects.
 */
function shellArg(value) {
  const s = String(value);
  // PowerShell also takes the curly quotes ‘ ’ ‚ ‛ as single quotes; each is escaped by doubling.
  return /^[\w%+=:./\\-]+$/.test(s) ? s : `'${s.replace(/['‘’‚‛]/g, "$&$&")}'`;
}

/**
 * Annotate a launch error that happened after grokbot-dispatcher prepared a worktree: the worktree and its
 * branch are kept, so the error names them and the exact flags that launch into it. When the
 * launch request reached T3 but its answer was lost (`outcomeUnknown`) and no new thread showed
 * up on the worktree, T3 may still create it, so the message says to look before retrying.
 * Returns the same error, with `preparedWorktree` for the JSON output.
 */
export function withPreparedWorktree(error, { path: wtPath, branch }) {
  const err = error instanceof Error ? error : new Error(String(error));
  const retry = `--worktree --worktree-path ${shellArg(wtPath)} --branch ${shellArg(branch)}`;
  err.preparedWorktree = {
    worktreePath: wtPath,
    branch,
    retry,
    ...(err.outcomeUnknown ? { launchOutcomeUnknown: true } : {}),
  };
  const kept = `grokbot-dispatcher had prepared worktree ${wtPath} on branch ${branch} and kept it`;
  err.message = err.outcomeUnknown
    ? `${err.message}. The launch reached T3 but its answer was lost, and grokbot-dispatcher could not find a new thread on that worktree in T3; T3 may still have created one, so look for it in T3 before retrying. ${kept}; if there is no thread, launch into it with: ${retry}`
    : `${err.message}. ${kept}; to launch into it, retry with: ${retry}`;
  return err;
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

export function readPromptForCommand(values, commandName, deps = {}) {
  const read = deps.readFileSync ?? readFileSync;
  if (values["prompt-file"]) {
    return read(values["prompt-file"], "utf8").trimEnd();
  }
  if (values.prompt) return values.prompt;
  throw new Error(`${commandName} requires --prompt or --prompt-file`);
}
