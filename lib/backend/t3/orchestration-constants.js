/**
 * Subset of pingdotgg/t3code packages/contracts/src/orchestrationV2.ts ORCHESTRATION_V2_WS_METHODS.
 * Source commit: d5b7095a097101ace362fa88003fff4c6f44200b (main at implementation time).
 */
export const ORCHESTRATION_V2_WS_METHODS = {
  dispatchCommand: "orchestration.dispatchCommand",
  getThreadProjection: "orchestration.getThreadProjection",
  launchThread: "orchestration.launchThread",
};

/**
 * Subset of pingdotgg/t3code packages/contracts/src/rpc.ts WS_METHODS (tag v0.1.0).
 * Served on the same /ws connection as the orchestration methods.
 */
export const WS_METHODS = {
  projectsMutate: "projects.mutate",
  attachmentsCreateUploadUrl: "attachments.createUploadUrl",
  attachmentsDelete: "attachments.delete",
};
