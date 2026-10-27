# AGENTS.md

Conventions for this repo that aren't obvious from the code. The repo is public, so nothing personal goes in it: no real names, emails, home paths, machine or bot names, or real thread/project ids, in code, tests, docs or commit messages.

- **Example names.** The user is `Alex`. Bots are `…Bot` names already in use (`CoreBot`, `GuideBot`, `ScribeBot`, `KitBot`, `TestBot`). Home paths are `C:\Users\me` and `/Users/me`; emails use `@example.com`.
- **Ids in tests.** UUIDs and `thread:project:<uuid>:<uuid>` ids come from `test/fixtures.js` (add new ones there; it is the only file the public check lets hold UUIDs). Short placeholders like `th_1` or `proj_1` are fine inline.
- **Hooks.** Run `npm run setup-hooks` once per clone. The hooks read a private denylist outside the repo (see the README's Contributing section); `npm run privacy-scan` runs the public check on the whole checkout.
