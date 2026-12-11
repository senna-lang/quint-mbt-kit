---
description: Who decides what - the user, Quint, the driver, quint-mbt-kit and a coding agent. Use before setting up quint-mbt-kit for someone, and whenever a step needs a judgement (thresholds, keeping or deleting a trace).
---

# Who decides what

quint-mbt-kit makes no judgements of its own: it applies the config and reports. The judgements stay with the user; a coding agent sets things up and proposes, and brings each judgement below to the user with what it measured.

| decided by the user | where |
| --- | --- |
| the model: states, actions, invariants | the `.qnt` specification |
| the scenarios worth reaching (`observation`s) | the specification |
| how actions map to the code and which state is compared | the driver in the replay test |
| Quint version, `traces`, `--max-steps`, the fixed seed | `quint-mbt-kit.json` |
| the share each observation must reach | `requireObservations` (`quint-mbt-kit docs show observations`) |
| whether CI explores new seeds | the CI job (`quint-mbt-kit docs show ci`) |
| whether a saved trace shows a bug in the code (commit it) or in the model or driver (delete it) | after a failure (`quint-mbt-kit docs show regressions`) |
| what to do with a regression trace that no longer fits the model | after a model change |

| done by | what |
| --- | --- |
| Quint | generates traces, counts observations, decides whether a sequence of steps is a behaviour of the model |
| the driver | replays a trace against the code and compares states |
| quint-mbt-kit | rechecks regression traces, checks observation shares, measures coverage, runs the test, finds, confirms, saves and shrinks a failure, writes the log and report |

A coding agent can do the setup end to end: install, write the config with the user's values, make the replay test follow the contract (`quint-mbt-kit docs show replay-test`), run it, and read the report. It brings the user every row of the first table it would otherwise have to guess, and keeps a run's failure as a question for the user rather than editing the config, the shares or the regression traces until the run passes.
