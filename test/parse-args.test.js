import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseArgv } from "../lib/parse-args.js";

describe("parseArgv", () => {
  it("parses subcommand and flags", () => {
    const r = parseArgv([
      "launch",
      "--bot",
      "grok",
      "--project",
      "my-app",
      "--instance",
      "claudeAgent",
      "--model",
      "claude-sonnet-5-5",
      "--title",
      "Fix bug",
      "--prompt",
      "I want a fix",
      "--worktree",
      "--repo-path",
      "C:\\repo",
    ]);
    assert.equal(r.positional[0], "launch");
    assert.equal(r.values.bot, "grok");
    assert.equal(r.flags.worktree, true);
    assert.equal(r.values["repo-path"], "C:\\repo");
  });

  it("parses --key=value", () => {
    const r = parseArgv(["auth", "--bot=testbot"]);
    assert.equal(r.values.bot, "testbot");
  });
});
