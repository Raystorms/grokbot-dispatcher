/**
 * What a prompt says about who merges: true when it leaves merging to someone else ("Never merge the PR", "the lead
 * merges"), false when it asks the thread to merge, null when it says nothing. Only a clear sentence counts: "never merge
 * to main" is about the base, "when a user merges two carts" about the product, and a question says nothing. When a prompt
 * says both, what it says last counts.
 */

const PR = "(?:(?:the|this|that|your|its|their|any|own|a)\\s+){0,2}(?:prs?|pull requests?|it|own work)\\b(?!\\s+(?:in)?to\\b)";
const LEADS = "(?:lead|director|maintainer|owner|reviewer|user|i|we)";
/** "Don't merge it until the tests pass" leaves the merge to the thread; "… until I say so" doesn't. */
const NOT_ONLY_YET = `(?!\\s+(?:until|till|before|unless|if|when|while)\\b(?!\\s+(?:(?:the|your)\\s+)?${LEADS}\\b))`;

const NOT_ME = [
  new RegExp(`\\b(?:never|don['’]?t|do not|must not|mustn['’]?t|shouldn['’]?t|should not|not to|without|(?:don['’]?t|do not) want you to)\\s+(?:self-)?merg(?:e|ing)\\s+${PR}${NOT_ONLY_YET}`, "gi"),
  new RegExp(`(?<!\\b(?:when|if|once|after|before|until|unless|while|where|how|should|can|could|do|does|did)\\s+(?:(?:the|a|an|any|your)\\s+)?)\\b${LEADS}(?:['’]ll|\\s+(?:will|does the|do the|handles? the|handles?|only))?\\s+(?:merges?|merging)(?=\\s*(?:[.,;:!)]|$)|\\s+${PR})`, "gi"),
  /\b(?:leave|leaves)\s+(?:the\s+)?merg(?:e|ing)\s+to\b/gi,
];
const ME = [
  new RegExp(`(?:^|[.,;:!\\n]|\\b(?:and|then|please|you can|you may|you should|you to|go ahead and|now))\\s*merge\\s+${PR}`, "gi"),
  /\bself-merge (?:is|when|once|if|after)\b/gi,
];

/** Where in `text` the last match of any of `patterns` ends, or -1. */
const lastEnd = (patterns, text) => Math.max(-1, ...patterns.flatMap((re) => [...text.matchAll(re)].map((m) => m.index + m[0].length)));

export function leadMerges(prompt) {
  let said = null;
  for (const sentence of prompt.split(/(?<=[.!?])\s+|\n+/)) {
    if (/\?\s*$/.test(sentence)) continue;
    const not = lastEnd(NOT_ME, sentence);
    const me = lastEnd(ME, sentence);
    if (not >= 0 || me >= 0) said = not >= me;
  }
  return said;
}
