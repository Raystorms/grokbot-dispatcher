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

const PR = `(?:(?:(?:the|this|that|your|its|their|any|own|a)\\s+){0,2}(?:prs?|pull requests?|it|own work)\\b(?!\\s+(?:in)?to\\b)|(?:this|that|them|anything)\\b(?:${ENDS}|(?=\\s+(?:yet|yourself|${WAIT})\\b)))`;

const NOT = "\\b(?:never|don['’]?t|do not|must not|mustn['’]?t|shouldn['’]?t|should not|not to|without|(?:don['’]?t|do not) want you to)\\s+(?:\\w+(?:,\\s*\\w+){0,3},?\\s+n?or\\s+)?(?:self-)?merg(?:e|ing)(?:,?\\s+or\\s+\\w+)?";
const NOT_ME = [
  new RegExp(`${NOT}\\s+${PR}${NOT_ONLY_YET}`, "gi"),
  new RegExp(`(?<!\\b(?:when|if|once|after|before|until|unless|while|where|how|should|can|could|do|does|did)\\s+(?:(?:the|a|an|any|your)\\s+)?)\\b${LEADS}(?:['’]ll|\\s+(?:will|does the|do the|handles? the|handles?|only))?\\s+(?:merges?|merging)(?=\\s*(?:[.,;:!)]|$)|\\s+${PR})`, "gi"),
  /\b(?:leave|leaves)\s+(?:the\s+)?merg(?:e|ing)\s+to\b/gi,
];
/** The same with nothing named: "Do not merge.", "don't merge yet", "never merge until I say so". */
const NOT_ME_BARE = [new RegExp(`${NOT}(?:${ENDS}|\\s+(?:yet|yourself)\\b|(?=\\s+${WAIT}\\s+(?:(?:the|your)\\s+)?${LEADS}\\b))`, "gi")];

const ASKED = "(?:^|[.,;:!\\n]|\\b(?:and|then|please|you can|you may|you should|you to|go ahead and|now))\\s*merge";
const ME = [new RegExp(`${ASKED}\\s+${PR}`, "gi"), /\bself-merge (?:is|when|once|if|after)\b/gi];
const ME_BARE = [new RegExp(`${ASKED}${ENDS}`, "gi")];

/** A merge with nothing named, in a sentence about bringing a branch up to date, is that one. */
const UPDATES_RE = /\b(?:rebas\w*|conflicts?|cherry-pick\w*)\b/i;
/** "Looks good, merge." is an answer; the same word at the end of a longer sentence, or one about branches, may mean anything. */
const isAnswer = (s) => s.length <= 40 && !/\b(?:fetch|pull|branch|main|master|upstream)\b/i.test(s);

/** Where in `text` the last match of any of `patterns` ends, or -1. */
const lastEnd = (patterns, text) => Math.max(-1, ...patterns.flatMap((re) => [...text.matchAll(re)].map((m) => m.index + m[0].length)));

export function leadMerges(prompt) {
  let said = null;
  for (const sentence of prompt.split(/(?<=[.!?])\s+|\n+/)) {
    if (/\?\s*$/.test(sentence)) continue;
    const bare = !UPDATES_RE.test(sentence);
    const not = lastEnd([...NOT_ME, ...(bare ? NOT_ME_BARE : [])], sentence);
    const me = lastEnd([...ME, ...(bare && isAnswer(sentence) ? ME_BARE : [])], sentence);
    if (not >= 0 || me >= 0) said = not >= me;
  }
  return said;
}
