// Each fleet guard (lib/harness/guards/): what it stops, what close to it passes, the reason and the way on it gives; and
// allowances, a repository's own guards and turning one off. Nothing here runs the commands: only the hook's answer is read.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { leadMerges } from "../lib/harness/brief.js";
import { GUARDS } from "../lib/harness/guards/index.js";
import { readHarnessLog } from "../lib/harness/log.js";
import { giveGrant, GRANT_MS } from "../lib/state/harness-grants.js";
import { withHome } from "./cli-env.js";
import { CLAUDE_SESSION_UUID, OTHER_CLAUDE_SESSION_UUID } from "./fixtures.js";
import { makeApp, session, writeFiles } from "./harness-helpers.js";
import { gitIn } from "./repo-helpers.js";

const PLAIN = makeApp({ worktree: true });

/** Checks that `t` stops each of `stopped` by `guard` and lets each of `passed` on. */
async function check(t, guard, { stopped = [], passed = [] }) {
  for (const line of stopped) {
    const { denied, text } = await t.command(line);
    assert.ok(denied, `stops: ${line}`);
    assert.ok(text.includes(`guard "${guard}"`), `${line} is stopped by ${guard}: ${text}`);
    assert.match(text, /\nInstead: /, "says what to do instead");
    assert.match(text, new RegExp(`harness allow ${guard} --session ${CLAUDE_SESSION_UUID} --reason`), "and how to go on anyway");
  }
  for (const line of passed) assert.equal((await t.command(line)).denied, false, `passes: ${line}`);
}

