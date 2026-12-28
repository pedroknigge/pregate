// Strongly connected import components for one reviewed file. The count is the size of the
// cyclic component that contains that file, or 0 when the file is not in a cycle. Other cycles
// in the project do not change it, so an edit that leaves this file's component alone does not
// increase the count.
import { inScope, ruleApplies } from "./paths.ts";
import { loadTsPaths, resolve } from "./resolve.ts";
import { cycleImports, grammarOf, parse, type Parsed } from "./ts.ts";
import type { Host, ImportEdge as Edge, Lock, LockRule } from "./types.ts";

const SCRIPT = new Set(["typescript", "tsx"]);

export function importCycles(lock: Lock, rule: LockRule, parsed: Parsed, host: Host): { size: number; sites: { line: number; key: string }[] } {
  const { rel } = parsed, listed = host.list ? pathsOf(host.list()) : null, known = new Map<string, Edge[]>();
  const selected = (path: string): boolean => path === rel ? SCRIPT.has(grammarOf(rel)!) : listed?.has(path) === true && scriptFile(lock, rule, path);
  // Read only when the walk reaches the file: the rest of the project cannot be in its component.
  const edges = (path: string): Edge[] => {
    let found = known.get(path);
    if (!found) known.set(path, found = edgesOf(path, path === rel ? parsed : null, host).filter((edge) => selected(edge.to)));
    return found;
  };
  const own = selected(rel) ? edges(rel) : [];
  if (own.length === 0) return { size: 0, sites: [] };
  const component = componentOf(rel, edges);
  if (component.length < 2 && !own.some((edge) => edge.to === rel)) return { size: 0, sites: [] };
  const members = new Set(component);
  const sites = own.filter((edge) => members.has(edge.to)).map((edge) => ({ line: edge.line, key: edge.spec }));   // no line in the key: an edit above moves it
  return { size: component.length, sites };
}

// One operation lists the project once, and every file it judges asks about the same paths.
const PATHS = new WeakMap<readonly string[], ReadonlySet<string>>();
function pathsOf(list: readonly string[]): ReadonlySet<string> {
  let paths = PATHS.get(list);
  if (!paths) PATHS.set(list, paths = new Set(list));
  return paths;
}

function scriptFile(lock: Lock, rule: LockRule, path: string): boolean {
  const grammar = grammarOf(path);
  return grammar !== null && SCRIPT.has(grammar) && inScope(lock, path) && ruleApplies(rule, path);
}

// The imports of one file. A whole-tree check asks about every file, and its host keeps the graph, so
// each file is parsed once. `own`: the reviewed file, whose text can differ from the project's.
function edgesOf(path: string, own: Parsed | null, { read, graph }: Host): Edge[] {
  const known = graph?.get(path);
  if (known && (own === null || known.text === own.text)) return known.edges;
  const body = own === null ? read(path) : null;
  if (own === null && body === null) return [];
  const parsed = own ?? parse(path, body!);
  try {
    const imports = cycleImports(parsed), ts = imports.length > 0 ? loadTsPaths(read, path) : null;
    const edges = imports.flatMap((edge) => {
      const to = resolve(path, edge.spec, ts!, read);
      return typeof to === "object" ? [{ to: to.rel, line: edge.line, spec: edge.spec }] : [];
    });
    if (!known) graph?.set(path, { text: parsed.text, edges });
    return edges;
  } finally {
    if (own === null) parsed.root.tree.delete();
  }
}

// Tarjan from `start`. Only nodes `start` can reach are visited; its component is still complete.
function componentOf(start: string, edges: (path: string) => Edge[]): string[] {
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
    for (const edge of edges(v)) {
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
