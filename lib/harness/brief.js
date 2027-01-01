/**
 * What a prompt says about who merges: true when it leaves merging to someone else ("Never merge the PR", "the lead
 * merges", "Do not merge."), false when it asks the thread to merge, null when it says nothing. Only a clear sentence
 * counts: "never merge to main" is about the base, "when a user merges two carts" about the product, and a question says
 * nothing. When a prompt says both, what it says last counts.
 */

const LEADS = "(?:lead|director|maintainer|owner|reviewer|user|i|we)";
const WAIT = "(?:until|till|before|unless|if|when|while)";
/** "Don't merge it until the tests pass" leaves the merge to the thread; "… until I say so" doesn't. */
const NOT_ONLY_YET = `(?!\\s+${WAIT}\\b(?!\\s+(?:(?:the|your)\\s+)?${LEADS}\\b))`;
/** Where a sentence or a part of it ends, with what Markdown puts there. */
const ENDS = "(?=\\s*(?:[.,;:!)*_\"'`]|$)|\\s+[-–—])";

/** A pull request by its name, or by a word that may also stand for a branch. */
const NAMED = "(?:(?:the|this|that|your|its|their|any|own|a)\\s+){0,2}(?:(?:prs?|pull requests?)\\b(?:\\s*#?\\d+\\b)?|own work\\b|#\\d+\\b)";
const IT = `(?:it\\b(?!\\s+(?:in)?to\\b)|(?:this|that|them|anything)\\b(?:${ENDS}|(?=\\s+(?:yet|yourself|${WAIT})\\b)))`;
const PR = `(?:${NAMED}|${IT})`;

const MUST_NOT = "(?:never|don['’]?t|do not|must not|mustn['’]?t|shouldn['’]?t|should not|(?:you|threads?|workers?|agents?)\\s+(?:may not|can(?:no|['’])t|can not))(?:\\s+ever)?";
const NOT_TO = "(?:not\\s+(?:(?:allowed|permitted|supposed)\\s+)?to|without|(?:don['’]?t|do not) want you to)";
const NOT = `\\b(?:${MUST_NOT}|${NOT_TO})\\s+(?:\\w+(?:,\\s*\\w+){0,3},?\\s+n?or\\s+|squash\\s+and\\s+)?(?:(?:self|squash|auto|admin|rebase)[- ])?merg(?:e|ing)(?:,?\\s+or\\s+\\w+)?`;
const NOT_ME = [
  new RegExp(`${NOT}\\s+${PR}${NOT_ONLY_YET}`, "gi"),
  new RegExp(`(?<!\\b(?:when|if|once|after|before|until|unless|while|where|how|should|can|could|do|does|did)\\s+(?:(?:the|a|an|any|your)\\s+)?)\\b${LEADS}(?:['’]ll|\\s+(?:will|does the|do the|handles? the|handles?|only))?\\s+(?:merges?|merging)(?=\\s*(?:[.,;:!)]|$)|\\s+${PR})`, "gi"),
  /\b(?:leave|leaves)\s+(?:the\s+)?merg(?:e|ing)\s+to\b/gi,
];
/** The same with nothing named: "Do not merge.", "don't merge yet", "never merge until I say so". */
const NOT_ME_BARE = [new RegExp(`${NOT}(?:${ENDS}|\\s+(?:yet|yourself)\\b|(?=\\s+${WAIT}\\s+(?:(?:the|your)\\s+)?${LEADS}\\b))`, "gi")];

const ASKED = "(?:^|[.,;:!\\n]|\\b(?:and|then|please|you can|you may|you should|you to|go ahead and|now))\\s*merge";
const ME = [new RegExp(`${ASKED}\\s+${NAMED}(?!\\s+(?:in)?to\\s+(?:your|this|the|my)\\b)`, "gi"), /\bself-merge (?:is|when|once|if|after)\b/gi];
/** "… and merge it": only in a sentence that isn't about branches, as it may be main that is merged. */
const ME_IT = [new RegExp(`${ASKED}\\s+${IT}`, "gi")];
/** "Looks good, merge.": an answer, so a short one. */
const ME_BARE = [new RegExp(`${ASKED}${ENDS}`, "gi")];
const SHORT = 40;

/** A sentence about bringing a branch up to date: a merge in it with nothing named is that one. */
const UPDATES_RE = /\b(?:rebas\w*|conflicts?|cherry-pick\w*)\b/i;
const BRANCHES_RE = /\b(?:fetch|pull(?! requests?\b)|branch(?:es)?|main|master|upstream|origin)\b/i;

/** Where in `text` the last match of any of `patterns` ends, or -1. */
const lastEnd = (patterns, text) => Math.max(-1, ...patterns.flatMap((re) => [...text.matchAll(re)].map((m) => m.index + m[0].length)));

export function leadMerges(prompt) {
  let said = null;
  for (const sentence of prompt.split(/(?<=[.!?])\s+|\n+/)) {
    if (/\?\s*$/.test(sentence)) continue;
    const updates = UPDATES_RE.test(sentence);
    const aboutPr = !updates && !BRANCHES_RE.test(sentence);
    const not = lastEnd([...NOT_ME, ...(updates ? [] : NOT_ME_BARE)], sentence);
    const me = lastEnd([...ME, ...(aboutPr ? ME_IT : []), ...(aboutPr && sentence.length <= SHORT ? ME_BARE : [])], sentence);
    if (not >= 0 || me >= 0) said = not >= me;
  }
  return said;
}
