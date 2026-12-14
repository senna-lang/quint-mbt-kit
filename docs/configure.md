---
description: The quint-mbt-kit.json fields (Quint version, spec, args, seed, traces, regressions, requireObservations, reproduce). Use when writing or changing the config, or when a config error is reported.
---

# Configure

`quint-mbt-kit.json` at the repository root (or any file passed with `--config`). Paths are relative to this file. Each entry of `corpora` is one specification with its own traces and regression traces.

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
| `quint` | exact Quint version, such as `0.35.0`, so every machine generates the same traces from the same seed |
| `spec` | the specification |
| `args` | extra `quint run` arguments. An explicit `--backend` also selects the backend for saved-trace rechecks and shrink candidates. `--max-samples` defaults to `traces` unless you set it here. The kit sets `--seed`, `--n-traces`, `--out-itf` and `--mbt` and rejects them here |
| `seed` | the fixed seed, used when `run` generates the traces and is not given `--seed`. Pull requests use it so the same code always replays the same traces |
| `traces` | number of fresh traces to request from Quint |
| `regressions` | directory of committed regression traces (`quint-mbt-kit docs show regressions`) |
| `requireObservations` | optional. Stop before replay if one of Quint's `observation`s is too rare among the traces Quint explored (`quint-mbt-kit docs show observations`) |
| `reproduce` | optional, default 3. How many times a failed trace is replayed alone before it is saved |

`pool` is no longer supported; set `traces` instead.

Values that encode a judgement belong to the user: the shares in `requireObservations`, `traces` and `--max-steps`. Pick them with the user, and say what you measured when you propose one (`quint-mbt-kit docs show roles`).
