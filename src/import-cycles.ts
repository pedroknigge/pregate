// Strongly connected import components for one reviewed file. The count is the size of the
// cyclic component that contains that file, or 0 when the file is not in a cycle. Other cycles
// in the project do not change it, so an edit that leaves this file's component alone does not
// increase the count.
import { inScope, ruleApplies } from "./paths.ts";
import { loadTsPaths, resolve } from "./resolve.ts";
import { cycleImports, grammarOf, parse } from "./ts.ts";
import type { Host, ImportEdge as Edge, Lock, LockRule } from "./types.ts";

const SCRIPT = new Set(["typescript", "tsx"]);

export function importCycles(lock: Lock, rule: LockRule, rel: string, text: string, host: Host): { size: number; sites: { line: number; key: string }[] } {
  const selected = new Set(scriptFiles(lock, rule, host.list?.() ?? NONE));
  if (grammarOf(rel) !== null && SCRIPT.has(grammarOf(rel)!)) selected.add(rel);
  const adj = new Map<string, Edge[]>();
  for (const path of selected) {
    const edges = edgesOf(path, path === rel ? text : null, host);
    if (edges !== null) adj.set(path, edges.filter((edge) => selected.has(edge.to)));
  }
  const component = componentOf(rel, adj);
  const self = (adj.get(rel) ?? []).some((edge) => edge.to === rel);
  if (component.length < 2 && !self) return { size: 0, sites: [] };
  const members = new Set(component);
  const sites = (adj.get(rel) ?? []).filter((edge) => members.has(edge.to)).map((edge) => ({ line: edge.line, key: `${edge.line}\0${edge.spec}` }));
  return { size: Math.max(component.length, 1), sites };
}

// A whole-tree check asks about every file of one list, and its host keeps the graph: the files in it
// and the imports of each one are found once, not once for each reviewed file.
const NONE: readonly string[] = [];
const LISTED = new WeakMap<readonly string[], { lock: Lock; rule: LockRule; files: string[] }>();

function scriptFiles(lock: Lock, rule: LockRule, list: readonly string[]): string[] {
  const known = LISTED.get(list);
  if (known?.lock === lock && known.rule === rule) return known.files;
  const files = list.filter((path) => scriptFile(lock, rule, path));
  LISTED.set(list, { lock, rule, files });
  return files;
}

function scriptFile(lock: Lock, rule: LockRule, path: string): boolean {
  const grammar = grammarOf(path);
  return grammar !== null && SCRIPT.has(grammar) && inScope(lock, path) && ruleApplies(rule, path);
}

// `text` null: the file as the project holds it. null: it is not there.
function edgesOf(path: string, text: string | null, { read, graph }: Host): Edge[] | null {
  const known = graph?.get(path);
  if (known && (text === null || known.text === text)) return known.edges;
  const body = text ?? read(path);
  if (body === null) return null;
  const ts = loadTsPaths(read, path), parsed = parse(path, body);
  try {
    const edges = cycleImports(parsed).flatMap((edge) => {
      const to = resolve(path, edge.spec, ts, read);
      return typeof to === "object" ? [{ to: to.rel, line: edge.line, spec: edge.spec }] : [];
    });
    if (!known) graph?.set(path, { text: body, edges });
    return edges;
  } finally {
    parsed.root.tree.delete();
  }
}

// Tarjan from `start`. Only nodes `start` can reach are visited; its component is still complete.
function componentOf(start: string, adj: Map<string, { to: string }[]>): string[] {
  let index = 0;
  const indices = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const on = new Set<string>();
  let found: string[] = [];
  const visit = (v: string): void => {
    indices.set(v, index);
    low.set(v, index);
    index += 1;
    stack.push(v);
    on.add(v);
    for (const edge of adj.get(v) ?? []) {
      const w = edge.to;
      if (!indices.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (on.has(w)) low.set(v, Math.min(low.get(v)!, indices.get(w)!));
    }
    if (low.get(v) !== indices.get(v)) return;
    const comp: string[] = [];
    for (;;) {
      const w = stack.pop()!;
      on.delete(w);
      comp.push(w);
      if (w === v) break;
    }
    if (comp.includes(start)) found = comp;
  };
  visit(start);
  return found;
}
