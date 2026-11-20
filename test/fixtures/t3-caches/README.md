# T3 provider caches

Provider cache entries shaped like the files T3 Code keeps in `~/.t3/caches/<instance>.json`, trimmed to the fields grokbot-dispatcher reads (`instanceId`, `driver`, `supportedRuntimeModes` and each model's `capabilities.optionDescriptors`).

- `antigravity.json`: an Antigravity instance. Its models' reasoning option is `thought_level` (`role: "reasoning"`), not `effort`, and it offers no `auto` runtime mode.
