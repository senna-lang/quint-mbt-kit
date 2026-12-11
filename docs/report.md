---
description: The JSON that `run --report <file>` writes (v3 - seed and source, counts, coverage, timings, the batch exit code, completion, the saved trace). Use when reading a run's result from a program or CI instead of the log.
---

# Run report

`--report <file>` writes report v3:

| field | content |
| --- | --- |
| `version` | `3` |
| `corpus`, `quint`, `requested.traces` | what was run |
| `seed` | the seed, or `null` when `--itf` is given without `--seed` |
| `source` | where the fresh traces came from: `{ kind: "generate", seed, fixedSeed }`, where `fixedSeed` is `true` when no `--seed` was given and the corpus's configured seed was used (so a job meant to explore can check it never ran on the fixed one), or `{ kind: "itf", dir, seed?, observations? }` |
| `counts` | `{ generated, supplied, regressions }`: `generated` is the number of fresh traces, whether Quint generated them or `--itf` supplied them; `supplied` adds the regressions. Not proof they were replayed |
| `coverage` | how many fresh traces reached each unit, as in `coverage.json` |
| `timingMs` | `{ generate, replay, batch }`; `generate` is the time spent generating or copying the fresh traces |
| `replayExitCode` | the raw child code: `0` when incomplete, `null` on a signal |
| `completion` | `status` is `unverified` (default successful batch), `verified` (opted in and complete), `incomplete` (opted in, exit 0; `missing`, `duplicates`, and `unexpected` are always present, even when empty, plus optional `error`), or `not-checked` (nonzero or signal). The driver attests that comparisons ran; the receipt cannot prove their quality or execution |
| `saved` | only when a trace was saved: `path`, `trace`, `originalSteps`, `steps`, `actions` (the steps as logged) and `testOutput` (the test's full output replaying the saved trace alone) |

The report is written right after the batch and rewritten once a trace is saved. A report that cannot be written makes a passing batch exit 1; for a failed batch the error is logged and the batch's exit code is kept.
