/**
 * Background jobs of this turn still run (or are being looked for: holds-jobs.js heldForJobs, which starts the look):
 * left unrecorded, sent with them once they end (or as job-running at the cap). Logs nothing here.
 */
export const gate = Object.freeze({
  name: "jobs-held",
  check: (_item, view) => (view.heldForJobs() ? { event: null, outcome: null } : null),
});
