import { sameThreadId } from "../../thread-id-forms.js";
import { settleThread } from "./settle-orphaned.js";
import { orchestrationRpc } from "./ws-rpc.js";

const CLEANUP_TIMEOUT_MS = 2_500;
const LIST_TAG = "scheduledTasks.subscribe";
const DELETE_CONCURRENCY = 4;

/** T3's schedule settings read the first list snapshot and delete by id through these same RPCs. */
async function cleanupSchedules(token, threadId, deps) {
  const timeoutMs = deps.timeoutMs ?? CLEANUP_TIMEOUT_MS;
  const fetchImpl = deps.fetch ?? fetch;
  const opts = {
    ...deps,
    timeoutMs,
    fetch: (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }),
  };
  let tasks;
  try {
    const snapshot = await orchestrationRpc(token, LIST_TAG, {}, { ...opts, firstValue: true });
    if (!Array.isArray(snapshot?.tasks)) throw new Error("Missing schedule list");
    tasks = snapshot.tasks.filter((task) =>
      typeof task?.id === "string" && typeof task.boundThreadId === "string" && sameThreadId(task.boundThreadId, threadId));
  } catch (error) {
    // Older T3 servers that lack this RPC answer with this Effect request-tag error.
    if (error.rpcTag === LIST_TAG && error.message.endsWith(`Unknown request tag: ${LIST_TAG}`)) return {};
    return { warnings: ["Could not list T3 scheduled tasks. Check T3's scheduled tasks for this thread."] };
  }
  const deletedScheduledTasks = [];
  const remaining = [];
  for (let offset = 0; offset < tasks.length; offset += DELETE_CONCURRENCY) {
    const batch = tasks.slice(offset, offset + DELETE_CONCURRENCY);
    const results = await Promise.allSettled(batch.map(async ({ id }) => orchestrationRpc(token, "scheduledTasks.delete", { id }, opts)));
    // T3 ScheduledTaskDeleteResult echoes the id (ScheduledTaskService.delete).
    for (const [index, { id }] of batch.entries()) {
      const result = results[index];
      if (result.status === "fulfilled" && result.value?.id === id) deletedScheduledTasks.push(id);
      else remaining.push(id);
    }
  }
  return {
    deletedScheduledTasks,
    ...(remaining.length ? {
      warnings: [`Could not confirm deletion of bound T3 scheduled tasks: ${remaining.join(", ")}. Check T3's scheduled tasks.`],
    } : {}),
  };
}

/** A refused settle leaves schedules as they were, except if the thread is already gone or archived. */
export async function settleWithSchedules(token, threadId, deps = {}) {
  if (deps.dryRun) return settleThread(token, threadId, deps);
  let result;
  try {
    result = await settleThread(token, threadId, deps);
  } catch (error) {
    if (error.code === "thread-gone" || error.code === "thread-archived") {
      error.scheduleCleanup = await cleanupSchedules(token, threadId, deps);
    }
    throw error;
  }
  return { ...result, ...await cleanupSchedules(token, threadId, deps) };
}
