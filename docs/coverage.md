---
description: The coverage units quint-mbt-kit reads from traces and the coverage command. Use when reading coverage output or judging whether the fresh traces reached enough.
---

# Coverage

Read from the ITF traces; the model needs no changes.

| unit | meaning |
| --- | --- |
| `action A` | A was taken |
| `after A → B` | B was taken right after A |
| `state p=v` | a boolean or variant at path `p` held `v` (collection members use `[*]`) |
| `when A: p=v` | A was taken while the boolean or variant at `p` held `v` |
| `change A: p u → v` | A changed the boolean or variant at `p` from `u` to `v` |

Integers and strings are left out, as their domains are open. `mbt::nondetPicks` is left out because Quint records every `nondet` of `step` on every step, including the ones the taken action ignores, so a pick says nothing about the action.

Each run reports how many distinct units of each kind the fresh traces covered and highlights units reached by at most two fresh traces. `coverage.json` in the trace directory, and `coverage` in the report, record how many fresh traces reached each unit. Committed regressions are replayed but do not contribute to these counts. Coverage is shown, never enforced; enforce scenarios with observations (`quint-mbt-kit docs show observations`).

These units are generic, so they cannot see scenarios that combine several values, or that depend on which `nondet` value an action used. Declare those as `observation`s.

## Coverage of existing traces

```sh
quint-mbt-kit coverage <dir>
```
