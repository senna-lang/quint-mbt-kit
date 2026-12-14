// Re-executes the action sequence of a trace in Quint, so Quint itself decides
// whether the sequence is still a behaviour of the current model and which
// states it reaches. Nothing here evaluates Quint: it only writes a `run` per
// trace and reads what `quint test --out-itf` reports.
//
// A trace records, per state, the action taken and every nondet's pick. The
// action's call is found in the IR from `quint compile --target json`: inside
// `init` or `step`, under the nondet bindings, the call to the taken action (or,
// when `init`/`step` is that action itself, its body). The call is printed back
// as Quint with the picks bound by `val`, for example
//   { val setupFails = false open(setupFails) }
// Calls that are not plain applications of names and literals are not supported;
// such a trace is reported as unchecked rather than guessed.

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { Config, Corpus } from "./config.ts";
import { capture, quintCommand } from "./toolchain.ts";

/** The parts of Quint's IR this module reads. */
type Expr =
  | { kind: "name"; name: string }
  | { kind: "int"; value: number | string }
  | { kind: "bool"; value: boolean }
  | { kind: "str"; value: string }
  | { kind: "app"; opcode: string; args: Expr[] }
  | { kind: "let"; opdef: { name: string; qualifier: string; expr: Expr }; expr: Expr }
  | { kind: string };

interface Declaration {
  kind: string;
  name?: string;
  expr?: Expr;
}

interface Ir {
  main: string;
  modules: { name: string; declarations: Declaration[] }[];
}

export class Unsupported extends Error {
  override name = "Unsupported";
}

/** How the model's init and step are written, read once per run. */
export interface Model {
  readonly main: string;
  readonly init: Expr;
  readonly step: Expr;
}

const flag = (args: readonly string[], name: string): string | undefined => {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) return args[i + 1];
    if (args[i]!.startsWith(`${name}=`)) return args[i]!.slice(name.length + 1);
  }
  return undefined;
};

