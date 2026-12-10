#!/usr/bin/env node
// Command line entry. Exit codes: 0 success, 1 failed generation, 2 usage or
// configuration error; `run` otherwise returns the command's own code.
// An opted-in batch that exits 0 with an invalid completion receipt returns 1.
// Progress goes to stderr.

import { resolve } from "node:path";
import { CONFIG_FILE, type Config, type Corpus, loadConfig, UsageError } from "./config.ts";
import { coverageOf, newSeed, run } from "./run.ts";

const RUN_USAGE = "run <corpus> [--seed <n> | --new-seed] [--no-shrink] [--require-completion] [--report <file>] -- <command...>";

const HELP = `Usage: quint-mbt-kit [--config <file>] <command>

Commands:
  coverage <dir>             report the coverage of the ITF traces in a directory
  ${RUN_USAGE}
                             generate fresh traces, add the regression traces, then run
                             the command with {dir} replaced by the trace directory.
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

The config file defaults to ./${CONFIG_FILE}.`;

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
      let shrink = true;
      let requireCompletion = false;
      let reportFile: string | undefined;
      for (let k = 0; k < opts.length; k++) {
        const opt = opts[k]!;
        if (opt === "--no-shrink") shrink = false;
        else if (opt === "--require-completion") requireCompletion = true;
        else if (opt === "--new-seed" && seed === undefined) seed = newSeed();
        else if (opt === "--seed" && seed === undefined && opts[k + 1] !== undefined) seed = opts[++k]!;
        else if (opt === "--report") {
          if (reportFile !== undefined) throw new UsageError("--report may only be specified once");
          const value = opts[++k];
          if (!value || value.startsWith("--")) throw new UsageError("--report needs a value");
          reportFile = resolve(value);
        } else throw new UsageError(`unexpected option ${opt}; ${usage}`);
      }
      return run(config, c, rest.slice(separator + 1), { seed: seed ?? c.seed, shrink, reportFile, requireCompletion }, log);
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
  process.exitCode = err instanceof UsageError ? 2 : 1;
}
