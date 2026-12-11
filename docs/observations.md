---
description: Requiring Quint observations with requireObservations, and choosing the share for each. Use when setting requireObservations, or when a run stops because an observation was reached by too few traces.
---

# Observations

An `observation` is a Quint definition in the specification: a condition on the state that marks a scenario worth reaching.

```quint
observation secondOpenWhileWaiting = waiting and openCount == 2
```

When generating, Quint counts in how many of the explored traces each observation held and prints it:

```text
secondOpenWhileWaiting was observed in 31 trace(s) out of 200 explored (15.50%)
```

`requireObservations` in the corpus turns those counts into a check before replay: quint-mbt-kit reads Quint's lines, compares them with the shares you set, and stops (exit 1) when one falls short. It never counts anything itself.

| value | meaning |
| --- | --- |
| `true` | every observation in at least one trace |
| `0.05` | every observation in at least that share of traces (like QuickCheck's `cover`) |
| `{ "name": 0.05 }` | that share for the named observations, at least one trace for the rest |

With `--itf`, the counts come from the generator's `quint run` output, given with `--observations`; without it the run stops, and the supplied files are never counted instead.

## Choosing a share

A share is the user's decision: it says how often a scenario must be reached for a passing run to mean something. To propose one:

1. Run with a few different `--seed`s and note the share Quint reports for each observation.
2. Propose a share well below the lowest one seen (about a third of it), so that only a real drop stops the run: a change to the model or to `--max-steps` that made the scenario unreachable or rare.
3. Start from `true` and set a number only for the scenarios whose frequency matters.

When a run stops on a share, report the observation and the measured share to the user. The usual causes are a model change, too few `--max-steps`, or too few traces; lowering the share hides exactly the problem the check exists to show, so it is the user's call.
