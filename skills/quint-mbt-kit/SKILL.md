---
name: quint-mbt-kit
description: Set up, run and troubleshoot quint-mbt-kit, which wraps a Quint model-based replay test (quint-connect or another driver) with regression traces, shrinking, flaky detection, coverage and observation checks. Use when adding quint-mbt-kit to a project, running it, reading its output or report, or fixing its errors.
---

quint-mbt-kit ships its documentation for the installed version. Read it from the command, not from the web:

```sh
npx quint-mbt-kit docs list          # names and when to read each
npx quint-mbt-kit docs show <name>   # one document
```

Read `roles` first when setting it up for someone: it lists the decisions that belong to the user (observation shares, trace counts, whether a saved failure is a bug in the code or in the model). Bring each of those to the user with what you measured, and keep a failing run's saved trace and shares as the user's call.
