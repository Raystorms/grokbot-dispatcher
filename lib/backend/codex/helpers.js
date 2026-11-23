/**
 * Small helpers the files of the codex backend share (a leaf of this folder: it imports nothing from it).
 */

/** An ISO time from Codex's seconds since the epoch, or null when it has none (missing, not a number, or not after 0). */
export const isoFromSec = (s) => (Number.isFinite(s) && s > 0 ? new Date(s * 1000).toISOString() : null);
