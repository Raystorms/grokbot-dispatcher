# Contributing

## Setup

Run `npm run setup-hooks` once after cloning. It points git at the hooks in `.githooks/`, which block a commit whose staged changes or message contain a string from your private denylist: one literal per line, case-insensitive, in `~/.config/grokbot-dispatcher/denylist.txt` (or the file named by `GROKBOT_DISPATCHER_DENYLIST`). Put your real name, emails, user and machine names there; the list never goes in the repo, and without one the hooks do nothing.

## Public check

Pull requests and pushes to `main` also run a public check (`scripts/privacy-scan.mjs`, rules in `scripts/privacy-rules.mjs`) on added lines and commit messages: home paths with a real user name, real email addresses, token-shaped strings, and UUIDs outside `test/fixtures.js`. `npm run privacy-scan` runs it on the whole checkout; `node scripts/privacy-scan.mjs --base origin/main --head HEAD` runs it on your branch.

## Tests

`npm test` runs the whole suite. What the tests cover and how is in [Tests](reference.md#tests) in the reference.

## Benchmark

`npm run bench -- --label <name>` measures the harness against the plain Claude Code and Codex CLIs on a few small tasks. It spends real usage. See [the benchmark's README](../bench/README.md).

## Conventions

- Coding agents working on the repo should read [AGENTS.md](../AGENTS.md).
- The rules code is reviewed against are in [standards.md](standards.md).
- The module map is in [Source layout](reference.md#source-layout); where each kind of addition (a command, a wake kind, a usage provider, a delivery gate, a launch stage) goes is in [EXTENDING.md](EXTENDING.md).
- Docs: change [the reference](reference.md) first, then whichever of the other docs mentions the feature. See [Docs](standards.md#docs).

## License

Apache License 2.0, see [LICENSE](../LICENSE) and [NOTICE](../NOTICE). grokbot-dispatcher is a community project, not affiliated with xAI or T3.
