/**
 * What a prompt says about who merges: true when it leaves merging to someone else ("Never merge the PR", "the lead
 * merges"), false when it asks the thread to merge, null when it says nothing. Only a clear sentence counts: "never merge
 * to main" is about the base, not about who merges.
 */

const PR = "(?:(?:the|this|that|your|its|their|any|own|a)\\s+){0,2}(?:prs?|pull requests?|it|own work)";
const NOT_ME = [
  new RegExp(`\\b(?:never|don['’]?t|do not|must not|mustn['’]?t|shouldn['’]?t|should not|not to|without)\\s+(?:self-)?merg(?:e|ing)\\s+${PR}\\b(?!\\s+(?:in)?to\\b)`, "i"),
  /\b(?:lead|director|maintainer|owner|reviewer|user|i|we)(?:\s+(?:will|does the|do the|handles? the|handles?|only))?\s+(?:merges?|merging)\b(?!\s+(?:conflicts?|main|master|origin|the base))/i,
  /\b(?:leave|leaves)\s+(?:the\s+)?merg(?:e|ing)\s+to\b/i,
];
const ME = [new RegExp(`(?:^|[.,;:!\\n]|\\b(?:and|then|please|you can|you may|go ahead and|now))\\s*merge\\s+${PR}\\b`, "i"), /\bself-merge (?:is|when|once|if|after)\b/i];

export function leadMerges(prompt) {
  if (NOT_ME.some((re) => re.test(prompt))) return true;
  return ME.some((re) => re.test(prompt)) ? false : null;
}
