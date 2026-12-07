// Coverage that needs nothing from the model's author: units read straight from
// `quint run --mbt` traces.
//   action  A           A was taken
//   after   A → B       B was taken right after A
//   state   p=v         a boolean or variant at path p held v (collection members use [*])
//   when    A: p=v      A was taken while the boolean or variant at p held v
//   change  A: p u → v  action A changed the boolean or variant at p from u to v
// Integers and strings are left out: their domains are open, so counting their
// values says little. `mbt::nondetPicks` is left out too: Quint records every
// nondet of `step` on every step, including the ones the taken action ignores.
type Found = { path: string; value: string; inCollection: boolean };

function walk(raw: unknown, path: string, inCollection: boolean, out: Found[]): void {
  if (typeof raw === "boolean") {
    out.push({ path, value: String(raw), inCollection });
    return;
  }
  if (raw === null || typeof raw !== "object") return;
  if (Array.isArray(raw)) {
    for (const v of raw) walk(v, `${path}[*]`, true, out);
    return;
  }
  const obj = raw as Record<string, unknown>;
  if ("#bigint" in obj) return;
  if ("#set" in obj) {
    for (const v of obj["#set"] as unknown[]) walk(v, `${path}[*]`, true, out);
    return;
  }
  if ("#map" in obj) {
    for (const entry of obj["#map"] as [unknown, unknown][]) walk(entry[1], `${path}[*]`, true, out);
    return;
  }
  if ("#tup" in obj) {
    (obj["#tup"] as unknown[]).forEach((v, i) => walk(v, `${path}.${i}`, inCollection, out));
    return;
  }
  const keys = Object.keys(obj).filter((k) => k !== "#meta");
  if (keys.length === 2 && typeof obj.tag === "string" && "value" in obj) {
    out.push({ path, value: obj.tag, inCollection });
    walk(obj.value, `${path}.${obj.tag}`, inCollection, out);
    return;
  }
  for (const k of keys) walk(obj[k], path === "" ? k : `${path}.${k}`, inCollection, out);
}

/** A parsed `quint run --mbt` trace; quint-mbt-kit only reads traces it had Quint write. */
export interface ItfTrace {
  readonly states: readonly Record<string, unknown>[];
}

/** Coverage units of one trace. */
export function unitsOf(trace: ItfTrace): Set<string> {
  const { states } = trace;
  const units = new Set<string>();
  let prevAction: string | undefined;
  let prevValues: Map<string, string> | undefined;
  for (const state of states) {
    const action = String(state["mbt::actionTaken"]);
    const vars = Object.fromEntries(
      Object.entries(state).filter(([k]) => k !== "#meta" && !k.startsWith("mbt::")),
    );
    const found: Found[] = [];
    walk(vars, "", false, found);
    const values = new Map<string, string>();
    for (const f of found) {
      units.add(`state ${f.path}=${f.value}`);
      if (!f.inCollection) values.set(f.path, f.value);
    }
    units.add(`action ${action}`);
    if (prevAction !== undefined) units.add(`after ${prevAction} → ${action}`);
    if (prevValues) {
      for (const [path, before] of prevValues) units.add(`when ${action}: ${path}=${before}`);
      for (const [path, value] of values) {
        const before = prevValues.get(path);
        if (before !== undefined && before !== value) units.add(`change ${action}: ${path} ${before} → ${value}`);
      }
    }
    prevAction = action;
    prevValues = values;
  }
  return units;
}

const KINDS = ["action", "after", "state", "when", "change"] as const;

/** Reports units per kind and the rarest replayed units. */
export function report(replayed: ReadonlyMap<string, number>): string {
  const byKind = new Map<string, number>();
  for (const unit of replayed.keys()) {
    const kind = unit.slice(0, unit.indexOf(" "));
    byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
  }
  const lines = [`coverage: ${KINDS.map((k) => `${k} ${byKind.get(k) ?? 0}`).join(", ")}`];
  const rare = [...replayed].filter(([, n]) => n <= 2).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
  if (rare.length > 0) {
    lines.push(`  in at most 2 replayed traces (${rare.length}):`);
    for (const [u, n] of rare.slice(0, 10)) lines.push(`    ${n}  ${u}`);
    if (rare.length > 10) lines.push(`    … ${rare.length - 10} more in coverage.json`);
  }
  return lines.join("\n");
}
