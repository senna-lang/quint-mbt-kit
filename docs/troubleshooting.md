---
description: Causes and fixes for quint-mbt-kit errors and surprising results. Use when a run exits with 1 or 2, saves nothing, or reports a flaky, unconfirmed or unresolved failure.
---

# Troubleshooting

| message | cause | fix |
| --- | --- | --- |
| `X is set by quint-mbt-kit` | `args` sets `--seed`, `--n-traces`, `--out-itf` or `--mbt` | use the corpus fields (`seed`, `traces`) or `run --seed` |
| `pool is not supported` | an old config | remove `pool`; set `traces` |
| `unexpected option --new-seed` | `--new-seed` was removed | pass a new seed: `--seed 0x$(openssl rand -hex 8)` (`quint-mbt-kit docs show ci`) |
| `Quint reported no observations` | `requireObservations` is set but the spec has no `observation`, or `--verbosity` is below 2 | add observations, or drop `requireObservations` |
| `Quint observed X in N of M traces, below the required P%` | the scenario became rare or unreachable | see `quint-mbt-kit docs show observations`; report to the user rather than lowering the share |
| `requireObservations names X, which Quint did not report` | a name in the config matches no observation | fix the name |
| `regression traces that no longer fit the model` | the model changed since the trace was saved | ask the user: reproduce the scenario and save that, or delete the trace (`quint-mbt-kit docs show regressions`) |
| `the test listed no failed traces from the batch ...; trying fallback isolation` | the test named no failed trace | name failed traces (`quint-mbt-kit docs show replay-test`); the fallback probes at most 10 traces |
| `fallback unresolved: ... no isolated trace passed ... as a control` | every probed trace failed alone: a startup, build or setup failure rather than a trace | read the test's output and fix the setup |
| `fallback: ... all examined traces passed, so the failure may require multiple traces` | the batch fails only with several traces together | create a fresh driver per trace |
| `malformed $QUINT_MBT_KIT_FAILURES` | a line in the comparison report is not a valid record | write one JSON object per line with `trace` (the supplied basename), `check` and optional `step` |
| `passed all N replays on its own` | the trace fails only with others: the driver keeps state between traces | create a fresh driver per trace |
| `is flaky` | the trace fails only sometimes: time, threads, randomness or I/O in the driver or the code | make the driver and the code deterministic under test |
| `did not reproduce check X` | replayed alone, the trace failed on another comparison, or wrote no record | report the same stable check ID for the same failure |
| `ignored unknown trace in $QUINT_MBT_KIT_FAILED` | the test named a file not in the batch | append the file's base name, as found in the directory |
| `incomplete completion receipt` | with `--require-completion`, the test exited 0 without listing every supplied trace once | append each basename after its comparisons; propagate failures |
| `states lack mbt::actionTaken` | `--itf` got traces from `quint test` | generate with `quint run --mbt`, or let quint-mbt-kit generate |
| `is the corpus's regressions directory` | `--itf` points at the directory saved failures go to | pass the batch directory; regressions are added to every run anyway |
| `requireObservations needs Quint's counts` | `--itf` without `--observations` | pass the generator's `quint run` output, or generate with quint-mbt-kit |
| `quint run failed ... (exit 1)` with an npm error | npx could not fetch Quint | check network access, and that the `quint` version exists |
