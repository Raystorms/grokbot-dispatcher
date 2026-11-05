import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseArgv } from "../lib/cli/parse-args.js";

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

  it("parses send with wait and any-thread", () => {
    const r = parseArgv([
      "send",
      "--bot",
      "grok",
      "--thread",
      "th_1",
      "--prompt",
      "go",
      "--wait",
      "--any-thread",
      "--timeout",
      "120",
    ]);
    assert.equal(r.positional[0], "send");
    assert.equal(r.values.thread, "th_1");
    assert.equal(r.flags.wait, true);
    assert.equal(r.flags["any-thread"], true);
    assert.equal(r.values.timeout, "120");
  });

  it("parses compact with wait", () => {
    const r = parseArgv([
      "compact",
      "--bot",
      "grok",
      "--thread",
      "th_1",
      "--wait",
      "--timeout",
      "90",
    ]);
    assert.equal(r.positional[0], "compact");
    assert.equal(r.flags.wait, true);
    assert.equal(r.values.timeout, "90");
  });

  it("takes --search without its text, and still wants a value for every other option", () => {
    assert.deepEqual(parseArgv(["store", "--search", "--pr", "7"]).values, { search: "", pr: "7" });
    assert.deepEqual(parseArgv(["store", "--search"]).values, { search: "" });
    assert.throws(() => parseArgv(["store", "--pr", "--search"]), /Missing value for --pr/);
  });

  it("reads --unsettle as a flag", () => {
    const r = parseArgv(["send", "--unsettle", "--bot", "b"]);
    assert.equal(r.flags.unsettle, true);
    assert.equal(r.values.bot, "b");
  });
});
