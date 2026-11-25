/**
 * How many threads one call of a command that takes several may name (`settle`, `unsettle`, `archive`, `unarchive`
 * and `read`, lib/cli/helpers.js botAndThreadList), and so how many one `read` a wake names may take (lib/wake/hints.js).
 * Pure: no I/O, and no other module of this repo.
 */
export const MAX_THREADS = 50;
