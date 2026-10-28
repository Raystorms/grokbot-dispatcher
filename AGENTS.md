# AGENTS.md

Conventions for this repo that aren't obvious from the code. The repo is public, so nothing personal goes in it: no real names, emails, home paths, machine or bot names, or real thread/project ids, in code, tests, docs or commit messages. The full set of rules, with the reasons and the known exceptions, is in [docs/standards.md](docs/standards.md); the module map is in [docs/reference.md](docs/reference.md#source-layout).

- **Example names.** The user is `Alex`. Bots are `…Bot` names already in use (`CoreBot`, `GuideBot`, `ScribeBot`, `KitBot`, `TestBot`). Home paths are `C:\Users\me` and `/Users/me`; emails use `@example.com`.
- **Ids in tests.** UUIDs and `thread:project:<uuid>:<uuid>` ids come from `test/fixtures.js` (add new ones there; it is the only file the public check lets hold UUIDs). Short placeholders like `th_1` or `proj_1` are fine inline.
- **Hooks.** Run `npm run setup-hooks` once per clone. The hooks read a private denylist outside the repo (see the README's Contributing section); `npm run privacy-scan` runs the public check on the whole checkout.
- **State files.** Read JSON state with `readJsonSafe`, write it with `updateJsonFile` or `writeJsonAtomic` (`lib/json-store.js`); no raw `readFileSync` + `JSON.parse` on a state file. Paths come from `lib/paths.js`. Watcher hot-path writes go through `schedulePersist`.
- **Secrets.** Text that goes into a wake passes through `redactStrict`; text that goes to `watch.log`, stdout errors or stderr passes through `redactSecrets` (`lib/redact.js`), titles excepted: a thread's title is only clipped in a wake and is logged as it is by a dry run's `notify-dry-run`.
- **CLI output.** One JSON object on stdout with `ok`; human text on stderr; no `console.log` in `lib/`. New error codes go in `KNOWN_ERROR_CODES`.
- **Wake kinds.** A new status says in its JSDoc (`lib/wake/statuses.js`) whether it supersedes `completed`, whether a later `completed` still goes out, and how it re-sends; it gets a row in the wake table in `docs/reference.md`.
- **Moving modules.** No shims, aliases or re-exports at an old path: change the importers and add the old path to `OLD_PATHS` in `test/backends.test.js`, which fails if anything is still there.
- **Tests.** Assert on exported APIs and observable behaviour, not state-file layout. Read stored data back through the module's reader; a direct state read needs a comment saying why.
- **Docs.** `README.md`, `BOT_SETUP.md` and `docs/reference.md` are the canonical docs. Change `docs/reference.md` first, then whichever of the others mentions the feature, and update its module map when modules move.
