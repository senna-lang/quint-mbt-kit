# quint-mbt-kit

Make passing model-based tests (MBT) with [Quint](https://github.com/informalsystems/quint) mean more.

In Quint's model-based testing (MBT), the model defines the expected behavior and your replay test compares it with the real code. The kit brings practices from property-based testing (PBT) to that workflow: vary the seed to explore new cases, shorten failures, and keep reproducible failures as regression tests. Quint still defines what counts as correct.

## When to use it

A few fixed regression traces may be all you need. The kit is useful when the order of operations matters and there are too many combinations to write by hand. For example, a fixed suite might test a retry and a timeout separately but never a retry followed by a timeout. Running with new seeds explores different sequences, and the coverage report shows which actions, action pairs, and modeled states the fresh traces exercised.

If a new trace exposes a reproducible failure, the kit can shorten it to make it easier to investigate. Commit the saved trace after fixing the bug, and future runs will replay that case even when the seed changes.

## Principles

- **Quint does what Quint can do.** Generating traces, counting observations, model checking and deciding whether a sequence of steps is a behaviour of the model all stay with Quint. quint-mbt-kit calls it (`npx @informalsystems/quint@<version>`) and reads what it reports; it never evaluates Quint itself.
- **Your test replays the traces.** Driving the real code stays with your language's adapter ([quint-connect](https://github.com/informalsystems/quint-connect), [quint-connect-go](https://github.com/senna-lang/quint-connect-go)) or a hand-written driver. The driver replays the supplied trace directory, even when it contains only one trace. It can optionally report failed filenames or comparison records to skip the fallback search.
- **Only what makes passing runs more trustworthy.** An idea from PBT is taken in when it raises confidence in MBT and nothing in Quint or the replay test already provides it.

## What it borrows from property-based testing

| PBT practice | What it guards against | In quint-mbt-kit |
| --- | --- | --- |
| New random inputs on each run, with the seed printed for replay | One fixed seed replays the same scenarios forever | Pass a new `--seed` on each run (see [Random exploration](#random-exploration)); rerun any run exactly with the same `--seed`. A different seed does not guarantee different behaviour, so coverage is measured on the traces themselves |
| Failing examples are saved and always replayed (Hypothesis's database, proptest's regression files) | A bug found once with a random seed is never seen again, and can come back unnoticed | Regression traces, committed and replayed on every run |
| Shrinking | A long failing trace hides its cause | Remove steps while keeping a model-valid trace that still fails. The recorded input values are not changed. |
| Flaky detection (Hypothesis) | Saving a failure that does not repeat | A failed trace is replayed alone several times before it is saved |
| Saved examples must still be valid | A regression trace written for an older model fails for reasons unrelated to the code | Regression traces are rechecked against the current model before the test runs |
| Coverage you can see, and minimum coverage (`event`, `cover`) | Passing without ever reaching the case you care about | Coverage read from the traces and minimum shares for Quint's `observation`s |

## Where the kit fits

Run the kit instead of invoking your replay test directly. It starts Quint and then runs your existing test command with the trace directory.

```mermaid
sequenceDiagram
    participant U as Developer or CI
    participant K as quint-mbt-kit
    participant Q as Quint CLI
    participant T as Replay test (e.g. Connect + go test)
    U->>K: quint-mbt-kit run lru -- go test
    opt Saved regression traces exist
        K->>Q: Recheck saved traces against the current model
        Q-->>K: Recheck results
        break A saved trace no longer fits the model
            K-->>U: Report the stale trace and stop before replay
        end
    end
    K->>Q: quint run --mbt
    Q-->>K: Fresh ITF traces
    K->>T: Run tests with all fresh traces and saved regressions
    Note over T: The driver calls the implementation<br/>and the replay test compares the results
    T-->>K: Exit status, optional failure reports, and an optional completion receipt
    opt Batch fails, the structured report is not malformed, and no saved regression already explains it
        K->>T: Replay a fresh failure candidate alone
        T-->>K: Whether it fails consistently
        opt The fresh failure reproduces
            K->>K: Save the full original trace
            opt Shrinking is enabled
                K->>T: Try shorter prefixes
                T-->>K: Replay results
                K->>Q: Check candidates with middle steps removed
                Q-->>K: Valid candidates with their expected states
                K->>T: Confirm the shorter candidate
                T-->>K: Whether it reproduces
                opt The shorter candidate reproduces
                    K->>K: Atomically replace the saved original
                end
            end
        end
    end
    K-->>U: Exit status, or 1 when an opted-in receipt is invalid
```

The test reads the directory from `QUINT_MBT_KIT_TRACES`. It can append failed filenames to `QUINT_MBT_KIT_FAILED`, or comparison records to `QUINT_MBT_KIT_FAILURES`, so the kit can skip searching. An absent or empty comparison report keeps the failure path above. A malformed one does not: no fallback or save, and the batch exit code is unchanged. The kit does not call your implementation directly.

## Install

Use Node 22 or later and npm on macOS or Linux. Native Windows is not supported. quint-mbt-kit runs Quint with `npx --yes @informalsystems/quint@<version>`, so npm pins the version from the config and caches it. Run Quint's own commands (`typecheck`, `test`, `verify`) the same way.

```sh
npm install --save-dev quint-mbt-kit
```

Then run `npx quint-mbt-kit`.

## Configure

`quint-mbt-kit.json` at the repository root. Paths are relative to this file.

Run the kit only with inputs you trust: the replay command is executed locally, and the Quint model and values from regression traces are used to generate executable Quint tests.

```json
{
  "quint": "0.35.0",
  "corpora": {
    "auth-browser": {
      "spec": "specs/authBrowser.qnt",
      "args": ["--invariant", "AllInvariants", "--max-steps", "25"],
      "seed": "0x5eed",
      "traces": 200,
      "regressions": "test/auth_browser_regressions",
      "requireObservations": { "secondOpenWhileWaiting": 0.05 }
    }
  }
}
```

| field | meaning |
| --- | --- |
| `quint` | exact Quint version |
| `spec` | the specification |
| `args` | Extra `quint run` arguments. `--max-samples` defaults to `traces` unless you set it here. The kit sets `--seed`, `--n-traces`, `--out-itf` and `--mbt` and rejects them here. |
| `seed` | the fixed seed, used when `run` generates the traces and is not given `--seed` |
| `traces` | number of fresh traces to request from Quint |
| `regressions` | directory of committed regression traces |
| `requireObservations` | optional. Fail before replay if an `observation` is too rare among the traces Quint explored. `true`: every observation in at least one trace. A number such as `0.05`: every observation in at least that share of traces (like QuickCheck's `cover`). An object `{ "name": 0.05 }`: that share for the named observations, at least one trace for the rest. A share near what the model reaches can fail with some seeds. |
| `reproduce` | optional, default 3. How many times a failed trace is replayed alone before it is saved (see below) |

## Run

```sh
quint-mbt-kit run <corpus> [--seed <n>] [--itf <dir> [--observations <file>]] [--no-shrink] [--require-completion] [--report <file>] -- <command...>
```

1. Rechecks every committed regression trace against the current model (see below) and stops if one no longer fits.
2. Provides the fresh traces in a temporary directory:
   - by default, requests `traces` fresh traces from `quint run --mbt` with the corpus's `seed` (or `--seed`). Every `trace_<n>.itf.json` Quint writes is passed to the replay test;
   - with `--itf <dir>`, copies every `*.itf.json` from `<dir>`, whatever its name, as another generator wrote them (see [Traces from another generator](#traces-from-another-generator)). Quint's `run` is not called, `<dir>` is never changed, `traces` does not apply, and the whole batch is replayed. `--seed` then only records the seed the generator used; leave it out if it is unknown (replaying a batch never needs it). Names may not start with `regression_`, and every state must carry `mbt::actionTaken`: traces written by `quint test` are refused, since coverage, rechecking and shrinking need the action each step took.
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

   On a nonzero child exit or a signal, the receipt is ignored, the directory is kept, the seed is printed, and existing failure diagnostics are unchanged. The steps below apply only when `QUINT_MBT_KIT_FAILURES` is absent, empty, or made only of comparison records. Any other non-empty line makes diagnostics unresolved: the kit does not replay traces alone, fall back, shrink, or save a regression, even if `QUINT_MBT_KIT_FAILED` names a trace. Records before and after that line are not evidence. The batch exit code is unchanged.
   - if either report names a supplied trace, names each failed regression. If only fresh traces were named, takes the first in trace order (`trace_2` before `trace_10`, and likewise for other names);
   - if the command named no trace from the batch, tries up to 10 of them one at a time: committed regressions in filename order, then fresh traces in trace order. It looks for a trace that consistently returns the batch's exit code and another that consistently passes. If either candidate fails its confirmation, the search continues within the same 10-trace limit. Without a passing comparison, the kit cannot distinguish a trace failure from a startup or build failure and saves nothing. If all probed traces pass, the failure may require multiple traces. The kit reports whether the limit left traces untested;
   - unless a committed regression already catches the failure, confirms the selected fresh trace on its own and saves the full trace to `regressions/<seed>_<file>` (`regressions/<file>` when the seed is unknown) **before** trying to shrink it. A numeric suffix is added rather than overwrite another saved trace.

   A structured failure record looks like `{"trace":"trace_7.itf.json","check":"commit-delivery.applied","step":8}`. Use the supplied basename and a stable ID for the comparison and its observation point, not the exception text. `step` is an optional ITF state index (0 = initial state); the step may move without changing which comparison failed. A structured record is sufficient: the driver need not also write the filename-only report. When a fresh trace is selected, the kit logs the fresh-failure count and, on that line, the selected trace's check and step when the structured report supplied them, not one line per fresh trace. Every record stays in the kept JSON Lines file.

   Before saving, the kit replays the selected trace alone `reproduce` times. If the batch supplied a comparison ID for that trace, each reproduction must exit normally with a nonzero status and report the same first comparison for that trace. A different comparison, a missing or malformed record, or a signal does not count, even if the filename is reported separately. If the kit had to find the trace itself, only the original batch exit code counts. The same rules apply during shrinking.

   | failed alone | meaning | what happens |
   | --- | --- | --- |
   | every time | the trace itself shows the failure | saved, then optionally shrunk |
   | never | the failure did not repeat; it may need other traces from the batch | reported, not saved |
   | sometimes | flaky: something in the driver or the code is nondeterministic (time, threads, randomness, I/O) | reported, not saved |

   Shrinking replays the one trace alone, and keeps a change only if the test still fails:

   1. **Cut after the first failure.** Every prefix of a trace is a behaviour of the model. For a filename-only report, the kit uses binary search, assuming every prefix that reaches the failure still fails. For a structured report or fallback, the matching comparison or exit code can disappear and return as a prefix grows, so the kit tries prefixes shortest first.
   2. **Remove steps it did not need.** Windows of the middle steps are removed, half of them first, then smaller (as in delta debugging). Removing a step changes every later state, so Quint first takes each candidate's remaining steps (the same mechanism as [rechecking](#rechecking-regression-traces)); only candidates that are still behaviours of the model, with the states Quint reached, go to the test. At most 30 replays are spent here. Then step 1 runs again.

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

The command's exit code is returned, unless an opted-in exit 0 has an invalid receipt, in which case the CLI exits 1. Saved traces carry their origin in `#meta["quint-mbt-kit"]` (Quint version, spec, seed when known, original file).

### What the test has to do

Replay every `*.itf.json` in the supplied directory, even when it contains only one trace. Reporting filenames or comparison records is optional and avoids the extra search. Go, for example:

```go
if err := replay(file); err != nil {
    if list := os.Getenv("QUINT_MBT_KIT_FAILED"); list != "" {
        f, _ := os.OpenFile(list, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
        fmt.Fprintln(f, filepath.Base(file))
        f.Close()
    }
    t.Fatal(err)
}
```

When `QUINT_MBT_KIT_COMPLETED` is set, append the exact supplied basename only after every comparison for that trace. Propagate a comparison or append failure:

```sh
receipt=${QUINT_MBT_KIT_COMPLETED-}
for f in "$QUINT_MBT_KIT_TRACES"/*.itf.json; do
  replay_and_compare "$f" || exit $?
  if [ -n "$receipt" ]; then
    printf '%s\n' "${f##*/}" >> "$receipt" || exit $?
  fi
done
```

### Run report

`--report <file>` writes report v3. `counts` is `{generated, supplied, regressions}`: `generated` is the number of fresh traces, whether Quint generated them or `--itf` supplied them, and `supplied` adds the regressions; it is not proof they were replayed. `seed` is `null` when `--itf` is given without `--seed`. `source` says where the fresh traces came from: `{ kind: "generate", seed, fixedSeed }`, where `fixedSeed` is `true` when no `--seed` was given and the corpus's configured seed was used (so a job meant to explore can check it never ran on the fixed one), or `{ kind: "itf", dir, seed?, observations? }`. `timingMs.generate` is the time spent generating or copying them. The `coverage` shape and `coverage.json` are unchanged.

Top-level `completion.status` is `unverified` (default successful batch), `verified` (opted in and complete), `incomplete` (opted in, exit 0; `missing`, `duplicates`, and `unexpected` are always present, even when empty, plus optional `error`), or `not-checked` (nonzero or signal). The driver attests that comparisons ran; the receipt cannot prove their quality or execution. `replayExitCode` is the raw child code: `0` when incomplete, `null` on a signal.

When a trace is saved, the report also has `saved`: `path`, `trace`, `originalSteps`, `steps`, `actions` (the steps as logged) and `testOutput` (the test's full output replaying the saved trace alone).

### After a failure

- A bug in the code: fix it, then commit the saved trace. Every later run replays it.
- A mistake in the model or the driver: fix that and delete the saved trace.
- A regression trace that no longer fits a changed model is reported before the test runs (see below): reproduce the scenario with the current model, or delete the trace. quint-mbt-kit does not decide this for you.

A missing or unreadable regressions directory is treated as empty. Make sure your test job can read the committed traces. Inspect changes in the regressions directory before committing.

### Rechecking regression traces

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

Quint decides all of this; quint-mbt-kit only writes the `run`s and reads the result. It needs each action in `step` to be called by name with names or literals as arguments (`open(setupFails)`, `linkArrives`), which is also what Quint's MBT metadata assumes.

## Coverage

Read from the ITF traces; the model needs no changes.

| unit | meaning |
| --- | --- |
| `action A` | A was taken |
| `after A → B` | B was taken right after A |
| `state p=v` | a boolean or variant at path `p` held `v` (collection members use `[*]`) |
| `when A: p=v` | A was taken while the boolean or variant at `p` held `v` |
| `change A: p u → v` | A changed the boolean or variant at `p` from `u` to `v` |

Integers and strings are left out, as their domains are open. `mbt::nondetPicks` is left out because Quint records every `nondet` of `step` on every step, including the ones the taken action ignores, so a pick says nothing about the action.

Each run reports how many distinct units of each kind the fresh traces covered and highlights units reached by at most two fresh traces. `coverage.json` in the trace directory records how many fresh traces reached each unit. Committed regressions are replayed but do not contribute to these counts.

These units are generic, so they cannot see scenarios that combine several values, or that depend on which `nondet` value an action used. Declare those as `observation`s.

## Coverage of existing traces

```sh
quint-mbt-kit coverage <dir>   # report the coverage of the ITF traces in a directory
```

Exit codes: 0 success, 1 a failed Quint run, an observation reached by too few traces, or an incomplete receipt, 2 a usage or configuration error; a signal maps to 1; `run` otherwise returns the command's code.

## Random exploration

quint-mbt-kit does not pick random seeds; the caller passes a new one. Let quint-mbt-kit generate with it, and let your adapter only replay the directory it is given:

```sh
npx quint-mbt-kit run auth-browser --seed 0x$(openssl rand -hex 8) -- <test command>
```

This keeps everything: observation counts, the pinned Quint version, and a seed that regenerates the same traces. A different seed only draws other traces from the same distribution; how diverse they are depends on the model, `--max-steps` and `--max-samples`, which coverage and observations measure.

### Traces from another generator

When another generator, such as a quint-connect runner, has to produce the traces, hand its batch over with `--itf` instead:

```sh
npx quint-mbt-kit run auth-browser --itf out --seed <its seed> [--observations out/quint.log] -- <test command>
```

quint-mbt-kit then knows only what the generator tells it: give the seed it used with `--seed`, and its `quint run` output (Quint prints observation counts on stdout) with `--observations` if `requireObservations` is set; without it the run stops rather than count the supplied files. Use the same Quint version and arguments as the config, or the batch is not what this corpus describes: the same seed with another backend or other arguments gives other traces. To replay a retained batch later, run `--itf` on the same directory again; it is replayed as is.

## Example CI

```yaml
# every pull request: the fixed seed plus regressions, so the same code gives the same result
- run: npx quint-mbt-kit run auth-browser -- flutter test --dart-define=TRACES={dir} test/auth_browser_mbt_test.dart
# weekly: a new seed each time; failures found here become regressions the pull-request job replays
- run: npx quint-mbt-kit run auth-browser --seed 0x$(openssl rand -hex 8) --report report.json -- flutter test --dart-define=TRACES={dir} test/auth_browser_mbt_test.dart
```

On CI, upload the regressions directory and the report when the job fails so the saved traces can be committed.

## License

Apache License 2.0.
