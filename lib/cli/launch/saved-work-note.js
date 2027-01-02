/** `prompt` with what the thread needs to know of the work an earlier one on its task left unfinished (the `saved-work` stage). */
export function withSavedWork(prompt, saved) {
  if (!saved) return prompt;
  const files = `${saved.files} file${saved.files === 1 ? "" : "s"}`;
  return [
    prompt,
    "",
    `An earlier thread on this task left unfinished work (${files}, saved ${saved.savedAt}: ${saved.reason}), which this checkout doesn't have. It may be incomplete. See it with \`git diff HEAD...${saved.ref}/base\` (commits) and \`git diff ${saved.ref}/base ${saved.ref}/work\` (uncommitted edits). To go on from it, run this before you change anything:`,
    `  ${saved.take}`,
    "It merges the work into your files and commits nothing; a conflict is marked in the file.",
  ].join("\n");
}