describe("fleet guards", () => {
  it("discard-changes: a whole checkout's uncommitted work, only while there is some", async () => {
    const where = makeApp({ worktree: true });
    const t = session(where);
    const wholesale = ["git reset --hard", "git checkout .", "git checkout -- .", "git restore .", "git checkout -f main", "git switch --discard-changes main", "git reset --hard origin/main && npm ci"];
    await check(t, "discard-changes", { passed: [...wholesale, "git clean -fd"], stopped: ["git clean -fdx", "git clean -xdf"] });
    writeFiles(where.app, { "a.txt": "changed\n", "new.txt": "new\n" });
    await check(t, "discard-changes", {
      stopped: [...wholesale, "git clean -fd", "git -C . reset --hard", "bash -c 'git reset --hard'"],
      passed: ["git reset --soft HEAD~1", "git reset a.txt", "git checkout -- a.txt", "git restore a.txt", "git restore --staged .", "git clean -nd", "git checkout -b next", "git status"],
    });
    assert.match((await t.command("git reset --hard")).text, /1 uncommitted change this would throw away \(a\.txt\)/);
    assert.match((await t.command("git clean -fd")).text, /1 uncommitted change this would throw away \(new\.txt\)/, "it leaves the changed file alone");
    await check(t, "discard-changes", { stopped: ["git clean -fd .", "git clean -fd -e keep.txt"], passed: ["git clean -fd build", "git clean -fdx build/out"] });
    writeFiles(where.wt, { "a.txt": "changed\n" });
    await check(t, "discard-changes", {
      stopped: [`git worktree remove --force "${where.wt}"`, "git worktree remove -f ../app-wt-CoreBot-1/", "git worktree remove --force app-wt-CoreBot-1", `cd "$SOMEWHERE" && git worktree remove --force "${where.wt}"`],
      passed: [`git worktree remove "${where.wt}"`, "git worktree remove --force CoreBot-1"],
    });
    const inHome = path.join(where.home, "wt2");
    gitIn(where.app, "worktree", "add", "-q", "-b", "other", inHome);
    await check(t, "discard-changes", { passed: ["git worktree remove --force ~/wt2"] });
    writeFiles(inHome, { "a.txt": "changed\n" });
    await check(t, "discard-changes", { stopped: ["git worktree remove --force ~/wt2"] });
  });

  it("discard-changes: also where there is a great deal of it, or its folder is only known at run time", async () => {
    const where = makeApp();
    const dir = "a-folder-with-a-long-name/".repeat(4);
    writeFiles(where.app, Object.fromEntries(Array.from({ length: 12_000 }, (_, n) => [`${dir}file-${n}.txt`, "x"])));
    gitIn(where.app, "add", "-A");
    const t = session(where);
    assert.match((await t.command("git reset --hard")).text, /12000 uncommitted changes/);
    await check(t, "discard-changes", { stopped: ['cd "$REPO" && git reset --hard', 'cd "$(git rev-parse --show-toplevel)" && git checkout .'] });
  });

  it("shared-stash: a stash another worktree's thread could pop, where there are several", async () => {
    await check(session(PLAIN), "shared-stash", {
      stopped: ['cd "$REPO" && git stash', "git stash", "git stash -u", "git stash push", "git stash pop", "git stash clear", "git stash drop"],
      passed: ["git stash list", "git stash push -u -m core-1", "git stash apply 1a2b3c", "git stash drop stash@{1}", "git stash show -p stash@{0}"],
    });
    assert.equal((await session(makeApp()).command("git stash")).denied, false, "a repository with one checkout has its stash to itself");
  });

  it("force-push: overwriting a remote branch", async () => {
    await check(session(PLAIN), "force-push", {
      stopped: ["git push --force", "git push -f origin feature", "git push -uf origin feature", "git push origin +feature", "git push --mirror", "cd x && git push --force"],
      passed: ["git push", "git push -u origin feature", "git push --force-with-lease", "git push --force-with-lease=feature:abc origin feature", "git fetch --force", 'git commit -m "git push --force"'],
    });
  });

  it("new-worktree: git worktree add, with the command that reuses one instead", async () => {
    const t = session(PLAIN);
    await check(t, "new-worktree", { stopped: ['cd "$REPO" && git worktree add ../x', "git worktree add ../x", "git -C . worktree add -b fix/a ../x origin/main"], passed: ["git worktree list", "git worktree prune"] });
    const { text } = await t.command("git worktree add -b fix/a ../x origin/main");
    assert.match(text, /worktree --worker --repo-path \S*app --branch fix\/a --base origin\/main/);
    assert.match((await t.command("git worktree add --detach ../x abc123")).text, /--repo-path \S*app --base abc123/);
    assert.match((await t.command("git worktree add ../x feature")).text, /--branch feature`? /);
    gitIn(PLAIN.app, "update-ref", "refs/remotes/origin/theirs", "HEAD");
    const flags = async (words) => / --repo-path \S+ (.*?)(?:`| and work)/.exec((await t.command(`git worktree add ../x ${words}`)).text)[1];
    assert.equal(await flags("theirs"), "--branch theirs", "only origin has it: git makes the branch that tracks it");
    assert.equal(await flags("origin/theirs"), "--base origin/theirs", "a remote branch is where to start, not a name for a branch here");
    assert.equal(await flags("HEAD~0"), '--base "HEAD~0"');
    assert.equal((await session(PLAIN, { cwd: PLAIN.root }).command("git worktree add ../x")).denied, false, "outside a repository there is nothing to reuse");
  });

  it("credential-print: sign-in files, and an LFS URL only when it has a login in it", async () => {
    const lfs = (url) => `[lfs]\n\turl = ${url}\n`;
    const where = makeApp({ files: { ".lfsconfig": lfs(`https://alex:${"x".repeat(12)}@lfs.example.com/app`) } });
    const t = session(where);
    await check(t, "credential-print", {
      stopped: ["cat .lfsconfig", "head -3 ./.lfsconfig", "grep url .lfsconfig", "git config -f .lfsconfig --list", "git config lfs.url", "git config --get lfs.url", "git config get lfs.url", "git config -f .lfsconfig -l", "git show HEAD:.lfsconfig", "git lfs env", "GIT_CURL_VERBOSE=1 git lfs pull", "cat ~/.netrc", "cat ~/.git-credentials", "jq . ~/.codex/auth.json", "cat ~/.claude/.credentials.json", "type C:/Users/me/.claude-work/.credentials.json"],
      passed: ["git config -f .lfsconfig lfs.url https://lfs.example.com/app", "git config lfs.locksverify true", "git config --unset lfs.url", "git config set lfs.url https://lfs.example.com/app", "git config -f .lfsconfig --remove-section lfs", "git config -f .lfsconfig --name-only --list", "grep -c url .lfsconfig", "git lfs pull", "git add .lfsconfig", "ls -la ~/.codex", "cat package.json", "git log --oneline"],
    });
    const { denied, text } = await t.tool("Read", { file_path: path.join(where.app, ".lfsconfig") });
    assert.ok(denied);
    assert.ok(!text.includes("lfs.example.com") && !text.includes("xxxx"), "the reason never repeats the value");
    const open = session(makeApp({ files: { ".lfsconfig": lfs("https://lfs.example.com/app") } }));
    await check(open, "credential-print", { passed: ["cat .lfsconfig", "git config lfs.url"] });
    assert.equal((await open.tool("Read", { file_path: path.join(where.app, "a.txt") })).denied, false);
    // From another folder it is the file named that counts, and git's own folder for its config.
    const away = path.relative(PLAIN.app, where.app);
    await check(session(PLAIN), "credential-print", {
      stopped: [`cat "${where.app}/.lfsconfig"`, `cat ${away}/.lfsconfig`, `cd "${where.app}" && cat .lfsconfig`, `git -C "${where.app}" config lfs.url`, "cd ~/.codex && cat auth.json"],
      passed: ["cat .lfsconfig", "cat auth.json"],
    });
    assert.ok((await session(PLAIN).tool("Read", { file_path: path.join(where.app, ".lfsconfig") })).denied);
  });

  it("kill-by-name: the processes every thread runs on", async () => {
    await check(session(PLAIN), "kill-by-name", {
      stopped: ["killall node", "pkill node", "pkill -9 -x claude", "pkill -f codex", "taskkill /F /IM node.exe", "taskkill //F //IM node.exe", "pgrep node | xargs kill -9", "kill $(pgrep -x node)", "ps aux | grep node | awk '{print $2}' | xargs kill -9", "kill -9 $(ps aux | grep '[n]ode' | grep -v grep | awk '{print $2}')", "ps -ef | awk '/claude/{print $2}' | xargs kill", "ps aux | grep -E 'vite|node' | awk '{print $2}' | xargs kill"],
      passed: ["kill 1234", "pgrep node; kill 1234", "pgrep -f my-server | xargs kill", "ps aux | grep node", "ps aux | grep node | grep my-server | awk '{print $2}' | xargs kill", "ps aux | grep -v node | grep vite | awk '{print $2}' | xargs kill", "ps aux | grep node; kill 1234", 'pkill -f "node server.js"', "killall Unity", "taskkill /PID 1234 /F", "pgrep node"],
    });
    const ps = async (command) => (await session(PLAIN).tool("PowerShell", { command })).denied;
    for (const line of ["Get-Process; Stop-Process -Name node -Force", "Stop-Process -Name unity,node", "Get-Process node | Stop-Process -Force", "Get-Process -Name claude | Stop-Process", "Get-Process | Where-Object { $_.Name -eq 'node' } | Stop-Process -Force", "Get-Process | ? ProcessName -like node* | Stop-Process"]) assert.ok(await ps(line), line);
    for (const line of ["Stop-Process -Id 1234", "Get-Process node", "Get-Process Unity | Stop-Process", "Get-Process | Where-Object { $_.Name -eq 'Unity' } | Stop-Process", "Get-Process node; Stop-Process -Id 1234"]) assert.equal(await ps(line), false, line);
  });

  it("machine-power: shutting down or restarting", async () => {
    await check(session(PLAIN), "machine-power", {
      stopped: ["sudo shutdown -h now", "shutdown /r /t 0", "reboot", "systemctl poweroff", "osascript -e 'tell application \"System Events\" to restart'"],
      passed: ["shutdown -c", "shutdown /a", "systemctl restart nginx", "systemctl status", 'echo "reboot"', "grep -r reboot docs"],
    });
    assert.ok((await session(PLAIN).tool("PowerShell", { command: "Restart-Computer -Force" })).denied);
  });

  it("the shipped Unity guard: the editor window, not a batch run", async () => {
    const where = makeApp({ files: { "game/ProjectSettings/ProjectVersion.txt": "6000" } });
    const unity = "/Applications/Unity/Hub/Editor/6000/Unity.app/Contents/MacOS/Unity";
    await check(session(where), "unity-focus", { stopped: [`${unity} -projectPath game`, `grokbot-dispatcher compute run --kind unity -- ${unity} -projectPath game`], passed: [`${unity} -batchmode -quit -projectPath game`] });
  });
});

