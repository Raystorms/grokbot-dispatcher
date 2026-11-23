/**
 * Small helpers the files of the claude backend share (a leaf of this folder: it imports nothing from it).
 */

/**
 * A turn may run in the session, by its registry record: busy or waiting on an approval, or a turn the hooks saw
 * start that hasn't ended (`activity.runStatus`).
 */
export const mayRun = (rec) => rec.state === "busy" || rec.state === "waiting-approval" || rec.activity?.runStatus === "running";
