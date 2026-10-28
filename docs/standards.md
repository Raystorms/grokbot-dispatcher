# Standards

The rules this codebase is held to, so a change can be reviewed against them. They describe the code as it is: where a rule has a known exception, it is named. [AGENTS.md](../AGENTS.md) carries the short form of the ones that matter most; [reference.md](reference.md) has the module map (see [Source layout](reference.md#source-layout)).

## State and IO

- **JSON state files in the data folder (`~/.grokbot-dispatcher/`) are read with `readJsonSafe(file, empty)` and written with `updateJsonFile(file, fn)` (read-modify-write under the file lock) or `writeJsonAtomic(file, data, { pretty })`, all from `lib/json-store.js`.** A missing or damaged file reads as its empty value. `updateJsonFile` refuses to replace a file it cannot parse; `writeJsonAtomic` never reads the old file, so use it only where one owner rewrites the whole file (as `writeNotifyState` does). Raw `readFileSync` + `JSON.parse` on a state file is a review stop. A few older readers still parse by hand (`lib/settings.js`, `readReadState` in `lib/backend/t3/thread-read.js`, the pid and last-watcher records in `lib/watcher/supervisor.js`, the setup-page record in `lib/setup-ui/launch.js`, `lib/notify-config.js`); move one onto `readJsonSafe` when you touch it.
- **State writes on the watcher's hot path are coalesced.** The watcher core calls `schedulePersist()` (one write per burst, `PERSIST_COALESCE_MS` in `lib/watcher/core/constants.js`); `persistNow()` is for the places where the file must not lag what went out (a recorded wake), and `flushPersist()` runs on exit. Calling `writeNotifyState` (`lib/state/notify-state-store.js`) from anywhere else on the hot path is a review stop.
- **A file the watcher rewrites on every tick is dirty-checked.** Writing an unchanged payload is a bug: the pid record goes through `makeStatusWriter` (`lib/watcher/supervisor.js`), which skips a write when nothing but the heartbeat times changed.
- **No per-thread `Set` or `Map` grows without bound.** Each part of the watcher core owns its collections and exposes a `prune` that `pruneThreadCaches` (`lib/watcher/core/index.js`) calls for threads that are gone (settled, archived, deleted); a collection that is not keyed by thread is bounded by a time check inside the evaluate pass.
- **Data-folder filenames are defined in `lib/paths.js`.** A new state file gets a path function there, and no other module spells its name. Known exceptions: `lib/sent-log.js` lists `*.sent.json` and `readTrackedThreads` (`lib/state/notify-state-store.js`) lists `*.threads.json` to find every bot's files, `lib/watcher/runtime.js` joins `watch.pid.json` for the dry-run folder, and the tray helper (`lib/tray/tray-mac.jxa`) is a separate runtime.
- **`lib/state/` holds the store modules that have been moved there.** Today that is `notify-state-store.js` (read and write of `notify-state.json`, nothing else). The other stores (`lib/sent-log.js`, `lib/thread-log.js`, `lib/limit-resume.js`, `lib/takeover.js`, `lib/worktree-claims.js`, `lib/worktree-options.js`, `lib/settings.js`, `lib/token-file.js`) and the helpers they share (`lib/json-store.js`, `lib/paths.js`, `lib/process-util.js`) stay at the top of `lib/`. A new store goes in `lib/state/`; moving the older ones is a separate change.

## Privacy and secrets

- **Secrets never cross a boundary in cleartext.** Text taken from a thread's turns or a process and put into a wake (result text, task descriptions, job command lines) passes through `redactStrict`; a thread's title is only clipped (`buildNotifyPayload`) or copied (the `user-stepped-in` wake), so it is not covered, and a new field that carries free text gets `redactStrict`. Anything written to `watch.log`, a stdout error or stderr passes through `redactSecrets` (`fail()` does this for CLI errors). Both are in `lib/cli/output.js`, and the choice is explicit at the call site.
- **No real names, emails, home paths, machine or bot names, or thread/project ids in code, tests, docs or commit messages.** Examples use `Alex`, the `…Bot` names already in use, `C:\Users\me` / `/Users/me` and `@example.com`. UUIDs and `thread:project:…` ids live only in `test/fixtures.js`. The hooks and `npm run privacy-scan` enforce it.
- **Our environment variables go through `lib/cli/env.js`.** Every one carries the `GROKBOT_DISPATCHER_` prefix via `envName()` / `envValue()`, and each is named in `docs/reference.md` (`test/docs.test.js` checks it). Unprefixed reads are only for the platform: `USERNAME` (the Windows ACL on the key file, `lib/backend/t3/auth.js`), `SystemRoot`, `windir` and `PROCESSOR_ARCHITEW6432` (finding PowerShell, `lib/worktree/jobs/powershell-win.js`) and `SSH_CONNECTION`, `DISPLAY` and `WAYLAND_DISPLAY` (whether `setup ui --open` can open a browser, `lib/setup-ui/launch.js`).

## CLI output

- **Every command prints exactly one JSON object on stdout**, with `ok: true` on success and `ok: false` plus `error` on failure. Human-readable text goes to stderr. No `console.log` in `lib/`; stdout is written by `printJson` and `fail` in `lib/cli/output.js`. The internal child modes are not commands and are exempt: `watch --run` prints nothing, and `setup ui --run` writes its one handshake line (`lib/setup-ui/launch.js`) for the launcher to read.
- **Top-level fields are `ok`, `error?`, `code?`, `warnings?`, `help?` plus the per-command fields documented in `docs/reference.md`.** A machine-readable error `code` is registered in `KNOWN_ERROR_CODES` in `lib/cli/output.js` (the dispatcher in `bin/` only passes registered codes through), and `test/cli-output.test.js` lists them.
- **An event that would fire on every poll of every thread is logged once until something changes.** The watcher core logs `skip-no-config` once per bot per session and `skip-settled` and its kin once per thread until that thread's wake changes (`logSkip` in `lib/watcher/core/delivery.js`).

## Wake contract

- **A new wake kind is a status constant in `lib/wake/statuses.js`, with `wakeReason` and a row in the wake table in `docs/reference.md`.** Its JSDoc says (a) whether it supersedes an earlier `completed` for the same `(threadId, runId)`, (b) whether a later `completed` is still sent after it and (c) its re-send policy. The existing constants carry a one-line summary of the same; give a new one the full three.
- **One wake per `(threadId, runId, status)` per watcher run, unless it is a re-send or a `final` wake.** `deliver` in `lib/watcher/core/delivery.js` refuses a second one and logs `duplicate-wake-blocked`. A new wake kind keeps its key unique per run, or says in its JSDoc why it re-sends.
- **A call to an external service on the watcher's path is cached, with the TTL a named constant.** The result projection (`RESULT_PROJECTION_TTL_MS`) and the job scan (`JOB_SCAN_TTL_MS`) are in `lib/watcher/core/constants.js`; the usage read keeps its own 30 s cache in `lib/wake/usage.js`. Fetching the same resource again for each wake of a burst is a bug.
- **The wake format version in `lib/wake/format.js` is additive.** Renaming or removing a field is a new version, and each notifier declares the versions it reads (`wakeVersions`).

## Code and modules

- **A file stays under about 400 lines, or says why in a comment at its top.** Past that it usually holds more than one responsibility.
- **Each module owns one responsibility.** The watcher splits planning (`lib/watcher/core/planning.js`), delivery (`delivery.js`), snapshot reconciliation (`snapshot.js`), the holds (`holds-tasks.js`, `holds-jobs.js`), final wakes (`finals.js`), step-in (`step-in.js`), limit arming (`limit-arms.js`) and state read/write (`lib/state/notify-state-store.js`) into separate modules; `lib/watcher/core/index.js` only composes them.
- **The CLI and the watcher reach T3 only through the backend contract in `lib/backend/index.js` (`openWorker`).** `test/backends.test.js` bans their imports of T3 modules and T3 functions, and allows two helpers from `lib/backend/t3/` (`thread-id.js`: `findShellThread`, `resolveThreadId`; `thread-read.js`: `parseLast`, `readReadState`, `saveReadCursor`, `lastReadAt`). T3 code also lives outside `lib/backend/t3/`: `lib/usage/`, `lib/worktree/busy.js` and `lib/worktree/local-branch.js` are on that test's `T3_MODULES` list (a new one is added there), and `lib/watch-stream.js` implements T3's subscription framing for the watcher, so a second backend has to look there too.
- **No shims, aliases or re-exports at an old path.** When a module moves, every importer changes and the old path is added to `OLD_PATHS` in `test/backends.test.js`, which fails if anything exists there. The wake statuses are exported from `lib/wake/statuses.js` only (the same file checks that nothing re-exports them).
- **A timeout that rejects uses `withTimeout` from `lib/timeouts.js` (the setup page's `readHandshake` in `lib/setup-ui/launch.js` keeps its own timer, because it also owns the child's lifecycle).** A timeout that resolves to a fallback value instead (`lib/backend/t3/send-landing.js`, `lib/wake/usage.js`) races locally with the timer cleared in `finally` and a comment saying why. Any other local `Promise.race` with `setTimeout` is a review stop.
- **One pid-liveness helper: `isPidAlive` in `lib/process-util.js`.**
- **Time a test must control comes in as `deps.now` (and `isoNow` inside the watcher core).** Don't call `Date.now()` in logic that already has an injected clock. There is no shared clock module.

## Docs

- **Three docs are canonical: `README.md` (users), `BOT_SETUP.md` (the bot installing it) and `docs/reference.md` (the runtime bot, the CLI reference and the module map).** `docs/standards.md` is this file. When a feature changes, update `docs/reference.md` first and then whichever of README and BOT_SETUP mentions it; `skills/grokbot-dispatcher/SKILL.md` gets a line only if runtime behaviour changes. Moving or renaming a module updates the module map in `docs/reference.md` in the same change.
- **Code comments do not point at `docs/reference.md` by heading name.** Link by module path (see `lib/wake/format.js`) or repeat the one sentence. `test/docs.test.js` checks it.
- **Help text matches the commands.** `test/cli-dispatch.test.js` checks that every command `commandHelp()` lists is one the CLI runs.

## Tests

- **Tests assert on exported APIs and observable behaviour (CLI output, what was sent, what a reader returns), not on state-file layout.** To check what was stored, read it back through the module's reader (`readNotifyState`, `readAutoResumeOptOuts`, …). A test that opens a state file directly says why in a comment (for example, the reader fills a default that only the file shows), and that is the exception.
- **No real-time sleeps over 500 ms on the test side.** Long waits are an injected clock or a child process that holds (`test/rename.test.js`, `test/worktree-jobs.test.js`).
- **No test touches the real `~/.grokbot-dispatcher`.** Each runs under a temp folder, through `cliEnv` / `withHome` in `test/cli-env.js` or injected paths.

## Hygiene

- **No `console.log`, `TODO`, `FIXME`, `XXX`, `HACK` or commented-out code in `lib/`.** The repo is public.
