# Extending the dispatcher

Where each kind of addition goes. The rule is the same for all of them: **a new command, wake kind, usage provider, delivery gate or launch stage is its own file plus a row in its registry**, never a new branch inside an existing function ([standards.md](standards.md#code-and-modules)). The module map is [Source layout](reference.md#source-layout); the rules code is reviewed against are in [standards.md](standards.md); coding agents also read [AGENTS.md](../AGENTS.md).

Not every registry is in the tree yet. A path or registry marked **(planned)** is not there today: its plan PR adds it, takes the mark off and fills in the row. Until then, put the code where the row's "today" column says. `test/structure.test.js` checks this page against the tree ([What the structure test checks](#what-the-structure-test-checks)), so a path named here without the mark has to exist, and a mark on something that now exists fails until it comes off.

## Where each addition goes

| Addition | Registry | Today | Also |
|----------|----------|-------|------|
| A command | `lib/cli/commands/index.js#COMMAND_MODULES` | One module `lib/cli/commands/<name>.js` exporting `run(parsed, cmd, deps)` and `help` (its entry in `--help`, without the two-space indent), and one row: the command's name and a loader for it. Several names may share a module; its `help` then holds every entry of those commands, and `help <name>` prints only the entries that name heads. `lib/cli/help.js` only puts the entries together, in the order of each module's first row, so the row's place is the command's place in `--help`. Any new error code goes in `lib/cli/output.js#KNOWN_ERROR_CODES`. | `lib/cli/commands/index.js#WATCHER_COMMANDS` if it should start the watcher; the command in a heading of `docs/reference.md` (the structure test checks it) and in `skills/grokbot-dispatcher/SKILL.md`. |
| A wake kind | `lib/wake/kinds/index.js#KINDS` | One file `lib/wake/kinds/<status>.js` exporting its descriptor as `kind`, `{ status, reason, hint(payload), supersedesCompleted, completedStillSent, resend, capExempt }` (each field is described in `lib/wake/kinds/index.js`), with a JSDoc that says what it is about, and one row. The routing reason (`wakeReason`), the `next` hint, the wake cap's exemptions and the `input-only` re-send read it from there. Its emitter, where its payload is built and sent (`lib/watcher/` for a status of its own, `lib/wake/payload.js` for a thread's); for a state of a thread's run, a detect step in `lib/wake/derive.js`; its read rule in `lib/wake/hints.js#readReason` when a wake of it needs no `read` without a whole result block (one about no thread); and, when it supersedes `completed`, its case in `lib/watcher/core/planning.js` (the descriptor's `supersedesCompleted` and `completedStillSent` are its contract with the planner, not switches it reads). | A row in the wake table in `docs/reference.md` with its `reason` and re-send (the structure test checks both); a line in `skills/grokbot-dispatcher-wake/SKILL.md`. Keep the wake key unique per run, or say in the descriptor's JSDoc why it re-sends. |
| A usage provider | `lib/usage/providers.js#PROVIDERS` | One row `{ id, aliases, windowsFor(model), prefixedWindowIds }`: the driver id, its other names (compared as the id), the session and weekly window ids a model uses there (null when its family can't be told), and whether its windows also come as `<limit>:<id>`. No string or template literal elsewhere in `lib/usage/` is a provider's name (the structure test holds it). A backend's usage account is read through the contract's `usage` capability (`lib/backend/index.js`) and mapped to windows by `lib/usage/windows.js` from that row; the pick in `lib/usage/pick.js` covers every account of a provider by its driver (`lib/usage/pick-accounts.js`), so a new provider needs no pick code; the pick settings are in `lib/usage/pick-config.js`. | The provider's windows in `config/pick.json`. |
| A delivery gate | `GATES` (planned) | A check in `deliver` in `lib/watcher/core/delivery.js` that logs a `skip-*` and drops or holds the wake. Write the decision as a pure function in its own module under `lib/watcher/core/` that returns its result; `deliver` logs, records and sends. | A test with a table of inputs. A new `ctx.<part>` edge goes in the map in `test/structure.test.js` on purpose. |
| A launch stage | `lib/cli/launch/stages/index.js#STAGES` | One file `lib/cli/launch/stages/<name>.js` exporting `stage`, `{ name, run(ctx), dryRun?(ctx) }`, and its row in `STAGES`, at its place in the order. `run` returns a patch (fields merged into the launch's context for the stages after it) or a problem from `lib/cli/launch/result.js` (`problem(error)` fails the launch, `finish(output)` ends it with that output, as a replay or a hold does), which stops the pipeline there; `lib/cli/launch/pipeline.js` runs them, and a dry run calls `dryRun` instead, skipping a stage without one. Logic launch, next and held launches share goes in `lib/usage/launch-gate.js`, not in three copies (the `usage-floor` stage wraps its gates' `{ ok }` or `{ hold }`). A held launch runs `launch` in a child process, so it runs the stages too. | The flag checks in `lib/cli/launch/check.js`. `next` (`lib/cli/commands/next.js`) and the dry run (`lib/cli/launch/dry-run.js`, from the `flags` stage's `dryRun`) still make their own copies of some checks until they move onto `STAGES`. The structure test pins the order of `STAGES` and that each stage is its own file. |
| A notifier connector | `lib/notifiers/index.js#registerNotifier` | A file in `lib/notifiers/` with the connector's `type`; what webhook connectors share is `lib/notifiers/http.js`; its secret's shape goes in `lib/redact.js`. | A section under [Notifier connectors](reference.md#notifier-connectors) in `docs/reference.md`. A `grokbot` entry and its requests stay exactly as they are. |
| A backend | `lib/backend/index.js#registerBackend` | A folder `lib/backend/<name>/` that implements the contract's capabilities and loads nothing from another backend's folder; its health read for `doctor` and setup goes through `lib/backend/status.js`. | [Worker backends](reference.md#worker-backends) and `docs/backends.md`. |

Moving a module leaves nothing behind: change every importer and add the old path to `OLD_PATHS` in `test/backends.test.js`, which fails while anything exists there.

## The layers

A file imports from its own layer or below. Lowest first:

| Layer | Folders |
|-------|---------|
| `leaf` | `lib/*.js`, `lib/backend/default.js`, `lib/backend/errors.js` |
| `wake` | `lib/wake/` |
| `usage` | `lib/usage/` |
| `state` | `lib/state/` |
| `worktree`, `repo`, `sessions`, `notifiers`, `tray` | `lib/worktree/`, `lib/repo/`, `lib/sessions/`, `lib/notifiers/`, `lib/tray/` (the services: they reach a backend only through its contract) |
| `backend` | `lib/backend/<name>/`, one folder per backend |
| `backend contract` | `lib/backend/index.js`, `lib/backend/status.js` |
| `watcher/core` | `lib/watcher/core/` |
| `watcher` | `lib/watcher/` |
| `cli`, `setup-ui` | `lib/cli/`, `lib/setup-ui/` |
| `bin` | `bin/`, `scripts/` |

Two things cross the table on purpose: a service reaches a backend only through the contract, and code outside `lib/backend/` loads nothing from it but the contract and its leaves. Nothing outside `lib/watcher/` loads `lib/watcher/core/`, not even the layers above it. A backend never loads another backend's folder. Shared code moves down a layer rather than being imported sideways or up. A new folder gets a row in the table in `test/structure.test.js` on purpose.

## What the structure test checks

`test/structure.test.js` runs these over the tree, with the checks themselves as pure functions in `test/structure-rules.js` (each fed an input built to break it in `test/structure-rules.test.js`). Every baseline in it is a ratchet: an entry that no longer applies fails until it is taken off, and a ceiling that went down fails until it comes down with it.

- **Layers.** Every file is in a layer; every static and dynamic import goes down the table above, and only `lib/watcher/` loads `lib/watcher/core/`, or the import is one of today's listed exceptions, each with its reason.
- **No import cycles**, static or dynamic, beyond the listed one.
- **Sizes.** A file stays under 400 lines and a named function under 150 (about 80 is the aim), except what is on the list at its current length; the list only shortens.
- **Launch stages.** `lib/cli/launch/stages/index.js#STAGES` runs in its pinned order; every stage has a `name` and a `run` (and a `dryRun` only as a function), no name twice, and each comes from its own file `lib/cli/launch/stages/<name>.js`, which exports it as `stage` (its rules are in `test/structure-rules-stages.js`).
- **Commands.** Every row of `lib/cli/commands/index.js#COMMAND_MODULES` loads, and its module has a `run` function and a non-empty `help` that is in `--help` exactly once; every command has a heading in `docs/reference.md` (a code span starting with its name); and every file in `lib/cli/commands/` is some row's module (its rules are in `test/structure-rules-commands.js`).
- **Wake kinds.** Every descriptor in `lib/wake/kinds/index.js#KINDS` has the contract's fields with their types and a `resend` the registry lists, comes from its own file in `lib/wake/kinds/`, and has a row in the wake table in `docs/reference.md` whose `reason` is its own and whose re-send column says `yes` exactly when it is re-sent under `input-only`; the table lists no status the registry lacks, nor one in two rows (its rules are in `test/structure-rules-wake.js`).
- **Provider names stay in the provider table.** No string or template literal in `lib/usage/` outside `lib/usage/providers.js` is the name of one of its providers (an id or an alias, in any case); comments, and prose that mentions one, may.
- **`lib/watcher/core/` is pure**: it loads no `node:` built-in, reaches its other parts through `ctx` only along the edges the test lists, and takes no part off `ctx` while the factories run.
- **This page.** Every repo path it names in backticks exists, unless it is marked **(planned)**; a `path#Name` names something that file exports; a planned path or registry is not in the tree yet; and the layer table above lists the test's layers in order. To name a path, write it in backticks. To name one that a later PR adds, put `(planned)` straight after its closing backtick, and the PR that adds it takes the mark off.

To add a check (a registry's rows, a pinned order, a banned literal), write it in `test/structure-rules.js` so it returns a list of problems, add its table to `test/structure.test.js` with one test on the real tree, and one in `test/structure-rules.test.js` on an input that breaks it.
