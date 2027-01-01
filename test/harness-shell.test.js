// How the harness reads a shell line (lib/harness/shell.js, commands.js): which commands it runs, with which words, in
// which folder. What only looks like a command (a commit message, a heredoc's text, a comment) is none.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import path from "node:path";
import { commandsIn, gitCall, wordsAfter } from "../lib/harness/commands.js";

const cwd = path.resolve("/Users/me/app");
const run = (text, shell = "posix") => commandsIn(text, { shell, cwd });
const lines = (text, shell) => run(text, shell).map((c) => [c.program, ...c.argv.slice(1)].join(" "));

describe("reading a posix shell line", () => {
  it("splits at every separator and keeps quoted words whole", () => {
    assert.deepEqual(lines("a 1 && b '2 3' || c \"4; 5\" ; d | e & f\ng"), ["a 1", "b 2 3", "c 4; 5", "d", "e", "f", "g"]);
  });

  it("takes text for text: messages, heredocs, comments", () => {
    assert.deepEqual(lines('git commit -m "never git push --force; rm -rf /"'), ["git commit -m never git push --force; rm -rf /"]);
    assert.deepEqual(lines("cat <<'EOF' > notes.md\ngit push --force\nEOF\necho done"), ["cat", "echo done"]);
    assert.deepEqual(lines("echo a # git push --force"), ["echo a"]);
    assert.deepEqual(lines("git commit -F - <<EOF\ngit stash\nEOF"), ["git commit -F -"]);
  });

  it("reads what a nested shell, a substitution or a subshell runs", () => {
    assert.ok(lines('bash -lc "cd x && git push --force"').includes("git push --force"));
    assert.ok(lines("echo $(git stash)").includes("git stash"));
    assert.ok(lines("(cd /tmp; git stash)").includes("git stash"));
    assert.ok(lines("sh <<'EOF'\ngit stash\nEOF").includes("git stash"), "a heredoc is the script when a shell reads it");
  });

  it("isn't thrown off by quotes in text inside a substitution", () => {
    const subs = (text) => run(text).map(gitCall).filter(Boolean).map((c) => c.sub);
    const message = "git commit -m \"$(cat <<'EOF'\nDon't stop (here\nEOF\n)\" && git push --force";
    assert.deepEqual(subs(message), ["commit", "push"]);
    assert.deepEqual(subs("echo \"$(cat <<EOF\nit's 5 o'clock\nEOF\n)\"; git stash"), ["stash"]);
    assert.deepEqual(subs("echo \"$(grep \")\" a.txt)\"; git stash"), ["stash"]);
    assert.deepEqual(subs("echo $(cat <<< \"it's )\"); git stash"), ["stash"]);
    assert.deepEqual(subs("echo $(ls # don't )\n); git stash"), ["stash"]);
  });

  it("takes wrappers, assignments and keywords off", () => {
    assert.deepEqual(lines("FOO=1 sudo -u me env BAR=2 timeout 30 nice -n 5 git push --force"), ["git push --force"]);
    assert.deepEqual(lines("if true; then git stash; fi").filter((l) => l.startsWith("git")), ["git stash"]);
    assert.deepEqual(run("GIT_TRACE=1 git fetch")[0].env, { GIT_TRACE: "1" });
  });

  it("reads the command that waits for its turn in the compute queue", () => {
    const bin = 'node "/opt/grokbot-dispatcher/bin/grokbot-dispatcher.mjs"';
    assert.deepEqual(lines("grokbot-dispatcher compute run -- npm test"), ["npm test"]);
    assert.deepEqual(lines(`${bin} compute run --kind unity --ignore-owner --output Builds/Player Unity -projectPath game`), ["unity -projectPath game"]);
    assert.deepEqual(lines(`${bin} compute run -- sh -c "cd x && git stash"`), ["git stash"]);
    assert.deepEqual(lines("grokbot-dispatcher compute status"), ["grokbot-dispatcher compute status"]);
  });

  it("names the program without its folder or .exe", () => {
    assert.equal(run("/usr/bin/git status")[0].program, "git");
    assert.equal(run('"C:/Program Files/Git/cmd/git.exe" status')[0].program, "git");
  });

  it("follows cd, for the rest of its own shell only", () => {
    const dirs = run("cd sub && git status; (cd ../other && git log); git diff").filter((c) => c.program === "git").map((c) => c.dir);
    assert.deepEqual(dirs, [path.join(cwd, "sub"), path.resolve(cwd, "other"), path.join(cwd, "sub")]);
    assert.equal(run("cd && ls").at(-1).dir, homedir());
    assert.equal(run('cd "$SOMEWHERE" && git stash').at(-1).dir, null, "a folder only known at run time is unknown, not guessed");
  });

  it("starts each subshell in its parent's folder, not in the one before it", () => {
    const other = path.resolve(cwd, "../other");
    const dirs = (text, shell) => run(text, shell).filter((c) => c.program === "git").map((c) => c.dir);
    assert.deepEqual(dirs("(cd ../other && git log); (git stash)"), [other, cwd]);
    assert.deepEqual(dirs("X=$(cd ../other && git log) && (git stash) && git diff"), [other, cwd, cwd]);
    assert.deepEqual(dirs("bash -c 'cd ../other; git log'; bash -c 'git stash'"), [other, cwd]);
    assert.deepEqual(dirs("cd ../other; (cd sub; (git log); git log); (git stash)"), [path.join(other, "sub"), path.join(other, "sub"), other]);
    assert.deepEqual(dirs("if (Test-Path x) { Set-Location ../other }; git stash", "powershell"), [other], "PowerShell has one folder for all of them");
  });

  it("goes back with popd and cd -", () => {
    const other = path.resolve(cwd, "../other");
    const last = (text, shell) => run(text, shell).at(-1).dir;
    assert.equal(last("pushd ../other && npm i && popd && git stash"), cwd);
    assert.equal(last("pushd ../other; pushd sub; popd; ls"), other);
    assert.equal(last("pushd ../other; pushd; ls"), cwd, "without a folder it changes places");
    assert.equal(last("popd; ls"), cwd);
    assert.equal(last("(pushd ../other); popd; ls"), cwd);
    assert.equal(last("cd ../other && make && cd - && git stash"), cwd);
    assert.equal(last("Push-Location ../other; npm i; Pop-Location; git stash", "powershell"), cwd);
    assert.equal(last("Push-Location; cd ../other; Pop-Location; git stash", "powershell"), cwd);
  });

  it("lists the files a redirect writes", () => {
    assert.deepEqual(run("echo a > x.txt 2>/dev/null; echo b >> y.txt").map((c) => c.writes), [["x.txt", "/dev/null"], ["y.txt"]]);
  });

  it("reads anything without throwing", () => {
    for (const text of ["", "   ", "'", '"', "$(", "`", "<<", "a <<EOF", "((", "))", "|||", "\\", "cat <<<", "${", "a\0b", "&&&&", "bash -c"]) assert.doesNotThrow(() => run(text), text);
  });
});

