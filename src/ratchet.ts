// Which violations of the "after" a change introduced over its "before" (ARCHITECTURE §6.3).
import { isImportRule } from "./evaluate.ts";
import type { Analysis, Lock, Violation } from "./types.ts";

// rel names the file both analyses describe; diff violations sit on its line 1, as `<module>`.
export function introduced(lock: Lock, rel: string, before: Analysis | null, after: Analysis): Violation[] {
  const diffs = lock.rules.flatMap((r): Violation[] => {
    const now = after.counts[r.id];
    if (r.impl.kind !== "primitive" || r.impl.primitive !== "diff" || now === undefined) return [];
    const was = before?.counts[r.id] ?? 0;
    const worse = r.impl.op === "no-increase" ? now > was : now < was;
    if (!worse) return [];
    const sites = [...(before?.markerSites?.[r.id] ?? [])];
    const added = (after.markerSites?.[r.id] ?? []).filter(site => {
      const index = sites.findIndex(old => old.key === site.key);
      if (index < 0) return true;
      sites.splice(index, 1); return false;
    });
    const line = r.impl.op === "no-increase" ? added[0]?.line ?? 1 : 1;
    return [{ rule: r.id, path: rel, line, symbol: "<module>", measured: now, limit: was, atSessionStart: null, severity: r.severity }];
  });
  const churn = lock.rules.flatMap((r): Violation[] => {
    if (r.impl.kind !== "primitive" || r.impl.primitive !== "churn-ratchet") return [];
    const now = after.sizes?.[r.id];
    const was = before?.sizes?.[r.id];
    const threshold = r.params.threshold;
    const commits = after.commits;
    if (!now || !was || typeof threshold !== "number" || commits === null || commits === undefined || !(commits > threshold)) return [];
    const fileUp = now.file > was.file;
    const fnUp = now.fn > was.fn;
    if (!fileUp && !fnUp) return [];
    return [{ rule: r.id, path: rel, line: fileUp ? 1 : now.fnLine, symbol: "<module>", measured: fileUp ? now.file : now.fn, limit: fileUp ? was.file : was.fn, atSessionStart: null, severity: r.severity }];
  });
  const baselines = before === null ? new Map<Violation, Violation>() : metricBaselines(lock, before, after);
  const metric = (v: Violation) => lock.rules.some((r) => r.id === v.rule && r.impl.kind === "primitive" && r.impl.primitive === "metric");
  const grew = (v: Violation) => baselines.get(v) === undefined || v.measured! > baselines.get(v)!.measured!;
  // A metric that carries its own no-increase ratchet grandfathers an existing excess even when the
  // preset ratchet is strict. A new file (no before) still reports the excess.
  const kept = before === null ? after.violations : lock.ratchet === "strict"
    ? after.violations.filter((v) => !noIncreaseMetric(lock, v) || grew(v))
    : [
      ...noNew(before, after, after.violations.filter((v) => !metric(v))),
      ...after.violations.filter((v) => metric(v) && grew(v)),
    ];
  return canonical([...kept.map((v) => ({ ...v, atSessionStart: baselines.get(v)?.measured ?? startValue(before, v) })), ...diffs, ...churn]);
}

// Reserve the same symbol first, then a body that moved with a rename, move or extraction. A copy
// cannot borrow a body that is still present under its old symbol.
function noIncreaseMetric(lock: Lock, v: Violation): boolean {
  const rule = lock.rules.find((r) => r.id === v.rule);
  return rule?.impl.kind === "primitive" && rule.impl.primitive === "metric" && rule.impl.ratchet === "no-increase";
}

function metricBaselines(lock: Lock, before: Analysis, after: Analysis): Map<Violation, Violation> {
  const ids = new Set(lock.rules.filter((r) => r.impl.kind === "primitive" && r.impl.primitive === "metric").map((r) => r.id));
  const old = before.violations.filter((v) => ids.has(v.rule)).sort((a, b) => b.measured! - a.measured!);
  const now = after.violations.filter((v) => ids.has(v.rule)).sort((a, b) => b.measured! - a.measured!);
  const pairs = new Map<Violation, Violation>();
  const existed = new Set(before.symbols);
  const body = (a: Analysis, v: Violation) => a.symbolBodies[v.symbol];
  for (const samePath of [true, false]) for (const v of now) {
    if (pairs.has(v)) continue;
    const index = old.findIndex((b) => b.rule === v.rule && (samePath ? b.symbol === v.symbol
      : !existed.has(v.symbol) && body(after, v) !== undefined && body(after, v) === body(before, b) && bodyMoved(before, after, b.symbol)));
    if (index >= 0) pairs.set(v, old.splice(index, 1)[0]!);
  }
  return pairs;
}

