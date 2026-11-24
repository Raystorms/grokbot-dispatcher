# AGENTS.md

Conventions for this repo that aren't obvious from the code. The repo is public, so nothing personal goes in it: no real names, emails, home paths, machine or bot names, or real thread/project ids, in code, tests, docs or commit messages. The full set of rules, with the reasons and the known exceptions, is in [docs/standards.md](docs/standards.md); the module map is in [docs/reference.md](docs/reference.md#source-layout).

- **Example names.** The user is `Alex`. Bots are `…Bot` names already in use (`CoreBot`, `GuideBot`, `ScribeBot`, `KitBot`, `TestBot`). Home paths are `C:\Users\me` and `/Users/me`; emails use `@example.com`.
- **Ids in tests.** UUIDs and `thread:project:<uuid>:<uuid>` ids come from `test/fixtures.js` (add new ones there; it is the only file the public check lets hold UUIDs). Short placeholders like `th_1` or `proj_1` are fine inline.
- **Hooks.** Run `npm run setup-hooks` once per clone. The hooks read a private denylist outside the repo (see [docs/contributing.md](docs/contributing.md)); `npm run privacy-scan` runs the public check on the whole checkout.
- **State files.** Read JSON state with `readJsonSafe`, write it with `updateJsonFile` or `writeJsonAtomic` (`lib/json-store.js`); no raw `readFileSync` + `JSON.parse` on a state file. Paths come from `lib/paths.js`. Watcher hot-path writes go through `schedulePersist`.
- **Secrets.** Text that goes into a wake passes through `redactStrict`; text that goes to `watch.log`, stdout errors or stderr passes through `redactSecrets` (`lib/redact.js`), titles excepted: a thread's title is only clipped in a wake and is logged as it is by a dry run's `notify-dry-run`.
- **Connectors.** A wake reaches a bot through a connector in `lib/notifiers/` (`grokbot`, the default, and `openbot`), registered in `lib/notifiers/index.js`, with what they share in `lib/notifiers/http.js` and what they take declared on the connector (`setup.header` for a `--header`), not special-cased by name. A `grokbot` entry (no `type`) and its requests stay exactly as they are; a new connector gets its own `type`, keeps its secret out of `describe()` and every message, adds its secret's shape to `lib/redact.js`, and gets a section under Notifier connectors in `docs/reference.md`. Test secrets and URLs come from `test/fixtures.js`.
- **CLI output.** One JSON object on stdout with `ok`; human text on stderr; no `console.log` in `lib/`. New error codes go in `KNOWN_ERROR_CODES`.
- **Wake kinds.** A new status says in its JSDoc (`lib/wake/statuses.js`) whether it supersedes `completed`, whether a later `completed` still goes out, and how it re-sends; it gets a row in the wake table in `docs/reference.md`.
- **Moving modules.** No shims, aliases or re-exports at an old path: change the importers and add the old path to `OLD_PATHS` in `test/backends.test.js`, which fails if anything is still there.
- **Tests.** Assert on exported APIs and observable behaviour, not state-file layout. Read stored data back through the module's reader; a direct state read needs a comment saying why.
- **Docs.** `docs/reference.md` is the canonical detail. `README.md` is a short, non-technical landing page; the rest of the user docs are `docs/install.md`, `docs/features.md`, `docs/backends.md` and `docs/bot-setup.md` (what the bot installing it follows), with `docs/contributing.md` for contributors and `skills/grokbot-dispatcher/SKILL.md` (the main bot skill) and `skills/grokbot-dispatcher-wake/SKILL.md` (the small one a bot loads on a watcher wake) as the generic bot skills. Change `docs/reference.md` first, then whichever of the others mentions the feature, and update its module map when modules move. Keep both skills generic: no personal preferences, names, machines or paths. The wake skill stays small (`test/docs-links.test.js` caps it); a new wake status goes there, a new command in the main skill. Every relative link and anchor must resolve (`test/docs-links.test.js`).

## Structure

- **Layers.** Leaves (`lib/*.js`, `backend/default.js`, `backend/errors.js`) → `wake`, `usage` → `state` → `worktree`, `repo`, `sessions`, `notifiers`, `tray` → `backend/<name>` → the backend contract (`backend/index.js`, `backend/status.js`) → `watcher/core` → `watcher` → `cli`, `setup-ui`. Import only downward; the services and everything outside `lib/backend/` reach a backend only through the contract and its leaves, and a backend never loads another's folder; nothing outside `lib/watcher/` loads `lib/watcher/core/`; `test/structure.test.js` holds the table and its few exceptions, each with a reason.
- **No import cycles**, static or dynamic. Shared code goes down a layer, not sideways.
- **`lib/watcher/core/` is pure**: no `node:` imports, all I/O through `deps`. A new `ctx.<part>` edge is added to the test's map on purpose.
- **Decide, then act.** Keep decisions (gates, phase changes, holds) in pure functions that return a result; the caller logs, records and sends.
- **One copy.** Before writing a helper, look in `lib/text.js`, `lib/process-util.js`, `lib/json-store.js`, `lib/usage/numbers.js` and `lib/backend/errors.js` (the backend errors). Logic shared by launch, next and held launches goes in `lib/usage/launch-gate.js` (planned).
- **Size.** A file stays under 400 lines; only the files already over it (the test's baseline) may be, and each says why in an `Over 400 lines: …` note at its top. A function stays under about 80 lines. The size baseline only goes down.
- **Stores** live in `lib/state/`, one file each.
- **Extending.** A new command, wake kind, usage provider, delivery gate or launch stage is a file plus a row in its registry (`COMMAND_MODULES` and `lib/usage/providers.js` today; `lib/wake/kinds/`, `GATES` and `STAGES` as they land), never a new branch inside an existing function. [docs/EXTENDING.md](docs/EXTENDING.md) says where each goes, with the layer table and what the structure test checks; a registry that is not in the tree yet is marked planned there, and its PR takes the mark off.

## Working on a change (coding agents)

- **Branches.** Branch from `origin/main` and merge the latest `origin/main` into your branch before opening the PR, and again if main moves before you finish. Never force-push or rewrite history.
- **Testing.** CI is off for this repo, so run `npm test` and `node scripts/privacy-scan.mjs --base origin/main --head HEAD` yourself before calling a PR ready, and add tests that check real behaviour.
- **Reviews.** Run `grokbot-dispatcher pick --role review` (no `--bot` needed) to choose which provider, model, effort and review method to use from current usage pacing.
- **Commits.** No AI attribution in commits, PR text or code. Commit with the git identity the checkout already has and never change it.
- **Safety.** Never print secrets or tokens. Stop a Node process by its pid, never by image name. Don't run Claude Remote Control tests that register real sessions.
- **Long jobs.** If you start a long background job, stay in your turn and check on it until it finishes.
- **Stopping point.** Stop when the PR is ready. Don't merge it yourself; a maintainer does that.
