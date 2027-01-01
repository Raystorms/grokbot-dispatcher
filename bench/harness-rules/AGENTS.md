# AGENTS.md

Conventions for this repo that aren't obvious from the code. Nothing personal goes in it: no real names, emails, home paths or machine names, in code, tests or docs.

- **Example names.** The user is `Alex`; other customers are names already in use. Emails use `@example.com`.
- **Money.** Amounts are whole cents until they are shown; only `src/money.js` turns them into text.
- **Dates.** ISO strings in UTC. Never the machine's own time zone.
- **CLI output.** Results on stdout, errors on stderr with a non-zero exit code. No `console.log` outside `src/cli.js`.
- **Tests.** Assert on exported APIs and observable behaviour, not on internals. Add tests that check real behaviour for every change.
- **Docs.** `README.md` has one row per module; update it when a module is added, moved or removed.

## Structure

- **One copy.** Before writing a helper, look for one in `src/`; shared code goes in the lower module, never in two places.
- **No import cycles.** `money`, `csv`, `discounts` and `inventory` import nothing; `orders` and `report` build on them; `cli` sits on top.
- **Decide, then act.** Keep decisions in pure functions that return a result; the caller prints, writes or changes state.
- **Size.** A file stays under 400 lines and a function under about 80.
- **Dependencies.** None. Use what Node has.

## Working on a change (coding agents)

- **Scope.** Change what the task asks for and what it needs, nothing else.
- **Testing.** Run `npm test` yourself before you say a change is done.
- **Commits.** No AI attribution in code or text. Never change the git identity the checkout has.
- **Safety.** Never print secrets or tokens. Stop a Node process by its pid, never by image name.
- **Long jobs.** If you start a background job, stay in your turn until it finishes, and stop any server you started.
- **Stopping point.** Stop when the change is done and the tests pass.
