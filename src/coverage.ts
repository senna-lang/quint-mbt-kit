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
//
// Selection: when Quint generates more traces than the replay test can afford, pick
// the ones that add the most rarely covered units, so the replayed subset covers
// what the whole pool covers, and its rare units as often as the budget allows.

export type Units = ReadonlySet<string>;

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

/** Number of traces that cover each unit. */
export function count(traces: Iterable<Units>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const units of traces) for (const u of units) counts.set(u, (counts.get(u) ?? 0) + 1);
  return counts;
}

/**
 * Picks `budget` traces, each time the one whose units are least covered by the
 * picks so far (a unit seen c times is worth 1/(c+1)). Ties go to the earlier
 * trace, so the same pool always gives the same selection.
 */
export function select(pool: readonly Units[], budget: number): number[] {
  const counts = new Map<string, number>();
  const remaining = new Set(pool.keys());
  const picked: number[] = [];
  while (picked.length < budget && remaining.size > 0) {
    let best = -1;
    let bestScore = -1;
    for (const i of remaining) {
      let score = 0;
      for (const u of pool[i]!) score += 1 / ((counts.get(u) ?? 0) + 1);
      if (score > bestScore) {
        best = i;
        bestScore = score;
      }
    }
    remaining.delete(best);
    picked.push(best);
    for (const u of pool[best]!) counts.set(u, (counts.get(u) ?? 0) + 1);
  }
  return picked;
}

const KINDS = ["action", "after", "state", "when", "change"] as const;

/**
 * A short report: units per kind, units the pool reached but the replayed traces
 * miss, and the rarest replayed units.
 */
export function report(replayed: ReadonlyMap<string, number>, pool: ReadonlyMap<string, number> | undefined): string {
  const lines: string[] = [];
  const kindOf = (u: string) => u.slice(0, u.indexOf(" "));
  const perKind = KINDS.map((k) => {
    const mine = [...replayed.keys()].filter((u) => kindOf(u) === k).length;
    return pool ? `${k} ${mine}/${[...pool.keys()].filter((u) => kindOf(u) === k).length}` : `${k} ${mine}`;
  });
  lines.push(`coverage: ${perKind.join(", ")}`);
  if (pool) {
    const missed = [...pool.keys()].filter((u) => !replayed.has(u));
    if (missed.length > 0) lines.push(`  reached by the pool but not replayed: ${missed.slice(0, 10).join("; ")}`);
  }
  const rare = [...replayed].filter(([, n]) => n <= 2).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
  if (rare.length > 0) {
    lines.push(`  in at most 2 replayed traces (${rare.length}):`);
    for (const [u, n] of rare.slice(0, 10)) lines.push(`    ${n}${pool ? ` (pool ${pool.get(u)})` : ""}  ${u}`);
    if (rare.length > 10) lines.push(`    … ${rare.length - 10} more in coverage.json`);
  }
  return lines.join("\n");
}