describe("Git Bash on Windows", () => {
  const win = (text) => commandsIn(text, { shell: "posix", cwd: "C:\\Users\\me\\app", platform: "win32" });

  it("has its drives as /c/", () => {
    assert.equal(win("cd /d/work/app && git stash").at(-1).dir, "d:\\work\\app");
    assert.equal(win("cd /cygdrive/d/work && ls").at(-1).dir, "d:\\work");
    assert.equal(win("cd sub && ls").at(-1).dir, "C:\\Users\\me\\app\\sub");
    assert.equal(win("cd 'D:\\work' && ls").at(-1).dir, "D:\\work");
    assert.equal(win("git -C /c/repos/app status").map(gitCall)[0].dir, "c:\\repos\\app");
  });
});

describe("reading a PowerShell line", () => {
  const ps = (text) => lines(text, "powershell");

  it("splits, quotes and calls as PowerShell does", () => {
    assert.deepEqual(ps("git status; git stash | Out-Null"), ["git status", "git stash", "out-null"]);
    assert.deepEqual(ps('& "C:\\Program Files\\Git\\cmd\\git.exe" push --force'), ["git push --force"]);
    assert.deepEqual(ps("git commit -m 'it''s git push --force'"), ["git commit -m it's git push --force"]);
    assert.deepEqual(ps("$x = git stash"), ["git stash"]);
  });

  it("takes here-strings and comments for text", () => {
    const subs = (text) => run(text, "powershell").map(gitCall).filter(Boolean).map((c) => c.sub);
    assert.deepEqual(subs("$m = @'\ngit push --force\ngit stash\n'@\ngit commit -m $m"), ["commit"]);
    assert.deepEqual(ps("git status # git push --force"), ["git status"]);
    assert.deepEqual(ps("<# git stash #> git status"), ["git status"]);
  });

  it("follows Set-Location and finds what Start-Process starts", () => {
    assert.equal(run("Set-Location sub; git stash", "powershell").at(-1).dir, path.join(cwd, "sub"));
    assert.ok(ps("Start-Process -FilePath Unity.exe -ArgumentList '-projectPath','x'").some((l) => l.startsWith("unity")));
  });

  it("keeps a backslash in a path", () => {
    assert.deepEqual(run("type C:\\Users\\me\\.netrc", "powershell")[0].argv, ["type", "C:\\Users\\me\\.netrc"]);
  });
});

describe("git's own options and a rule's words", () => {
  const first = (text) => run(text)[0];

  it("reads the subcommand past git's options, and the folder of -C", () => {
    const call = gitCall(first("git -c user.name=x -C sub --no-pager push --force origin"));
    assert.equal(call.sub, "push");
    assert.deepEqual(call.args, ["--force", "origin"]);
    assert.equal(call.dir, path.join(cwd, "sub"));
    assert.equal(gitCall(first("ls push")), null);
  });

  it("matches a rule's words with flags in between, and nothing that only starts alike", () => {
    assert.deepEqual(wordsAfter(first("gh -R example/app pr create --fill"), "gh pr create"), ["--fill"]);
    assert.deepEqual(wordsAfter(first("npm --prefix web run test -- x"), "npm run test"), ["--", "x"]);
    assert.equal(wordsAfter(first("gh pr view 1"), "gh pr create"), null);
    assert.equal(wordsAfter(first("npm testify"), "npm test"), null);
    assert.deepEqual(wordsAfter(first("npm run build:web"), "npm run build*"), []);
  });
});
