/**
 * A lead's explicit progress report. Delivered on demand outside turn-end planning, so pending work, settling
 * delays, pooling and the wake cap do not affect it. It neither reports nor supersedes a completed turn.
 */
export const kind = Object.freeze({
  status: "update",
  reason: "update",
  hint: (payload) => payload.update?.jobDone ? "update: post the final progress report and images" : "update: post the progress report and images",
  selfContained: true,
  readNote: (payload) => payload.update?.truncated
    ? "Progress update text was clipped. Post the supplied text and images. No thread read is needed."
    : "Progress update: the text and image paths are included. No thread read is needed.",
  supersedesCompleted: false,
  completedStillSent: true,
  resend: "never",
  capExempt: true,
});
