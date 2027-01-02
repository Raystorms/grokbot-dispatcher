# Harness rules and guards

A lead's rules usually travel in the brief: every new thread, subagent and review gets the whole list pasted in front of its task, most of it about things that thread never does. The harness takes them out of the brief. Hooks in Claude Code and Codex give a thread a rule at the moment it applies (when it edits that folder, runs that command, opens a pull request) and stop the few actions that do real damage before they run.

- **Rules** are text. They never stop anything; a rule marked `before` holds its first call once so the text is read in time.
- **Guards** stop an action, say why and what to do instead, and give the command that lets it through when it is really meant.
- Each is given once a session, and again after the context was compacted, since the thread has lost it by then. When more apply at once than one message holds (about 6,000 characters), the rest come with the thread's next prompt or call.

It works in every thread of both CLIs on macOS and Windows: ones T3 Code runs, their subagents and delegated tasks, and ones you open yourself.

## Install it on a device

Run this from the main checkout of grokbot-dispatcher, once per computer:

```bash
grokbot-dispatcher harness install --dry-run   # which settings files it would change
grokbot-dispatcher harness install --trust
grokbot-dispatcher harness status
```

It finds the config folder of every Claude Code and Codex account T3 Code runs on this device, and the CLIs' own `~/.claude` and `~/.codex`, and adds its hooks to each: `settings.json` for Claude Code, `hooks.json` for Codex. An account switched off in T3 is left out and named. `--home <folder>` does one folder only.

Your own settings stay as they are. The hooks go after yours, `uninstall` takes out only its own, a copy of the file from before is kept in `~/.grokbot-dispatcher/harness/backups/`, and a file that isn't valid JSON is left alone and reported.

**Codex asks for trust.** Codex runs a hook only after its user trusted that exact definition, and skips it silently until then. `--trust` records that for these hooks and no others, the way Codex's own `/hooks` screen does. Leave it out to review them there yourself. `harness status` asks Codex and says `trusted` or `needs-trust`.

**Sessions already running:** Claude Code usually picks the hooks up by itself; a Codex session has them from its next start.

On Windows, run `grokbot-dispatcher harness update --trust` once after upgrading from the old Codex command. PowerShell needs `&` to run a quoted executable. The old command could be trusted and still fail on every event. The [benchmark](../bench/README.md) checks for rules delivered in each live harness run.

**Updating.** The hooks run this install's own code, so a new version needs nothing more. `harness status` says `outdated` when the hooks' definitions themselves changed or the install moved; `harness update` then rewrites them where they are. In Codex that asks for trust again.

## Add a rule to a repository

A repository's rules are in `.grokbot-dispatcher/rules.json` in its root, committed like any other file, so each repository owns its own. A worktree on a branch from before the file uses the main checkout's.

```json
{
  "rules": [
    { "id": "base", "start": true, "text": "Branch from origin/development and open pull requests against it." },
    { "id": "strings", "edit": ["src/**/*.{ts,tsx}"], "text": "No hardcoded user-facing strings: add a key to `locales/en.json`." },
    { "id": "proof", "command": ["gh pr create"], "before": true, "text": "A change you can see needs a screenshot, attached with `--attach`." }
  ],
  "guards": [
    { "id": "live-config", "edit": ["config/live/**"], "allow": "owner", "reason": "these files are what production runs on", "instead": "change `config/staging/` and say what should go live" }
  ],
  "merge": "lead"
}
```

1. Add the entry. Write `text` as you would say it to the thread: what to do, in a sentence or two.
2. `grokbot-dispatcher harness check` finds mistakes in the file.
3. `grokbot-dispatcher harness try --command "gh pr create --fill"` (or `--edit <file>`, `--prompt <text>`, `--start`) shows what a thread would be told, and changes nothing.
4. Take the same sentence out of your briefs.

A longer example is [examples/harness-rules.json](examples/harness-rules.json).