export async function loadModel(config: Config, corpus: Corpus): Promise<Model> {
  const main = flag(corpus.args, "--main");
  // --out, not stdout: Quint exits before a large stdout reaches a pipe, cutting it at 64 KiB.
  const dir = await mkdtemp(join(tmpdir(), "quint-mbt-kit-ir-"));
  let ir: Ir;
  try {
    const out = join(dir, "ir.json");
    const { code, output } = await capture(
      ...quintCommand(config.quint, [
        "compile",
        "--target",
        "json",
        "--out",
        out,
        ...(main ? ["--main", main] : []),
        corpus.spec,
      ]),
    );
    if (code !== 0) throw new Unsupported(`quint compile failed:\n${output}`);
    // `quint compile --target json` writes the IR document; its shape is Quint's.
    ir = JSON.parse(await readFile(out, "utf8")) as Ir;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const module = ir.modules.find((m) => m.name === ir.main);
  const def = (name: string): Expr => {
    const d = module?.declarations.find((x) => x.kind === "def" && x.name === name);
    if (!d?.expr) throw new Unsupported(`no action ${name} in module ${ir.main}`);
    return d.expr;
  };
  return {
    main: ir.main,
    init: def(flag(corpus.args, "--init") ?? "init"),
    step: def(flag(corpus.args, "--step") ?? "step"),
  };
}

/** Finds the call to `action` under the nondet bindings of `root`, with those bindings' names. */
function findCall(root: Expr, action: string): { call: Expr; nondets: string[] } | undefined {
  const search = (e: Expr, nondets: string[]): { call: Expr; nondets: string[] } | undefined => {
    if (e.kind === "let" && "opdef" in e) {
      if (e.opdef.qualifier !== "nondet") return undefined;
      return search(e.expr, [...nondets, e.opdef.name]);
    }
    // An action without parameters appears as its name; one with parameters as an application.
    if (e.kind === "name" && "name" in e && e.name === action) return { call: e, nondets };
    if (e.kind === "app" && "opcode" in e) {
      if (e.opcode === action) return { call: e, nondets };
      if (e.opcode === "actionAny") {
        for (const branch of e.args) {
          const found = search(branch, nondets);
          if (found) return found;
        }
      }
    }
    return undefined;
  };
  return search(root, []);
}

/** The body of `root` under its nondet bindings, used when `root` is itself the taken action. */
function body(root: Expr): { call: Expr; nondets: string[] } {
  const nondets: string[] = [];
  let e = root;
  while (e.kind === "let" && "opdef" in e && e.opdef.qualifier === "nondet") {
    nondets.push(e.opdef.name);
    e = e.expr;
  }
  return { call: e, nondets };
}

function print(e: Expr): string {
  if (e.kind === "name" && "name" in e) return e.name;
  if (e.kind === "int" && "value" in e) return `${e.value}`;
  if (e.kind === "bool" && "value" in e) return `${e.value}`;
  if (e.kind === "str" && "value" in e) return JSON.stringify(e.value);
  if (e.kind === "app" && "opcode" in e) return `${e.opcode}(${e.args.map(print).join(", ")})`;
  throw new Unsupported(`cannot print a ${e.kind} expression`);
}

/** Prints an ITF value as a Quint literal. */
export function literal(v: unknown): string {
  if (typeof v === "boolean") return String(v);
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(literal).join(", ")}]`;
  if (v === null || typeof v !== "object") throw new Unsupported(`cannot write ${String(v)} as Quint`);
  const o = v as Record<string, unknown>;
  if ("#bigint" in o) return `${o["#bigint"]}`;
  if ("#tup" in o) return `(${(o["#tup"] as unknown[]).map(literal).join(", ")})`;
  if ("#set" in o) return `Set(${(o["#set"] as unknown[]).map(literal).join(", ")})`;
  if ("#map" in o) {
    return `Map(${(o["#map"] as [unknown, unknown][]).map(([k, x]) => `${literal(k)} -> ${literal(x)}`).join(", ")})`;
  }
  const keys = Object.keys(o).filter((k) => k !== "#meta");
  if (keys.some((k) => k.startsWith("#"))) throw new Unsupported(`cannot write ${keys.join(",")} as Quint`);
  if (keys.length === 2 && typeof o.tag === "string" && "value" in o) {
    const payload = o.value as Record<string, unknown> | undefined;
    const unit = payload !== undefined && "#tup" in payload && (payload["#tup"] as unknown[]).length === 0;
    return unit ? o.tag : `${o.tag}(${literal(o.value)})`;
  }
  return `{ ${keys.map((k) => `${k}: ${literal(o[k])}`).join(", ")} }`;
}

type State = Record<string, unknown>;

/** The Quint expression that takes the step recorded in `state`. */
function stepCall(model: Model, state: State, first: boolean): string {
  const action = String(state["mbt::actionTaken"]);
  const root = first ? model.init : model.step;
  const found = findCall(root, action) ?? (first || action === "step" ? body(root) : undefined);
  if (!found) throw new Unsupported(`cannot find the call to ${action}`);
  const picks = (state["mbt::nondetPicks"] ?? {}) as Record<string, { tag: string; value: unknown }>;
  const vals = found.nondets
    .filter((n) => picks[n]?.tag === "Some")
    .map((n) => `val ${n} = ${literal(picks[n]!.value)}`);
  return `{ ${[...vals, print(found.call)].join(" ")} }`;
}

/** Model variables of a trace state, without MBT metadata. */
const varsOf = (state: State) =>
  Object.fromEntries(Object.entries(state).filter(([k]) => k !== "#meta" && !k.startsWith("mbt::")));

function canonical(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v === null || typeof v !== "object") return v;
    const o = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, sort(o[k])]));
  };
  return JSON.stringify(sort(value));
}

/** What Quint did with one sequence of steps. */
export type Replayed =
  /** Every step was enabled; `states` are Quint's, with each step's MBT fields from the input. */
  | { kind: "ran"; states: State[] }
  /** The step at index `step` is not enabled. */
  | { kind: "impossible"; step: number }
  /** The steps could not be written as Quint; nothing is known. */
  | { kind: "unchecked"; reason: string };

/**
 * Has Quint take the recorded steps (action and picks) of each sequence from the
 * model's initial state, and returns the states it reaches. The states a sequence
 * recorded are ignored, so a sequence may be an edited trace, such as one with
 * steps removed.
 */
export async function replaySteps(
  config: Config,
  corpus: Corpus,
  sequences: readonly { readonly name: string; readonly states: readonly State[] }[],
): Promise<Map<string, Replayed>> {
  const results = new Map<string, Replayed>();
  if (sequences.length === 0) return results;
  let model: Model;
  try {
    model = await loadModel(config, corpus);
  } catch (e) {
    for (const t of sequences) results.set(t.name, { kind: "unchecked", reason: (e as Error).message });
    return results;
  }
  const runs: { name: string; test: string; calls: string[]; steps: readonly State[]; firstLine: number }[] = [];
  for (const [i, t] of sequences.entries()) {
    try {
      const calls = t.states.map((s, k) => stepCall(model, s, k === 0));
      runs.push({ name: t.name, test: `quintMbtKitReplay${i}`, calls, steps: t.states, firstLine: 0 });
    } catch (e) {
      results.set(t.name, { kind: "unchecked", reason: (e as Error).message });
    }
  }
  if (runs.length === 0) return results;

  const dir = await mkdtemp(join(tmpdir(), "quint-mbt-kit-replay-"));
  try {
    const from = relative(dir, corpus.spec).replace(/\.qnt$/, "");
    // One step per line, so the line of an error tells which step Quint stopped at.
    const lines = [
      "module quintMbtKitReplay {",
      `  import ${model.main}.* from "${from.startsWith(".") ? from : `./${from}`}"`,
    ];
    for (const r of runs) {
      lines.push(`  run ${r.test} =`);
      r.firstLine = lines.length + 1;
      r.calls.forEach((c, k) => lines.push(k === 0 ? `    ${c}` : `    .then(${c})`));
    }
    lines.push("}", "");
    const file = join(dir, "replay.qnt");
    await writeFile(file, lines.join("\n"));
    const backend = flag(corpus.args, "--backend");
    const { output } = await capture(
      ...quintCommand(config.quint, [
        "test",
        file,
        "--main",
        "quintMbtKitReplay",
        "--match",
        "^quintMbtKitReplay\\d+$",
        "--out-itf",
        join(dir, "{test}.itf.json"),
        ...(backend === undefined ? [] : ["--backend", backend]),
      ]),
    );
    for (const r of runs) {
      // A failed run is reported as "N) <name>:" followed by its error, up to a blank line.
      const failure = new RegExp(`\\d+\\) ${r.test}:\\n([\\s\\S]*?)\\n\\s*\\n`).exec(output)?.[1];
      if (new RegExp(`ok ${r.test} passed`).test(output)) {
        const doc = JSON.parse(await readFile(join(dir, `${r.test}.itf.json`), "utf8")) as { states: State[] };
        const states = doc.states.map((s, k) => ({
          ...s,
          "mbt::actionTaken": r.steps[k]!["mbt::actionTaken"],
          "mbt::nondetPicks": r.steps[k]!["mbt::nondetPicks"],
        }));
        results.set(r.name, { kind: "ran", states });
      } else if (failure?.includes("Error [QNT511]")) {
        // The run as a whole evaluated to false: its last step is not enabled.
        results.set(r.name, { kind: "impossible", step: r.calls.length - 1 });
      } else if (failure?.includes("Error [QNT513]")) {
        // `then` could not continue: the error points at the line of the step that is not enabled.
        const line = Number(/replay\.qnt:(\d+):/.exec(failure)?.[1]);
        results.set(r.name, { kind: "impossible", step: line - r.firstLine });
      } else {
        results.set(r.name, { kind: "unchecked", reason: failure ?? output.trim().split("\n").slice(-5).join("\n") });
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return results;
}

export type Verdict =
  | { kind: "valid" }
  /** Quint takes every step, but the model now reaches different states from `step` on. */
  | { kind: "changed"; step: number }
  /** The step at index `step` is no longer enabled in the model. */
  | { kind: "impossible"; step: number }
  /** The trace could not be rebuilt as Quint; nothing is known. */
  | { kind: "unchecked"; reason: string };

/** Replays each trace's steps in Quint and compares the states Quint reaches with the recorded ones. */
export async function revalidate(
  config: Config,
  corpus: Corpus,
  traces: readonly { readonly name: string; readonly states: readonly State[] }[],
): Promise<Map<string, Verdict>> {
  const verdicts = new Map<string, Verdict>();
  for (const [name, r] of await replaySteps(config, corpus, traces)) {
    if (r.kind !== "ran") {
      verdicts.set(name, r);
      continue;
    }
    const recorded = traces.find((t) => t.name === name)!.states;
    const differs = recorded.findIndex(
      (s, k) => r.states[k] === undefined || canonical(varsOf(s)) !== canonical(varsOf(r.states[k]!)),
    );
    verdicts.set(name, differs === -1 ? { kind: "valid" } : { kind: "changed", step: differs });
  }
  return verdicts;
}
