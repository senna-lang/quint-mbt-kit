---
description: What `quint-mbt-kit run` does step by step, its options, the variables the test gets, how a failed trace is found, confirmed, saved and shrunk, and exit codes. Use when running quint-mbt-kit or reading its output.
---

# Run

```sh
quint-mbt-kit run <corpus> [--seed <n>] [--itf <dir> [--observations <file>]] [--no-shrink] [--require-completion] [--report <file>] -- <command...>
```

1. Rechecks every committed regression trace against the current model and stops if one no longer fits (`quint-mbt-kit docs show regressions`).
2. Provides the fresh traces in a temporary directory:
   - by default, requests `traces` fresh traces from `quint run --mbt` with the corpus's `seed` (or `--seed`). Every `trace_<n>.itf.json` Quint writes is passed to the replay test;
   - with `--itf <dir>`, copies every `*.itf.json` from `<dir>`, whatever its name, as another generator wrote them (`quint-mbt-kit docs show ci`). Quint's `run` is not called, `<dir>` is never changed, `traces` does not apply, and the whole batch is replayed. `--seed` then only records the seed the generator used; leave it out if it is unknown (replaying a batch never needs it). The batch is checked before anything else runs: `<dir>` may not be the corpus's `regressions` directory, names may not start with `regression_`, and every state must carry `mbt::actionTaken`: traces written by `quint test` are refused, since coverage, rechecking and shrinking need the action each step took.
3. Copies every `*.itf.json` from `regressions` into it as `regression_<file>`.
4. Runs the command with `{dir}` in its arguments replaced by that directory, and with these variables set:

   | variable | value |
   | --- | --- |
   | `QUINT_MBT_KIT_TRACES` | the trace directory |
   | `QUINT_MBT_KIT_FAILED` | optional: append failed trace filenames to this file, one per line |
   | `QUINT_MBT_KIT_FAILURES` | optional JSON Lines on this per-invocation path, one record for the first failing comparison per trace. Absent or empty keeps legacy filename and fallback behavior; a malformed line leaves diagnostics unresolved |
   | `QUINT_MBT_KIT_SEED` | the seed; unset when `--itf` is given without `--seed` |
   | `QUINT_MBT_KIT_COMPLETED` | only an opted-in batch: a fresh receipt path in the trace directory. Absent for legacy runs and for singleton diagnostic reruns |

5. On child exit 0 without `--require-completion`, the batch directory is deleted. If the command exits 0, `--require-completion` checks `QUINT_MBT_KIT_COMPLETED` before cleanup. The receipt must list each supplied basename, including prefixed regressions, exactly once in any order. Empty lines are ignored; LF and CRLF are accepted; nothing is trimmed or normalized. A matching receipt deletes the directory. An absent or empty receipt is `verified` if no traces were supplied. Otherwise it is `incomplete` and lists every supplied name under `missing`. Any other read error is incomplete with `error`. An invalid receipt keeps the directory and diagnostics, skips shrinking, fallback, and saving, and the CLI exits 1, even without `--report`.

   On a nonzero child exit or a signal, the receipt is ignored, the directory is kept, how to rerun is printed, and existing failure diagnostics are unchanged. The steps below apply only when `QUINT_MBT_KIT_FAILURES` is absent, empty, or made only of comparison records. Any other non-empty line makes diagnostics unresolved: the kit does not replay traces alone, fall back, shrink, or save a regression, even if `QUINT_MBT_KIT_FAILED` names a trace. Records before and after that line are not evidence. The batch exit code is unchanged.
   - if either report names a supplied trace, names each failed regression. If only fresh traces were named, takes the first in trace order (`trace_2` before `trace_10`, and likewise for other names);
   - if the command named no trace from the batch, tries up to 10 of them one at a time: committed regressions in filename order, then fresh traces in trace order. It looks for a trace that consistently returns the batch's exit code and another that consistently passes. If either candidate fails its confirmation, the search continues within the same 10-trace limit. Without a passing comparison, the kit cannot distinguish a trace failure from a startup or build failure and saves nothing. If all probed traces pass, the failure may require multiple traces. The kit reports whether the limit left traces untested;
   - unless a committed regression already catches the failure, confirms the selected fresh trace on its own and saves the full trace to `regressions/<seed>_<file>` (`regressions/<file>` when the seed is unknown) **before** trying to shrink it. A numeric suffix is added rather than overwrite another saved trace.