### What makes an entry apply

One **trigger** is enough:

| Field | Applies when |
|-------|--------------|
| `start: true` | a session starts (rules only). It is in every thread, so keep these few |
| `prompt` | a prompt matches one of these regular expressions, in any case (rules only) |
| `command` | a command starts with these words: `"gh pr create"` also matches `cd web && gh -R a/b pr create --fill`, and `"npm test"` one behind `compute run --`. `*` stands for any run of characters in a word |
| `edit` | a file matching one of these globs is written, by an edit tool, a patch or a redirect. `*.png` matches in any folder |
| `commit` | a `git commit` would take a file matching one of these globs |

Every **condition** given must hold too:

| Field | Holds when |
|-------|------------|
| `args`, `argsNot` | a regular expression matches (or none does) the words after the matched `command` |
| `branch` | the checkout's branch matches: `["epic/*"]`, or `["!main"]` for any other |
| `repoHas` | the repository has one of these paths; `*/` in front looks in each top folder too |
| `platform` | the device is `windows`, `mac` or `linux` |

A rule has `text` and may have `before: true`. A `` `grokbot-dispatcher …` `` in it reaches the thread as the full command of this install, so it runs without being on `PATH`. A guard has `reason`, and may have `instead` and `allow`: `self` (the default: the thread may let it through with a reason) or `owner` (only when the user or the lead asked for exactly this).

`"merge": "lead"` says threads of this repository never merge a pull request; the lead does. Without it a thread may merge its own when that was meant, unless its own brief says otherwise.

An entry with a mistake is left out, the rest of the file still works, and the next session is told.

### Fleet rules on a device

What holds in every repository on one computer goes in `~/.grokbot-dispatcher/harness-rules.json`, in the same format: downloads go on the big drive, renders wait while the machine is busy. It can also switch a fleet guard or a shipped rule off on that device:

```json
{ "rules": [{ "id": "big-drive", "command": ["curl", "wget"], "text": "Downloads go in D:\\Downloads, never on C:." }], "off": ["shared-stash"] }
```

A repository's file can't switch the fleet's guards off. [`config/harness-rules.json`](../config/harness-rules.json) holds the generic rules that ship with the tool (Unity runs in the background and through the [compute queue](reference.md#the-compute-queue-compute), its churn is undone by path).

## The fleet's guards

They hold everywhere. `harness status` lists them with what they stopped last.

| Guard | Stops | Instead |
|-------|-------|---------|
| `discard-changes` | `git reset --hard`, `checkout .`, `restore .`, `clean -f`, `worktree remove --force`, while there is uncommitted work to lose; `clean -x` of a whole checkout always | putting back or deleting files by path |
| `shared-stash` | a plain `git stash`, `pop`, `clear` or `drop` in a repository with several worktrees, which share one stash | `git checkout -- <paths>`, or a WIP commit |
| `force-push` | `git push --force`, `+branch`, `--mirror` | `--force-with-lease` |
| `new-worktree` | `git worktree add` | `worktree --worker`, which reuses a free one |
| `worker-checkout` | a delegated task changing its parent's checkout | its own checkout |
| `lead-merges` | merging a pull request, only where the repository's rules or the thread's brief leave it to the lead | reporting it ready |
| `credential-print` | printing sign-in and key files, and an `.lfsconfig` whose URL has a login in it | listing its keys without the values |
| `kill-by-name` | killing `node`, `claude`, `codex` or T3 by name | stopping the one process by pid |
| `machine-power` | shutting down, restarting or sleeping the machine | asking the owner |
| `unity-focus` | starting Unity without `-batchmode` | adding it |

**When it is really meant,** the message gives the command: `harness allow <guard> --session <id> --reason "<who asked, or why>"`. That lets one call through within 10 minutes; `--minutes 30` lets every matching call through for that long. Each allowance is logged with its reason in `~/.grokbot-dispatcher/harness/events.log`, and each stop without the command's text.

