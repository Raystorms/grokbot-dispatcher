/** A wait for the compute queue as a line for a person (stderr): `compute run`, `verify` and `gate` say it the same way. */
export const waitText = ({ position, waiting, reasons }, what = null) => `compute queue: ${what ? `${what} is ` : ""}waiting, ${position} of ${waiting}: ${reasons.join("; ")}\n`;