The command's exit code is returned, unless an opted-in exit 0 has an invalid receipt, in which case the CLI exits 1. `--report <file>` also writes the run as JSON (`quint-mbt-kit docs show report`).

## Structured failure records

A structured failure record looks like `{"trace":"trace_7.itf.json","check":"commit-delivery.applied","step":8}`. Use the supplied basename and a stable ID for the comparison and its observation point, not the exception text. `step` is an optional ITF state index (0 = initial state); the step may move without changing which comparison failed. A structured record is sufficient: the driver need not also write the filename-only report. When a fresh trace is selected, the kit logs the fresh-failure count and, on that line, the selected trace's check and step when the structured report supplied them, not one line per fresh trace. Every record stays in the kept JSON Lines file.

## Confirming a failure

Before saving, the kit replays the selected trace alone `reproduce` times. If the batch supplied a comparison ID for that trace, each reproduction must exit normally with a nonzero status and report the same first comparison for that trace. A different comparison, a missing or malformed record, or a signal does not count, even if the filename is reported separately. If the kit had to find the trace itself, only the original batch exit code counts. The same rules apply during shrinking.

| failed alone | meaning | what happens |
| --- | --- | --- |
| every time | the trace itself shows the failure | saved, then optionally shrunk |
| never | the failure did not repeat; it may need other traces from the batch | reported, not saved |
| sometimes | flaky: something in the driver or the code is nondeterministic (time, threads, randomness, I/O) | reported, not saved |

## Shrinking

Shrinking replays the one trace alone, and keeps a change only if the test still fails:

1. **Cut after the first failure.** Every prefix of a trace is a behaviour of the model. For a filename-only report, the kit uses binary search, assuming every prefix that reaches the failure still fails. For a structured report or fallback, the matching comparison or exit code can disappear and return as a prefix grows, so the kit tries prefixes shortest first.
2. **Remove steps it did not need.** Windows of the middle steps are removed, half of them first, then smaller (as in delta debugging). Removing a step changes every later state, so Quint first takes each candidate's remaining steps (the same mechanism as rechecking regression traces); only candidates that are still behaviours of the model, with the states Quint reached, go to the test. At most 30 replays are spent here. Then step 1 runs again.

The recorded `nondet` picks are kept as they are, so a smaller value is never tried. A shorter candidate must reproduce `reproduce` times before it atomically replaces the saved original. If shrinking is interrupted or the candidate is unstable, the full trace remains usable. `--no-shrink` stops after saving the confirmed original.

Once a trace is saved, the log shows the steps of the saved version (the action taken, then the `nondet` values Quint recorded) and the test's own output from replaying it alone, so the failure message describes the trace that was kept rather than the long one the batch started from:

```text
saved regressions/0x7_trace_4.itf.json
replaced regressions/0x7_trace_4.itf.json with the shorter trace
its steps:
  0. init
  1. add k=2
  2. add k=2
  3. add k=2
the test's output replaying it alone:
  | state mismatch at step 3: n expected 6, got 7
```

Saved traces carry their origin in `#meta["quint-mbt-kit"]` (Quint version, spec, seed when known, original file). Whether to commit one is the user's call (`quint-mbt-kit docs show regressions`).

## Exit codes

0 success, 1 a failed Quint run, a regression trace that no longer fits the model, an observation reached by too few traces, or an incomplete receipt, 2 a usage or configuration error; a signal maps to 1; otherwise `run` returns the test command's code.