A guard is there to catch mistakes, not to contain a thread that wants to get around it: it reads the command line, and a script can do anything. A command whose folder is only known when it runs (`cd "$DIR" && …`) is judged as if it ran in the session's own checkout.

## Workers' checkouts

A subagent or delegated task that needs a checkout of its own used to get a fresh worktree: cold, without dependencies or caches, and the size of the whole repository. These now come from the same pool of worktrees the dispatcher's launches use:

| How the worker is started | What happens |
|---------------------------|--------------|
| Claude Code subagent with `isolation: "worktree"`, `claude --worktree`, EnterWorktree | a hook gives Claude Code the checkout in place of a new one |
| T3 `delegate_task` with `isolation: "worktree"` | the task starts with the command that gets its checkout, and can't change its parent's. One for another account goes this way only if that account has these hooks; otherwise it keeps T3's own worktree, as nothing would keep it out of its parent's |
| T3 `t3_thread_launch` with a new worktree | the thread is started in a checkout from the pool |
| `git worktree add` in a shell (also Codex subagents) | stopped, with the command that reuses one |

All of them end in [`worktree --worker`](reference.md#worktree---worker---repo-path-path---branch-name---base-ref---skip-lfs---bot-id---ticket-id). It takes a clean checkout nobody is in, the warmest first (one that already has its Unity `Library`, `node_modules` and the like), and makes a new one only when none is free. It never reverts or cleans anything, never deletes a branch, and leaves T3's own worktree folder alone. A checkout is free again when the worker is done (a delegated task's turn ended with nothing left running, a subagent stopped, Claude Code removed its worktree); its branch stays untouched in the repository. A name used again (`claude --worktree feature-x`) opens the worktree it had. Worktrees Claude Code made itself in `.claude/worktrees/` are still removed when it is done with them, but only without uncommitted changes.

A worker never gets the checkout its parent is in. A launch to another machine, or for another project, is left as it is. So is one whose checkout can't be prepared: it goes ahead the way T3 or Claude Code does it.

As a worker ends, its work is checked against what has landed on its parent's branch. If it conflicts, the `Stop` or `SubagentStop` hook has it go on once to resolve that, before its checkout is free ([the landing check](reference.md#landing-check)).

## What it saves

Measured with `node scripts/harness-compare.mjs --time`, which replays the calls of typical threads through the real hook, with [the example rules](examples/harness-rules.json) (12 of them) and the fleet's guards. Before is the same list pasted into the brief; after is everything the hooks told the thread.

| Thread | Before | After | |
|--------|-------:|------:|--:|
| A review that changes nothing | 3,071 characters | 113 | 96% less |
| A web change: edit, test, commit, pull request | 3,071 | 816 | 73% less |
| The same, compacted once | 3,071 | 1,077 | 65% less |
| A scene change with a Unity test run | 3,071 | 1,672 | 46% less |

A subagent's brief carries the list again, so each one saves as much once more. Run it on your own file with `--rules <file>`.

**Time.** A hook is one short Node process. On an M-series Mac it took 46 to 49 ms for a command or an edit, of which 35 ms is Node starting; 54 ms when a guard asks git whether there is work to lose, and 76 ms for a commit. Reads, searches and every other tool start none.

## When something is wrong

The hooks let work go on whenever they can't do theirs: a broken install, a rules file with mistakes, a git that hangs, a full disk. Errors go to `~/.grokbot-dispatcher/harness/events.log`, and `harness status` shows the last ones. To take the hooks out, run `harness uninstall`; to stop them for one Claude Code session, start it with `--settings '{"disableAllHooks":true}'`.

Tried live on macOS with Claude Code 2.1.358 and Codex 0.180. The Windows paths, quoting and PowerShell reading are covered by tests, but no live run on Windows has been done yet: run `harness status` there after installing, then start a thread and have it run `git stash` in a repository with a worktree to see it stopped.
