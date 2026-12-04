// Reads quint-mbt-kit.json. Every path in it is relative to the file's directory.
// quint-mbt-kit owns the trace-shaping flags of `quint run` (seed, trace count,
// output, --mbt), so a corpus's args may not set them.

import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

export const CONFIG_FILE = "quint-mbt-kit.json";

export class UsageError extends Error {
  override name = "UsageError";
}

export interface Corpus {
  readonly name: string;
  /** Absolute path of the specification. */
  readonly spec: string;
  /** Spec path as written in the config, recorded in saved regression traces. */
  readonly specPath: string;
  readonly args: readonly string[];
  /** Seed used unless the command line asks for another one. */
  readonly seed: string;
  /** How many fresh traces the replay test gets. */
  readonly traces: number;
  /** When set, Quint generates this many and the `traces` covering the most are replayed. */
  readonly pool: number | undefined;
  /** Absolute path of the directory holding committed regression traces. */
  readonly regressions: string;
  /** Fail before the test when an `observation` definition is reached by no trace. */
  readonly requireObservations: boolean;
}

export interface Config {
  readonly dir: string;
  readonly quint: string;
  readonly corpora: ReadonlyMap<string, Corpus>;
}

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const RESERVED = ["--out-itf", "--n-traces", "--seed", "--mbt"];

export function loadConfig(file: string): Config {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new UsageError(`cannot read ${file}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new UsageError(`${file}: invalid JSON (${(e as Error).message})`);
  }
  return parseConfig(raw, dirname(resolve(file)), file);
}

export function parseConfig(raw: unknown, dir: string, where = CONFIG_FILE): Config {
  const root = object(raw, where);
  const quint = string(root.quint, `${where}: quint`);
  if (!VERSION.test(quint)) throw new UsageError(`${where}: quint must be an exact version like 0.35.0`);
  const corpora = new Map<string, Corpus>();
  for (const [name, value] of Object.entries(object(root.corpora, `${where}: corpora`))) {
    corpora.set(name, parseCorpus(name, value, dir, `${where}: corpora.${name}`));
  }
  if (corpora.size === 0) throw new UsageError(`${where}: corpora is empty`);
  return { dir, quint, corpora };
}

function parseCorpus(name: string, raw: unknown, dir: string, where: string): Corpus {
  const c = object(raw, where);
  const specPath = string(c.spec, `${where}.spec`);
  const args = c.args === undefined ? [] : stringArray(c.args, `${where}.args`);
  for (const arg of args) {
    const flag = arg.split("=")[0]!;
    if (RESERVED.includes(flag)) {
      throw new UsageError(`${where}.args: ${flag} is set by quint-mbt-kit; use the corpus fields instead`);
    }
  }
  const seed = string(c.seed, `${where}.seed`);
  const traces = c.traces;
  if (typeof traces !== "number" || !Number.isInteger(traces) || traces < 1) {
    throw new UsageError(`${where}.traces must be a positive integer`);
  }
  const pool = c.pool;
  if (pool !== undefined && (typeof pool !== "number" || !Number.isInteger(pool) || pool <= traces)) {
    throw new UsageError(`${where}.pool must be an integer larger than traces`);
  }
  const requireObservations = c.requireObservations ?? false;
  if (typeof requireObservations !== "boolean") {
    throw new UsageError(`${where}.requireObservations must be true or false`);
  }
  return {
    name,
    spec: inside(dir, specPath),
    specPath,
    args,
    seed,
    traces,
    pool,
    regressions: inside(dir, string(c.regressions, `${where}.regressions`)),
    requireObservations,
  };
}

function inside(dir: string, path: string): string {
  return isAbsolute(path) ? path : resolve(dir, path);
}

function object(v: unknown, where: string): Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    throw new UsageError(`${where} must be an object`);
  }
  return v as Record<string, unknown>;
}

function string(v: unknown, where: string): string {
  if (typeof v !== "string" || v === "") throw new UsageError(`${where} must be a non-empty string`);
  return v;
}

function stringArray(v: unknown, where: string): string[] {
  if (!Array.isArray(v) || v.some((s) => typeof s !== "string")) {
    throw new UsageError(`${where} must be an array of strings`);
  }
  return v as string[];
}
