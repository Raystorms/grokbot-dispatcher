import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readServerRuntime, RUNTIME_MODES } from "./config.js";
import { orchestrationHeaders } from "./t3-client.js";

const LAUNCH_TAG = "orchestration.launchThread";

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

export function workspaceStrategyFromFlags(flags, worktreeInfo) {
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
  return { type: "root" };
}

/**
 * Launch thread via WebSocket RPC (Effect protocol).
 * Verified against t3-launch.mjs + t3code environmentHttp webSocketTicket endpoint.
 */
export function launchThreadOverWs(token, payload, deps = {}) {
  const WebSocketImpl = deps.WebSocket ?? globalThis.WebSocket;
  if (!WebSocketImpl) {
    throw new Error("WebSocket is not available (Node 22+ required)");
  }
  const fetchImpl = deps.fetch ?? fetch;
  const { baseUrl } = deps.serverRuntime ?? readServerRuntime();
  const timeoutMs = deps.timeoutMs ?? 120_000;

  return new Promise(async (resolve, reject) => {
    try {
      const ticketRes = await fetchImpl(`${baseUrl}/api/auth/websocket-ticket`, {
        method: "POST",
        headers: orchestrationHeaders(token),
      });
      if (!ticketRes.ok) {
        reject(new Error(`websocket-ticket failed (${ticketRes.status})`));
        return;
      }
      const { ticket } = await ticketRes.json();
      const wsUrl = `${baseUrl.replace(/^http/, "ws")}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`;
      const ws = new WebSocketImpl(wsUrl);
      const requestId = "1";
      const fullPayload = { commandId: randomUUID(), ...payload };

      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("launchThread timed out waiting for WebSocket response"));
      }, timeoutMs);

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            _tag: "Request",
            id: requestId,
            tag: LAUNCH_TAG,
            payload: fullPayload,
            headers: [],
          }),
        );
      };

      ws.onmessage = (event) => {
        let message;
        try {
          message = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (message._tag === "Exit" && String(message.requestId) === requestId) {
          clearTimeout(timer);
          ws.close();
          if (message.exit?._tag === "Success") {
            resolve({
              threadId: message.exit.value.threadId,
              resumed: message.exit.value.resumed ?? false,
            });
          } else {
            reject(new Error(JSON.stringify(message.exit?.cause ?? message.exit)));
          }
        }
      };

      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("WebSocket error during launchThread"));
      };
    } catch (e) {
      reject(e);
    }
  });
}

export function readPromptSync(values, deps = {}) {
  const read = deps.readFileSync ?? readFileSync;
  if (values["prompt-file"]) {
    return read(values["prompt-file"], "utf8").trimEnd();
  }
  if (values.prompt) return values.prompt;
  throw new Error("launch requires --prompt or --prompt-file");
}