// The old symbol is gone, or it remains with a different body, so this body hash is free to follow.
function bodyMoved(before: Analysis, after: Analysis, symbol: string): boolean {
  const was = before.symbolBodies[symbol];
  if (was === undefined) return false;
  if (!after.symbols.includes(symbol)) return true;
  const now = after.symbolBodies[symbol];
  return now !== undefined && now !== was;
}

// The lock to analyze the "before" under: the rules introduced() reads from it (the diff counts and
// the rules the "after" violates) and the import rules, the only ones whose "before" can end in a
// form, which callers read. The other rules cannot change the result, so they need not run twice.
export function comparedLock(lock: Lock, after: Analysis): Lock {
  const violated = new Set(after.violations.map((v) => v.rule));
  return { ...lock, rules: lock.rules.filter((r) => violated.has(r.id) || isImportRule(r) || (r.impl.kind === "primitive" && (r.impl.primitive === "diff" || r.impl.primitive === "churn-ratchet"))) };
}

// Whether introduced() can report anything for this "after": a violation, a size, or a count that the
// "before" may beat. When it cannot, the "before" changes nothing and nobody has to read it.
export function comparesBefore(lock: Lock, after: Analysis): boolean {
  return after.violations.length > 0 || Object.keys(after.sizes ?? {}).length > 0 || lock.rules.some((r) => {
    const now = after.counts[r.id];
    return now !== undefined && (now > 0 || !(r.impl.kind === "primitive" && r.impl.primitive === "diff" && r.impl.op === "no-increase"));
  });
}

// no-new: on a symbol the "before" had, a rule whose count in the file grew reports the symbols whose
// own count grew. A symbol it did not have is new, unless its body is an unchanged body that moved
// here by rename, move or extraction. Only the violations the old symbol no longer carries can move,
// each spent once: a copy next to an original that still has the violation has nothing to spend.
function noNew(before: Analysis, after: Analysis, violations: Violation[]): Violation[] {
  const existed = new Set(before.symbols);
  const count = (vs: Violation[], rule: string, symbol?: string) =>
    vs.filter((v) => v.rule === rule && (symbol === undefined || v.symbol === symbol)).length;
  const old = violations.filter((v) => existed.has(v.symbol));
  const pool = new Map<string, number>();
  for (const symbol of new Set(before.violations.map((v) => v.symbol))) {
    if (!bodyMoved(before, after, symbol)) continue;
    for (const rule of new Set(before.violations.filter((v) => v.symbol === symbol).map((v) => v.rule))) {
      const freed = count(before.violations, rule, symbol) - count(old, rule, symbol);
      if (freed <= 0) continue;
      const key = `${rule}\0${before.symbolBodies[symbol]}`;
      pool.set(key, (pool.get(key) ?? 0) + freed);
    }
  }
  const introduced: Violation[] = [];
  for (const v of violations) {
    if (existed.has(v.symbol)) {
      if (count(old, v.rule) > count(before.violations, v.rule) && count(old, v.rule, v.symbol) > count(before.violations, v.rule, v.symbol)) introduced.push(v);
      continue;
    }
    const hash = after.symbolBodies[v.symbol];
    const left = hash === undefined ? 0 : pool.get(`${v.rule}\0${hash}`) ?? 0;
    if (left > 0) pool.set(`${v.rule}\0${hash}`, left - 1);
    else introduced.push(v);
  }
  return introduced;
}

// The measure the same symbol had in the "before", so the message can show the trend.
function startValue(before: Analysis | null, v: Violation): number | null {
  return before?.violations.find((b) => b.rule === v.rule && b.symbol === v.symbol && b.measured !== null)?.measured ?? null;
}

// One violation per (rule, line, symbol), in a total order: the same input gives the same output.
export function canonical(vs: Violation[]): Violation[] {
  const key = (v: Violation) => `${v.rule}\0${String(v.line).padStart(9, "0")}\0${v.symbol}\0${v.measured}\0${v.limit}`;
  const unique = new Map(vs.map((v) => [`${v.rule}\0${v.line}\0${v.symbol}`, v]));
  return [...unique.values()].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}