describe("lead-merges", () => {
  const merges = ["gh pr merge 7 --squash", "gh pr -R example/app merge 7", "gh -R example/app pr merge 7", "gh pr --repo example/app merge 7", "gh pr merge --auto", "gh api -X PUT repos/example/app/pulls/7/merge", "node bin/grokbot-dispatcher.mjs merge --pr 7", "grokbot-dispatcher merge-when-green --pr 7"];

  it("lets a thread merge its own pull request where nothing says otherwise", async () => {
    const t = session(PLAIN);
    await t.prompt("Fix the login page, open a PR and merge it when the tests pass.");
    for (const line of merges) assert.equal((await t.command(line)).denied, false, line);
    assert.equal((await t.tool("mcp__t3-code__pull_request_merge", { number: 7 })).denied, false);
  });

  it("stops it where the repository's rules leave it to the lead", async () => {
    const t = session(makeApp({ rules: { merge: "lead" } }));
    await check(t, "lead-merges", { stopped: merges, passed: ["gh pr view 7", "gh pr merge 7 --disable-auto", "git merge origin/main", "gh pr create"] });
    const tool = await t.tool("mcp__t3-code__pull_request_merge", { number: 7 });
    assert.match(tool.text, /This repository's rules leave merging to the lead/);
  });

  it("stops it where the thread's brief does, until a later prompt asks for the merge", async () => {
    for (const brief of ["Never merge the PR.", "Open a PR. Don't merge it.", "The lead merges.", "Leave merging to me."]) {
      const t = session(makeApp());
      await t.prompt(`Fix the login page. ${brief}`);
      assert.match((await t.command(merges[0])).text, /This thread's brief leaves merging/, brief);
      await t.prompt("Looks good, merge it.");
      assert.equal((await t.command(merges[0])).denied, false);
    }
  });

  it("holds its subagents to the brief too", async () => {
    const where = makeApp();
    await session(where).prompt("Fix the login page. Never merge the PR.");
    assert.ok((await session(where, { agent: "a1" }).command(merges[0])).denied);
    assert.equal((await session(where, { id: OTHER_CLAUDE_SESSION_UUID, agent: "a1" }).command(merges[0])).denied, false, "another thread's subagent has its own");
  });

  it("reads the brief sentence by sentence, and the last word counts", () => {
    const says = {
      true: ["Don't merge it until I say so.", "Merge nothing yet: the lead will merge it.", "Merge it? No, never merge your own PR.", "Stop at PR ready. Not to merge the PR.", "The maintainer merges.", "Do not self-merge the PR.",
        "Open a PR, don't merge.", "Do not merge.", "Never merge.", "Don't self-merge.", "Do not push or merge.", "Don't merge or close the PR.", "Branch from origin/main and open a PR, but don't merge yet.", "**Do not merge**", "Open the PR - do not merge - and report.", "Don't merge until I say so.", "Don't merge this.",
        "Never merge this PR into main.", "Never squash-merge the PR.", "You may not merge the PR.", "Don't merge the PR to main yourself.", "Do not merge #12.", "You can't merge it.", "Never ever merge the PR.", "You are not allowed to merge the PR.", "Don't squash and merge the PR.", "Never merge PR #12 yourself.",
        "Never merge the PR. Before you push, fetch origin/main and merge it.", "Never merge the PR. Then take main and merge it.", "Don't merge the PR. If there are conflicts, resolve them and merge it."],
      false: ["Never merge the PR.\nActually, go ahead and merge it.", "Open a PR, then merge it.", "Never merge the PR.\nLooks good, merge.", "Merge it yourself."],
      null: ["Should I merge it?", "Don't merge it until the tests pass.", "When a user merges two carts, keep both.", "Never merge to main.", "Who merges the PR?", "Fix the merge button.", "Don't merge, rebase onto main.", "Never merge with conflicts.", "Don't merge this branch into yours.", "Don't wait, just start.", "Fetch main and merge.", "Fetch origin/main and merge it.", "It may not merge cleanly."],
    };
    for (const [want, prompts] of Object.entries(says)) for (const p of prompts) assert.equal(String(leadMerges(p)), want, p);
  });

  it("doesn't take talk about branches for it", async () => {
    for (const brief of ["Never merge to main; base on origin/development.", "Merge origin/main into your branch.", "Resolve the merge conflicts."]) {
      const t = session(makeApp());
      await t.prompt(brief);
      assert.equal((await t.command(merges[0])).denied, false, brief);
    }
  });
});

describe("going on past a guard", () => {
  const where = makeApp({ worktree: true });
  const grant = (o = {}) => withHome(where.home, () => giveGrant({ session: CLAUDE_SESSION_UUID, guard: "force-push", reason: "Alex asked", ...o }));
  const push = "git push --force";

  it("is good once, for that guard and session", async () => {
    const t = session(where);
    await grant();
    assert.ok((await t.command("git stash")).denied, "not for another guard");
    assert.ok((await session(where, { id: OTHER_CLAUDE_SESSION_UUID }).command(push)).denied, "nor another session");
    assert.ok((await t.command(`${push}; git stash`)).denied, "and not used up by a call that is stopped anyway");
    assert.equal((await t.command(push)).denied, false);
    assert.ok((await t.command(push)).denied);
  });

  it("isn't used up by a call a `before` rule holds", async () => {
    const held = makeApp({ worktree: true, rules: { rules: [{ id: "push", command: ["git push"], before: true, text: "Check the remote." }] } });
    await withHome(held.home, () => giveGrant({ session: CLAUDE_SESSION_UUID, guard: "force-push", reason: "Alex asked" }));
    const t = session(held);
    assert.match((await t.command(push)).text, /^Held once/);
    assert.equal((await t.command(push)).denied, false);
    assert.match((await t.command(push)).text, /guard "force-push"/);
  });

  it("is for every guard of its name, also a repository's own", async () => {
    const both = makeApp({ worktree: true, rules: { guards: [{ id: "force-push", command: ["git push"], args: ["--force"], reason: "this repository never rewrites" }] } });
    const t = session(both);
    assert.match((await t.command(push)).text, /the fleet's guard "force-push"[\s\S]*the repository's guard "force-push"/);
    await withHome(both.home, () => giveGrant({ session: CLAUDE_SESSION_UUID, guard: "force-push", reason: "Alex asked" }));
    assert.equal((await t.command(push)).denied, false);
    assert.ok((await t.command(push)).denied, "once");
  });

  it("runs out, and one for some minutes is good for every call until then", async () => {
    await grant();
    assert.ok((await session(where, { deps: { now: Date.now() + GRANT_MS + 1000 } }).command(push)).denied);
    await grant({ minutes: 30 });
    const t = session(where);
    assert.equal((await t.command(push)).denied, false);
    assert.equal((await t.command(push)).denied, false);
    assert.ok((await session(where, { deps: { now: Date.now() + 31 * 60_000 } }).command(push)).denied);
  });

  it("is logged with its reason, and a stop without the command", async () => {
    const log = await withHome(where.home, () => readHarnessLog(200));
    assert.ok(log.some((l) => l.kind === "allowed" && l.guard === "force-push" && l.reason === "Alex asked"));
    const blocked = log.find((l) => l.kind === "blocked" && l.guard === "force-push");
    assert.equal(blocked.repo, "app");
    assert.ok(!JSON.stringify(log).includes("git push"));
  });
});

describe("a repository's own guards, and the fleet's switched off", () => {
  it("stop what the rules file says, in that repository", async () => {
    const guards = [
      { id: "no-full-suite", command: ["npm test"], branch: ["epic/*"], reason: "epic branches run targeted tests only", instead: "npm test -- <path>" },
      { id: "main-checkout", edit: ["config/live/**"], reason: "these files are the live ones", allow: "owner" },
    ];
    const t = session(makeApp({ rules: { guards } }));
    assert.equal((await t.command("npm test")).denied, false);
    assert.equal((await t.edit("config/other.json")).denied, false);
    const { text } = await t.edit("config/live/a.json");
    assert.match(text, /^Stopped by the repository's guard "main-checkout"\. These files are the live ones\./);
    assert.match(text, /Only when the user or your lead asked for exactly this/);
    assert.ok((await t.command("echo x > config/live/b.json")).denied, "a redirect writes too");
  });

  it("the fleet's file can switch a guard off on a device", async () => {
    const t = session(makeApp({ worktree: true, fleet: { off: ["shared-stash"] } }));
    assert.equal((await t.command("git stash")).denied, false);
    assert.ok((await t.command("git push --force")).denied);
  });

  it("one whose words can't be read still stops the call, and so does the fleet's next to it", async () => {
    const odd = { rules: [], off: [], guards: [{ id: "odd", command: ["git push"], reason: 7 }] };
    const { denied, text } = await session(PLAIN, { deps: { fleet: [odd] } }).command("git push --force");
    assert.ok(denied);
    assert.match(text, /"force-push", "odd"/);
  });

  it("a guard that breaks is logged and stops nothing, and the others still work", async () => {
    const where = makeApp({ worktree: true });
    writeFiles(where.app, { "a.txt": "changed\n" });
    const t = session(where, { deps: { git: () => { throw new Error("git is broken"); } } });
    assert.equal((await t.command("git reset --hard")).denied, false);
    assert.ok((await t.command("git reset --hard && git stash")).denied);
    const log = await withHome(where.home, () => readHarnessLog(10));
    assert.ok(log.some((l) => l.kind === "error" && l.what === "discard-changes" && /git is broken/.test(l.error)));
  });

  it("each has what the registry asks for", () => {
    for (const g of GUARDS) {
      assert.match(g.id, /^[a-z-]+$/);
      assert.ok(g.about && ["self", "owner"].includes(g.allow) && typeof g.check === "function", g.id);
    }
    assert.equal(new Set(GUARDS.map((g) => g.id)).size, GUARDS.length);
  });

  it("work the same in a worktree, where git's folder is elsewhere", async () => {
    const t = session(PLAIN, { cwd: PLAIN.wt, cli: "codex" });
    await check(t, "shared-stash", { stopped: ["git stash"] });
    gitIn(PLAIN.wt, "status");
  });
});
