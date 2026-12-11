---
description: Regression traces, the saved failures replayed on every run, and how they are rechecked against a changed model. Use when a trace was saved, when a regression trace still fails, or when one no longer fits the model.
---

# Regression traces

A failure found once, with whatever seed, is saved under the corpus's `regressions` directory and, once committed, replayed on every later run whatever the seed. A bug that came back is caught at once.

## After a failure

A saved trace is a question for the user, not a result to keep or drop on your own. Show the user its steps and the test's output (both in the log, and in `saved` of the report), then act on their answer:

- A bug in the code: fix it, then commit the saved trace. Every later run replays it.
- A mistake in the model or the driver: fix that and delete the saved trace.

While a committed regression trace still fails, fresh failures are not saved: the bug is already captured.

A missing or unreadable regressions directory is treated as empty. Make sure your test job can read the committed traces. Inspect changes in the regressions directory before committing.

## Rechecking regression traces

A regression trace records the states an older model expected. After the model changes, replaying it could fail for a reason that has nothing to do with the code. So before each run, quint-mbt-kit asks Quint to take the trace's steps again:

1. `quint compile --target json` gives `init` and `step`. For each recorded step, it finds the call to the taken action under the `nondet` bindings (for example `open(setupFails)`), and binds the recorded picks with `val`.
2. Each trace becomes a `run` in a generated module that imports the model, and `quint test --out-itf` runs them all at once.
3. Each trace is then:

   | verdict | meaning | what happens |
   | --- | --- | --- |
   | fits | every step is enabled and Quint reaches the recorded states | replayed as usual |
   | changed | every step is enabled, but the states differ from step k on | the run stops before the test |
   | impossible | step k is no longer enabled | the run stops before the test |
   | not rechecked | the steps could not be written as Quint | reported, then replayed as usual |

A trace that no longer fits goes back to the user too: reproduce its scenario with the current model and save that, or delete it. quint-mbt-kit does not decide this.

Quint decides all of this; quint-mbt-kit only writes the `run`s and reads the result. It needs each action in `step` to be called by name with names or literals as arguments (`open(setupFails)`, `linkArrives`), which is also what Quint's MBT metadata assumes.
