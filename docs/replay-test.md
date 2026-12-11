---
description: The contract between quint-mbt-kit and the replay test (trace directory, failure reports, completion receipts), with adapter samples (Go, quint-connect for TypeScript) and which adapters can take part. Use when writing or wiring the test command that quint-mbt-kit runs, or when a failure is not saved.
---

# The replay test

quint-mbt-kit wraps your replay test; it does not replace it. A driver (quint-connect for TypeScript, Rust or MoonBit, quint-connect-go, or a hand-written one) still maps Quint actions to your code and compares states. The kit does not call your implementation directly. It needs the test command to:

1. **Replay every `*.itf.json` in the directory it is given**, without generating traces itself, even when the directory holds a single trace: the kit reruns the command on one trace, possibly shortened, to confirm and shrink a failure. The directory is `{dir}` in the command's arguments, and `$QUINT_MBT_KIT_TRACES`.
2. **Start every trace with a fresh driver**, so one trace cannot leave state for the next.
3. **Exit non-zero when a trace fails.**

Optional, and worth it:

- **Name what failed.** Append each failed trace's file name to `$QUINT_MBT_KIT_FAILED`, or a comparison record to `$QUINT_MBT_KIT_FAILURES` (`quint-mbt-kit docs show run`). Without either, the kit probes up to 10 traces alone to find the failure, and saves nothing unless one trace consistently fails and another consistently passes.
- **Print the driver's failure message** (which step, expected and actual state): the kit shows that output for the saved trace.
- **Write a completion receipt** when `$QUINT_MBT_KIT_COMPLETED` is set (`--require-completion`): append each supplied basename only after every comparison for that trace, so a batch that exits 0 without replaying everything is caught.

Settings that shape generation (`--max-steps`, `--main`, `--init`, `--step`, invariants) belong in the corpus's `args`, not in the driver: quint-mbt-kit generates the traces.

## Go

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

quint-connect-go's `Replay(corpus [][]byte, ...)` takes trace bytes, so pass one file at a time and name the ones that fail.

## Completion receipt

```sh
receipt=${QUINT_MBT_KIT_COMPLETED-}
for f in "$QUINT_MBT_KIT_TRACES"/*.itf.json; do
  replay_and_compare "$f" || exit $?
  if [ -n "$receipt" ]; then
    printf '%s\n' "${f##*/}" >> "$receipt" || exit $?
  fi
done
```

## TypeScript with @firfi/quint-connect

The Effect API can replay supplied traces: provide a `TraceGeneration` that returns the parsed file instead of running Quint. Replay one file at a time, since the runner stops at the first failure and reports only an index.

```ts
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ItfTrace, quintRunWithTraceGeneration, TraceGeneration } from "@firfi/quint-connect/effect";
import { Cause, Effect, Layer, Schema } from "effect";
import { check, driverFactory } from "./driver.ts"; // your defineDriver(...) and stateCheck(...)

const dir = process.env.QUINT_MBT_KIT_TRACES!;
let failed = 0;
for (const file of readdirSync(dir).filter((f) => f.endsWith(".itf.json")).sort()) {
  const trace = Schema.decodeUnknownSync(ItfTrace)(JSON.parse(readFileSync(join(dir, file), "utf8")));
  const supplied = Layer.succeed(TraceGeneration, { generate: () => Effect.succeed([trace]) });
  const exit = await Effect.runPromiseExit(
    quintRunWithTraceGeneration({ spec: "spec.qnt", seed: process.env.QUINT_MBT_KIT_SEED ?? "0", driverFactory, stateCheck: check })
      .pipe(Effect.provide(supplied)),
  );
  if (exit._tag === "Failure") {
    failed++;
    console.error(`${file}: ${Cause.pretty(exit.cause)}`);
    appendFileSync(process.env.QUINT_MBT_KIT_FAILED!, `${file}\n`);
  }
}
process.exit(failed > 0 ? 1 : 0);
```

Run it as `quint-mbt-kit run <corpus> -- node replay.ts`.

## Which adapters can take part

| adapter | replays supplied traces |
| --- | --- |
| quint-connect-go | yes: `Replay` takes trace bytes |
| @firfi/quint-connect, Effect API | yes, as above |
| @firfi/quint-connect, simple API | no: its driver wrapper is internal; write the driver with the Effect API |
| quint-connect-moonbit | yes: `parse_itf` and `replay` take the file's text (read from its code, not yet run with quint-mbt-kit) |
| quint-connect (Rust) | no: trace parsing is private and generated traces are deleted |
| hand-written driver | yes, if it reads ITF files |
