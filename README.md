# quint-mbt-kit

Make passing model-based tests (MBT) with [Quint](https://github.com/informalsystems/quint) mean more.

In Quint's model-based testing (MBT), the model defines the expected behavior and your replay test compares it with the real code. The kit brings practices from property-based testing (PBT) to that workflow: vary the seed to explore new cases, shorten failures, and keep reproducible failures as regression tests. Quint still defines what counts as correct.

## When to use it

A few fixed regression traces may be all you need. The kit is useful when the order of operations matters and there are too many combinations to write by hand. For example, a fixed suite might test a retry and a timeout separately but never a retry followed by a timeout. Running with new seeds explores different sequences, and the coverage report shows which actions, action pairs, and modeled states the fresh traces exercised.

If a new trace exposes a reproducible failure, the kit can shorten it to make it easier to investigate. Commit the saved trace after fixing the bug, and future runs will replay that case even when the seed changes.

## Principles

- **Quint does what Quint can do.** Generating traces, counting observations, model checking and deciding whether a sequence of steps is a behaviour of the model all stay with Quint. quint-mbt-kit calls it (`npx @informalsystems/quint@<version>`) and reads what it reports; it never evaluates Quint itself.
- **Your test replays the traces.** Driving the real code stays with your language's adapter ([quint-connect](https://github.com/informalsystems/quint-connect), [quint-connect-go](https://github.com/senna-lang/quint-connect-go)) or a hand-written driver. The driver replays the supplied trace directory, even when it contains only one trace. It can optionally report failed filenames to skip the fallback search.
- **Only what makes passing runs more trustworthy.** An idea from PBT is taken in when it raises confidence in MBT and nothing in Quint or the replay test already provides it.

## What it borrows from property-based testing

| PBT practice | What it guards against | In quint-mbt-kit |
| --- | --- | --- |
| New random inputs on each run, with the seed printed for replay | One fixed seed replays the same scenarios forever | `run --new-seed`; rerun any run exactly with `--seed` |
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
    T-->>K: Exit status and any reported failed filenames
    opt Batch fails and no saved regression already explains it
        K->>T: Replay a fresh failure candidate alone
        T-->>K: Whether it fails consistently
        opt The fresh failure reproduces
            opt Shrinking is enabled
                K->>T: Try shorter prefixes
                T-->>K: Replay results
                K->>Q: Check candidates with middle steps removed
                Q-->>K: Valid candidates with their expected states
                K->>T: Try valid candidates and confirm the shortened trace still fails
                T-->>K: Whether the shorter failure reproduces
            end
            K->>K: Save the shorter trace if it reproduces, otherwise the original
        end
    end
    K-->>U: Test exit status
```

The test reads the directory from `QUINT_MBT_KIT_TRACES`. It can append failed filenames to `QUINT_MBT_KIT_FAILED` to let the kit skip searching for the failure. The kit does not call your implementation directly.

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
| `seed` | the seed used unless `run` is given `--seed` or `--new-seed` |
| `traces` | number of fresh traces to request from Quint |
| `regressions` | directory of committed regression traces |
| `requireObservations` | optional. Fail before replay if an `observation` is too rare among the traces Quint explored. `true`: every observation in at least one trace. A number such as `0.05`: every observation in at least that share of traces (like QuickCheck's `cover`). An object `{ "name": 0.05 }`: that share for the named observations, at least one trace for the rest. A share near what the model reaches can fail with some seeds. |
| `reproduce` | optional, default 3. How many times a failed trace is replayed alone before it is saved (see below) |

## Run

```sh
quint-mbt-kit run <corpus> [--seed <n> | --new-seed] [--no-shrink] -- <command...>
```

1. Rechecks every committed regression trace against the current model (see below) and stops if one no longer fits.
2. Requests `traces` fresh traces from `quint run --mbt`. Every `trace_<n>.itf.json` Quint writes to the temporary directory is passed to the replay test.
3. Copies every `*.itf.json` from `regressions` into it as `regression_<file>`.
4. Runs the command with `{dir}` in its arguments replaced by that directory, and with these variables set:

   | variable | value |
   | --- | --- |
   | `QUINT_MBT_KIT_TRACES` | the trace directory |
   | `QUINT_MBT_KIT_FAILED` | optional: append failed trace filenames to this file, one per line |
   | `QUINT_MBT_KIT_SEED` | the seed |

5. If the command succeeds, deletes the directory. If it fails:
   - if the command named any of the batch's traces in `QUINT_MBT_KIT_FAILED`, reports any failed regression traces. If it named only fresh traces, takes the first by trace number;
   - if the command named no trace from the batch, tries up to 10 of them one at a time: committed regressions in filename order, then fresh traces in trace-number order. It looks for a trace that consistently returns the batch's exit code and another that consistently passes. If either candidate fails its confirmation, the search continues within the same 10-trace limit. Without a passing comparison, the kit cannot distinguish a trace failure from a startup or build failure and saves nothing. If all probed traces pass, the failure may require multiple traces. The kit reports whether the limit left traces untested;
   - unless a committed regression already catches the failure, checks that the selected fresh trace fails reliably on its own, shrinks it (below) and saves it to `regressions/<seed>_trace_<n>.itf.json`;
   - keeps the original batch directory and prints the seed to rerun with.

   Before saving, the kit replays the selected trace alone `reproduce` times (like Hypothesis's flaky check). When the kit had to find the trace itself, only the original batch exit code counts as a failure, including during shrinking:

   | failed alone | meaning | what happens |
   | --- | --- | --- |
   | every time | the trace itself shows the failure | shrunk and saved |
   | never | the failure did not repeat; it may need other traces from the batch | reported, not saved |
   | sometimes | flaky: something in the driver or the code is nondeterministic (time, threads, randomness, I/O) | reported, not saved |

   Shrinking replays the one trace alone, and keeps a change only if the test still fails:

   1. **Cut after the first failure.** Every prefix of a trace is a behaviour of the model. For a reported failure, the kit uses binary search, assuming every prefix that reaches the failure still fails. For a failure found by fallback, the exit code can change as the prefix grows, so the kit tries prefixes from shortest to longest until one returns the batch's exit code.
   2. **Remove steps it did not need.** Windows of the middle steps are removed, half of them first, then smaller (as in delta debugging). Removing a step changes every later state, so Quint first takes each candidate's remaining steps (the same mechanism as [rechecking](#rechecking-regression-traces)); only candidates that are still behaviours of the model, with the states Quint reached, go to the test. At most 30 replays are spent here. Then step 1 runs again.

   The recorded `nondet` picks are kept as they are, so a smaller value is never tried. Each shrinking decision rests on one replay, so the shrunk trace is replayed `reproduce` times again; if it does not fail every time, the whole trace is saved instead. `--no-shrink` skips shrinking.

The command's exit code is returned. Saved traces carry their origin in `#meta["quint-mbt-kit"]` (Quint version, spec, seed, original file).

### What the test has to do

Replay every `*.itf.json` in the supplied directory, even when it contains only one trace. Reporting filenames is optional and avoids the extra search. Go, for example:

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

### After a failure

- A bug in the code: fix it, then commit the saved trace. Every later run replays it.
- A mistake in the model or the driver: fix that and delete the saved trace.
- A regression trace that no longer fits a changed model is reported before the test runs (see below): reproduce the scenario with the current model, or delete the trace. quint-mbt-kit does not decide this for you.

A missing or unreadable regressions directory is treated as empty. Make sure your test job can read the committed traces. Saving a different trace with the same seed and trace number can overwrite an existing file; inspect changes in the regressions directory before committing.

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

Exit codes: 0 success, 1 a failed Quint run or an observation reached by too few traces, 2 a usage or configuration error; `run` otherwise returns the command's code.

## Example CI

```yaml
# every pull request: fixed seed plus regressions
- run: npx quint-mbt-kit run auth-browser -- flutter test --dart-define=TRACES={dir} test/auth_browser_mbt_test.dart
# weekly: a new seed each time
- run: npx quint-mbt-kit run auth-browser --new-seed -- flutter test --dart-define=TRACES={dir} test/auth_browser_mbt_test.dart
```

On CI, upload the regressions directory when the job fails so the saved traces can be committed.

## License

Apache License 2.0.
