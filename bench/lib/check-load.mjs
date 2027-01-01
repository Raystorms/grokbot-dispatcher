import path from "node:path";
import { pathToFileURL } from "node:url";

/** A module of the checkout being checked (`BENCH_REPO`, set by check.mjs), by its path in the repo. */
export const load = (file) => import(pathToFileURL(path.join(process.env.BENCH_REPO, file)).href);
