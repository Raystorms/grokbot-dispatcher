/** All of T3's threads in a shell snapshot, archived included. */
export const allShellThreads = (shell) => [...(shell?.threads ?? []), ...(shell?.archivedThreads ?? [])];

/** The shell's thread with this full id, archived ones included; null when none. */
export const findShellThread = (shell, id) => allShellThreads(shell).find((t) => t?.id === id) ?? null;

/** Same rule as T3: `settledAt` set or an explicit "settled" override. */
export function isShellThreadSettled(shellThread) {
  return Boolean(shellThread) && (shellThread.settledAt != null || shellThread.settledOverride === "settled");
}
