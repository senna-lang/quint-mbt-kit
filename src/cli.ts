#!/usr/bin/env node
// Command line entry. Exit codes: 0 success, 1 failed generation, 2 usage or
// configuration error; `run` otherwise returns the command's own code.
// An opted-in batch that exits 0 with an invalid completion receipt returns 1.
// Progress goes to stderr.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CONFIG_FILE, type Config, type Corpus, loadConfig, UsageError } from "./config.ts";
import { AGENT_HINT, list, show } from "./docs.ts";
import { coverageOf, run, type Source } from "./run.ts";

const RUN_USAGE =
  "run <corpus> [--seed <n>] [--itf <dir> [--observations <file>]] [--no-shrink] [--require-completion] [--report <file>] -- <command...>";

const HELP = `Usage: quint-mbt-kit [--config <file>] <command>

${AGENT_HINT}

Commands:
  docs list                  list the documentation (JSON: name and when to read it)
  docs show <name>           print one document
  coverage <dir>             report the coverage of the ITF traces in a directory
  ${RUN_USAGE}
                             take fresh traces, add the regression traces, then run
                             the command with {dir} replaced by the trace directory.
                             Fresh traces are generated with the corpus's seed or --seed
                             (pass a new --seed to explore), or, with --itf, are the *.itf.json
                             files another generator wrote to <dir> (copied, never regenerated
                             or changed); --seed then records that generator's seed, and
                             --observations gives its quint run output for requireObservations.
                             A repeatably failing fresh trace is saved, then shrunk
                             (unless --no-shrink) into the corpus's regressions directory.
                             Reporting names in $QUINT_MBT_KIT_FAILED or comparison records
                             in $QUINT_MBT_KIT_FAILURES is optional; without a supplied trace
                             from the batch, up to 10 traces are probed in isolation.
                             Use --require-completion to set $QUINT_MBT_KIT_COMPLETED. After a
                             zero exit the command must have written each supplied trace basename
                             once. An incomplete receipt keeps the traces and exits 1, without shrinking.
                             Use --report to save JSON counts, coverage, timings, the batch exit
                             code, and completion. Relative paths resolve from the current directory.

The config file defaults to ./${CONFIG_FILE}. --version prints the version.`;

const log = (line: string) => process.stderr.write(`${line}\n`);

async function main(argv: readonly string[]): Promise<number> {
  let configFile = CONFIG_FILE;
  let i = 0;
  for (; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--config") {
      const v = argv[++i];
      if (v === undefined) throw new UsageError("--config needs a value");
      configFile = v;
    } else if (arg === "--version" || arg === "-v") {
      const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
      process.stdout.write(`quint-mbt-kit ${pkg.version}\n`);
      log(AGENT_HINT);
      return 0;
    } else if (arg.startsWith("-") && arg !== "-h" && arg !== "--help") {
      throw new UsageError(`unknown option ${arg}`);
    } else break;
  }
  const command = argv[i];
  const rest = argv.slice(i + 1);
  if (command === undefined || command === "help" || command === "-h" || command === "--help") {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (command === "docs") {
    const [sub, name, ...extra] = rest;
    if (sub === "list" && name === undefined) process.stdout.write(`${await list()}\n`);
    else if (sub === "show" && name !== undefined && extra.length === 0) process.stdout.write(`${await show(name)}\n`);
    else throw new UsageError("usage: docs list | docs show <name>");
    return 0;
  }
  if (command === "coverage") {
    if (rest.length !== 1) throw new UsageError("usage: coverage <dir>");
    await coverageOf(resolve(rest[0]!), log);
    return 0;
  }
  const config = loadConfig(resolve(configFile));

  switch (command) {
    case "run": {
      const separator = rest.indexOf("--");
      const usage = `usage: ${RUN_USAGE}`;
      if (separator === -1) throw new UsageError(usage);
      const [name, ...opts] = rest.slice(0, separator);
      const c = corpus(config, name);
      let seed: string | undefined;
      let itf: string | undefined;
      let observations: string | undefined;
      let shrink = true;
      let requireCompletion = false;
      let reportFile: string | undefined;
      for (let k = 0; k < opts.length; k++) {
        const opt = opts[k]!;
        const next = opts[k + 1];
        if (opt === "--no-shrink") shrink = false;
        else if (opt === "--require-completion") requireCompletion = true;
        else if (opt === "--seed" && seed === undefined && next !== undefined) seed = opts[++k]!;
        else if (opt === "--itf" && itf === undefined && next !== undefined) itf = resolve(opts[++k]!);
        else if (opt === "--observations" && observations === undefined && next !== undefined) observations = resolve(opts[++k]!);
        else if (opt === "--report") {
          if (reportFile !== undefined) throw new UsageError("--report may only be specified once");
          const value = opts[++k];
          if (!value || value.startsWith("--")) throw new UsageError("--report needs a value");
          reportFile = resolve(value);
        } else throw new UsageError(`unexpected option ${opt}; ${usage}`);
      }
      if (observations !== undefined && itf === undefined) throw new UsageError(`--observations needs --itf; ${usage}`);
      const source: Source = itf === undefined
        ? { kind: "generate", seed: seed ?? c.seed, fixedSeed: seed === undefined }
        : { kind: "itf", dir: itf, ...(seed === undefined ? {} : { seed }), ...(observations === undefined ? {} : { observations }) };
      return run(config, c, rest.slice(separator + 1), { source, shrink, reportFile, requireCompletion }, log);
    }
    default:
      throw new UsageError(`unknown command ${command}; see --help`);
  }
}

function corpus(config: Config, name: string | undefined): Corpus {
  const known = [...config.corpora.keys()].join(", ");
  if (name === undefined) throw new UsageError(`name a corpus: ${known}`);
  const c = config.corpora.get(name);
  if (!c) throw new UsageError(`unknown corpus ${name}; known: ${known}`);
  return c;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  const err = e as Error;
  log(`quint-mbt-kit: ${err.message}`);
  log("Run `quint-mbt-kit docs show troubleshooting` for causes and fixes; `quint-mbt-kit docs list` lists all documentation.");
  process.exitCode = err instanceof UsageError ? 2 : 1;
}
