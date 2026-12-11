---
description: Running quint-mbt-kit in CI with a fixed seed for pull requests and new seeds for exploration, and replaying batches from another generator with --itf. Use when writing CI jobs, exploring new seeds, or replaying traces quint-mbt-kit did not generate.
---

# CI and random exploration

Two jobs, as property-based testing tools do it:

```yaml
# every pull request: the fixed seed plus regressions, so the same code gives the same result
- run: npx quint-mbt-kit run auth-browser -- flutter test --dart-define=TRACES={dir} test/auth_browser_mbt_test.dart
# weekly: a new seed each time; failures found here become regressions the pull-request job replays
- run: npx quint-mbt-kit run auth-browser --seed 0x$(openssl rand -hex 8) --report report.json -- flutter test --dart-define=TRACES={dir} test/auth_browser_mbt_test.dart
```

On CI, upload the regressions directory and the report when the job fails so the saved traces can be committed. A job meant to explore can check that `source.fixedSeed` in the report is `false`.

quint-mbt-kit does not pick random seeds; the caller passes a new one. Letting quint-mbt-kit generate keeps everything: observation counts, the pinned Quint version, and a seed that regenerates the same traces. A different seed only draws other traces from the same distribution; how diverse they are depends on the model, `--max-steps` and `--max-samples`, which coverage and observations measure.

## Traces from another generator

When another generator, such as a quint-connect runner, has to produce the traces, hand its batch over with `--itf`:

```sh
npx quint-mbt-kit run auth-browser --itf out --seed <its seed> [--observations out/quint.log] -- <test command>
```

quint-mbt-kit then knows only what the generator tells it: give the seed it used with `--seed`, and its `quint run` output (Quint prints observation counts on stdout) with `--observations` if `requireObservations` is set; without it the run stops rather than count the supplied files. Use the same Quint version and arguments as the config, or the batch is not what this corpus describes: the same seed with another backend or other arguments gives other traces. To replay a retained batch later, run `--itf` on the same directory again; it is replayed as is.
