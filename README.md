# quint-mbt-kit

Three things Quint's model-based testing (MBT) tooling leaves to each project, for replay tests in any language:

- **Seed rotation.** Generating traces with one fixed seed replays the same scenarios forever. `run --new-seed` generates with a fresh seed and prints it, so a scheduled job explores new scenarios and any failure can be rerun exactly with `--seed`.
- **Regression traces.** When a trace exposes a bug, it should be replayed on every later run, whatever the seed. quint-mbt-kit saves a failed trace, cut to its first failing step, into a regressions directory you commit, and adds that directory to every run.
- **Coverage you did not have to write.** Every run reports what the replayed traces exercised, read from the traces alone. With `pool`, Quint generates more traces than the test can afford to replay, and the ones that cover the most are replayed.

Generating traces, model checking and replaying them stay with [Quint](https://github.com/informalsystems/quint) and your language's adapter ([quint-connect](https://github.com/informalsystems/quint-connect), [quint-connect-go](https://github.com/senna-lang/quint-connect-go), or a hand-written driver). For coverage, declare `observation`s in the model: Quint counts the traces that reach each one, and `requireObservations` turns an unreached or rarely reached one into a failure (Quint itself only warns).

## Install

Node 22 or later and npm. quint-mbt-kit runs Quint with `npx --yes @informalsystems/quint@<version>`, so npm pins the version from the config and caches it. Run Quint's own commands (`typecheck`, `test`, `verify`) the same way.

```sh
git clone https://github.com/senna-lang/quint-mbt-kit.git
cd quint-mbt-kit
npm ci
npm pack
```

Install the resulting `quint-mbt-kit-0.1.0.tgz` from your project directory with `npm install --save-dev /path/to/quint-mbt-kit-0.1.0.tgz`. Then run `npx quint-mbt-kit`. The package is not published on npm.

## Configure

`quint-mbt-kit.json` at the repository root. Paths are relative to this file.

```json
{
  "quint": "0.35.0",
  "corpora": {
    "auth-browser": {
      "spec": "specs/authBrowser.qnt",
      "args": ["--invariant", "AllInvariants", "--max-samples", "200", "--max-steps", "25"],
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
| `args` | extra `quint run` arguments. `--seed`, `--n-traces`, `--out-itf` and `--mbt` are set by quint-mbt-kit and rejected here |
| `seed` | the seed used unless `run` is given `--seed` or `--new-seed` |
| `traces` | how many fresh traces the replay test gets |
| `pool` | optional, larger than `traces`. Generate this many and replay the `traces` that cover the most. Raise `--max-samples` in `args` to at least `pool` |
| `regressions` | directory of committed regression traces |
| `requireObservations` | optional. Fail before the test when Quint reports an `observation` reached by too few generated traces. `true`: every observation in at least one trace. A number such as `0.05`: every observation in at least that share of traces (like QuickCheck's `cover`). An object `{ "name": 0.05 }`: that share for the named observations, at least one trace for the rest. Quint counts the generated traces, so with `pool` the count is over the pool, not the replayed subset. A share near what the model reaches can fail with some seeds |
| `reproduce` | optional, default 3. How many times a failed trace is replayed alone before it is saved (see below) |

## Run

```sh
quint-mbt-kit run <corpus> [--seed <n> | --new-seed] [--no-shrink] -- <command...>
```

1. Rechecks every committed regression trace against the current model (see below) and stops if one no longer fits.
2. Generates `traces` fresh traces with `quint run --mbt` into a temporary directory, named `trace_<n>.itf.json`.
3. Copies every `*.itf.json` from `regressions` into it as `regression_<file>`.
4. Runs the command with `{dir}` in its arguments replaced by that directory, and with these variables set:

   | variable | value |
   | --- | --- |
   | `QUINT_MBT_KIT_TRACES` | the trace directory |
   | `QUINT_MBT_KIT_FAILED` | a file the test appends failed trace file names to, one per line |
   | `QUINT_MBT_KIT_SEED` | the seed |

5. If the command succeeds, deletes the directory. If it fails:
   - reports the regression traces that still fail;
   - unless one of them failed (the bug is already captured), takes the first fresh trace listed in `QUINT_MBT_KIT_FAILED` (one bug usually fails many), checks that it fails reliably on its own, shrinks it (below) and saves it to `regressions/<seed>_trace_<n>.itf.json`;
   - keeps the directory and prints the seed to rerun with.

   A regression trace is only worth keeping if it fails every time it runs, so the trace is first replayed alone `reproduce` times (like Hypothesis's flaky check):

   | failed alone | meaning | what happens |
   | --- | --- | --- |
   | every time | the trace itself shows the failure | shrunk and saved |
   | never | it fails only with other traces in the same run: the driver probably keeps state from one trace to the next | reported, not saved |
   | sometimes | flaky: something in the driver or the code is nondeterministic (time, threads, randomness, I/O) | reported, not saved |

   Shrinking replays the one trace alone, and keeps a change only if the test still fails:

   1. **Cut after the first failure.** Every prefix of a trace is a behaviour of the model, and a replay that fails at step k fails for every prefix that reaches k, so a binary search over the prefix length finds k in about log2(steps) replays.
   2. **Remove steps it did not need.** Windows of the middle steps are removed, half of them first, then smaller (as in delta debugging). Removing a step changes every later state, so Quint first takes each candidate's remaining steps (the same mechanism as [rechecking](#rechecking-regression-traces)); only candidates that are still behaviours of the model, with the states Quint reached, go to the test. At most 30 replays are spent here. Then step 1 runs again.

   The recorded `nondet` picks are kept as they are, so a smaller value is never tried. Each shrinking decision rests on one replay, so the shrunk trace is replayed `reproduce` times again; if it does not fail every time, the whole trace is saved instead. `--no-shrink` skips shrinking.

The command's exit code is returned. Saved traces carry their origin in `#meta["quint-mbt-kit"]` (Quint version, spec, seed, original file).

### What the test has to do

Replay every `*.itf.json` in the directory, and when a trace fails, append its file name to `$QUINT_MBT_KIT_FAILED`. Go, for example:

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

A test that lists nothing still fails the run, but nothing is saved.

### After a failure

- A bug in the code: fix it, then commit the saved trace. Every later run replays it.
- A mistake in the model or the driver: fix that and delete the saved trace.
- A regression trace that no longer fits a changed model is reported before the test runs (see below): reproduce the scenario with the current model, or delete the trace. quint-mbt-kit does not decide this for you.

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

Each run prints the units per kind and the units reached by at most two replayed traces; with `pool`, it also prints the pool's counts, which tell whether a rare unit is rare in the model's random walk (raise `pool` or `--max-steps`) or was simply not selected. `coverage.json` in the trace directory holds every count.

Selection is greedy: each pick is the trace whose units are least covered so far (a unit seen c times is worth 1/(c+1)), favoring traces that add new or rarely seen units. The replay budget can leave some pool units uncovered. It is deterministic, so `--seed` reproduces the same replayed set.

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
