---
description: Install quint-mbt-kit and the toolchain it runs. Use when adding quint-mbt-kit to a project, or when Quint or npx cannot be found.
---

# Install

Use Node 22 or later and npm on macOS or Linux. Native Windows is not supported. quint-mbt-kit runs Quint as `npx --yes @informalsystems/quint@<version>`, with the exact version from the config, so Quint needs no separate install: npm fetches that version once (network access needed the first time) and caches it.

```sh
npm install --save-dev quint-mbt-kit   # then run npx quint-mbt-kit
```

Run Quint's own commands (`typecheck`, `test`, `verify`) the same way, with the same version, so every tool sees the same language.

Next: write `quint-mbt-kit.json` (`quint-mbt-kit docs show configure`) and make the replay test follow the contract (`quint-mbt-kit docs show replay-test`).
