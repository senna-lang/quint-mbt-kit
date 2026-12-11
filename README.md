# quint-mbt-kit

Make passing model-based tests (MBT) with [Quint](https://github.com/informalsystems/quint) mean more.

In Quint's model-based testing (MBT), the model defines the expected behavior and your replay test compares it with the real code. The kit brings practices from property-based testing (PBT) to that workflow: vary the seed to explore new cases, shorten failures, and keep reproducible failures as regression tests. Quint still defines what counts as correct.

quint-mbt-kit wraps your replay test; it does not replace it. A driver such as [quint-connect](https://github.com/informalsystems/quint-connect) or [quint-connect-go](https://github.com/senna-lang/quint-connect-go) still maps Quint actions to your code and compares states. quint-mbt-kit runs around it: it picks and checks the traces it gets, and keeps the failures worth keeping.

If you are a coding agent, run `quint-mbt-kit docs list` to list the documentation and `quint-mbt-kit docs show <name>` to read it before setting up, running or troubleshooting quint-mbt-kit. The same documents are in [`docs/`](docs/).

## When to use it

A few fixed regression traces may be all you need. The kit is useful when the order of operations matters and there are too many combinations to write by hand. For example, a fixed suite might test a retry and a timeout separately but never a retry followed by a timeout. Running with new seeds explores different sequences, and the coverage report shows which actions, action pairs, and modeled states the fresh traces exercised.

If a new trace exposes a reproducible failure, the kit can shorten it to make it easier to investigate. Commit the saved trace after fixing the bug, and future runs will replay that case even when the seed changes.

## Principles

- **Quint does what Quint can do.** Generating traces, counting observations, model checking and deciding whether a sequence of steps is a behaviour of the model all stay with Quint. quint-mbt-kit calls it (`npx @informalsystems/quint@<version>`) and reads what it reports; it never evaluates Quint itself.
- **Your test replays the traces.** Driving the real code stays with your language's adapter or a hand-written driver. The driver replays the supplied trace directory, even when it contains only one trace. It can optionally report failed filenames or comparison records to skip the fallback search.
- **Only what makes passing runs more trustworthy.** An idea from PBT is taken in when it raises confidence in MBT and nothing in Quint or the replay test already provides it.
- **Judgements stay with the user.** quint-mbt-kit applies the config and reports; observation shares, and whether a saved failure is a bug in the code or in the model, are the user's to decide ([docs/roles.md](docs/roles.md)).

## What it borrows from property-based testing

| PBT practice | What it guards against | In quint-mbt-kit |
| --- | --- | --- |
| New random inputs on each run, with the seed printed for replay | One fixed seed replays the same scenarios forever | Pass a new `--seed` on each run ([docs/ci.md](docs/ci.md)); rerun any run exactly with the same `--seed`. A different seed does not guarantee different behaviour, so coverage is measured on the traces themselves |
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
    K->>Q: quint run --mbt (or take a supplied batch with --itf)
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

The kit does not call your implementation directly.

## Quick start

Node 22 or later on macOS or Linux.

```sh
npm install --save-dev quint-mbt-kit
```

`quint-mbt-kit.json`:

```json
{
  "quint": "0.35.0",
  "corpora": {
    "counter": {
      "spec": "counter.qnt",
      "args": ["--max-steps", "8"],
      "seed": "0x7",
      "traces": 20,
      "regressions": "test/regressions"
    }
  }
}
```

Make the replay test replay every `*.itf.json` in the directory it gets, and preferably append the name of each failed trace to `$QUINT_MBT_KIT_FAILED` ([docs/replay-test.md](docs/replay-test.md)), then:

```sh
npx quint-mbt-kit run counter -- go test ./mbt -traces={dir}                                  # pull requests: the fixed seed
npx quint-mbt-kit run counter --seed 0x$(openssl rand -hex 8) -- go test ./mbt -traces={dir}  # exploration
```

## Documentation

| document | read it to |
| --- | --- |
| [install](docs/install.md) | install quint-mbt-kit and the Quint it runs |
| [configure](docs/configure.md) | write `quint-mbt-kit.json` |
| [replay-test](docs/replay-test.md) | wire the replay test, with Go and quint-connect samples |
| [run](docs/run.md) | understand what `run` does, its options, failure handling, shrinking and exit codes |
| [regressions](docs/regressions.md) | handle a saved trace or a regression trace that no longer fits the model |
| [observations](docs/observations.md) | require Quint `observation`s and choose their shares |
| [coverage](docs/coverage.md) | read coverage |
| [report](docs/report.md) | read `run --report` from CI or a program |
| [ci](docs/ci.md) | set up CI, explore new seeds, or replay traces from another generator |
| [roles](docs/roles.md) | see what the user, Quint, the driver and quint-mbt-kit each decide |
| [troubleshooting](docs/troubleshooting.md) | find the cause of an error |

`quint-mbt-kit docs show <name>` prints the version of each document that matches the installed quint-mbt-kit. An agent skill that points to these commands is in [`skills/quint-mbt-kit`](skills/quint-mbt-kit/SKILL.md).

## License

Apache License 2.0.
