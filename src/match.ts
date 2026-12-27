// The pattern engine: the closed subset of ast-grep rules (ARCHITECTURE §6.1) over tree-sitter kinds
// and fields. Every operator reproduces @ast-grep/napi 0.45.3 (smart strictness, first match wins, no
// backtracking); test/match.test.ts checks it differentially, so any divergence here is a bug.
import { grammarOf, identifierScopeOf, languageOf, lowerBound, Node, type Parsed, parse, type SourceTree } from "./ts.ts";
import type { Clock, Form, Grammar, PatternConfig, ScopeKind } from "./types.ts";
import { grammarPath } from "./languages.ts";

export interface Compiled { grammar: Grammar; rule: Test; constraints: [string, Test][]; kinds?: number[]; requires?: string[][] }
interface Match { node: Node; env: Record<string, Node | Node[]> }   // "$A" → node, "$$$A" → nodes

// A node is its position in the tree `t` (ts.ts SourceTree); -1 stands for no node.
type Env = Readonly<Record<string, number | readonly number[]>>;
type Test = ((t: SourceTree, n: number, env: Env, now: Clock) => Env | null) & { query?: { key: string; only: boolean }; kinds?: number[] };
type Stop = "neighbor" | "end" | Test;
type Stops = (t: SourceTree, n: number, now: Clock) => boolean;   // whether stopBy, as a rule, holds at n
type MetaVar = { name: string | null; multi: boolean; named: boolean };   // name null: $_, $$$
type PNode = { var: MetaVar } | { leaf: string; named: boolean; kind: number } | { kind: number; children: PNode[] };
interface Scope { grammar: Grammar; utils: Map<string, Test>; rawUtils: Record<string, unknown>; refs: string[]; vars: Set<string>; indexed: boolean; leaves: Map<string, string[]>; loose: boolean; twin?: Scope }

const RULE_KEYS = ["pattern", "kind", "regex", "nthChild", "all", "any", "not", "matches", "scope", "inside", "has", "precedes", "follows"];
const CONFIG_KEYS = new Set(["id", "rule", "constraints", "utils", "files", "ignores", "since", "until", "when"]);
// Escapes that mean the same in Rust's regex and in a JS RegExp without flags; anything else
// (\A, \z, \p{…}, \x{…}, octal) would be read differently, so it is rejected instead.
const SAME_ESCAPE = /^(?:[^0-9A-Za-z]|[dDwWsSbBnrtfv]|x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4})/;
// JavaScriptCore gives up on a regex with a repeated group and answers "no match" (O27): when it
// backtracks catastrophically (after ≥ 225 ms on an M5 Pro, on inputs of 30 characters) or when its
// backtrack memory runs out, once groups × characters reaches ~2.2 M (16 nested repeated groups
// give up at 221,000 characters, 1,000 groups at 4,000). Without a repeated group it never gives up.
// Past SLOW_MS or LONG such a "no match" is no answer; MAX_GROUPS keeps the memory bound past LONG.
// The original memory measurements were on Bun 1.3.14. These bounds stay conservative;
// tests check the pinned runtime's capture-memory exhaustion and safe-length matches.
const SLOW_MS = 50;
const LONG = 65_536;
const MAX_GROUPS = 16;
interface TextIndex { sizes: Map<number, number[]>; words: Map<number, Map<string, number[]>> }
const TEXT_INDEX = {};

export function compilePattern(c: PatternConfig, g: Grammar): Compiled {
  const unknown = Object.keys(c).filter((k) => !CONFIG_KEYS.has(k) && !k.startsWith("x-"));
  if (unknown.length) throw new Error(`${c.id}: unknown key ${unknown.join(", ")}`);
  if (c.when !== undefined) {
    const keys = Object.keys(c.when);
    if (keys.length !== 1 || keys[0] !== "cacheComponents" || (c.when.cacheComponents !== "on" && c.when.cacheComponents !== "off")) {
      throw new Error(`${c.id}: when.cacheComponents must be on or off`);
    }
  }
  const utils = record(c.utils ?? {}, `${c.id}.utils`);
  const s: Scope = { grammar: g, utils: new Map(), rawUtils: utils, refs: [], vars: new Set(), indexed: false, leaves: new Map(), loose: false };
  for (const [id, rule] of Object.entries(utils)) s.utils.set(id, compileRule(rule, s, `${c.id}.utils.${id}`));
  const rule = compileRule(c.rule, s, `${c.id}.rule`);
  const constraints = Object.entries(record(c.constraints ?? {}, `${c.id}.constraints`)).sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, r]): [string, Test] => [name, compileRule(r, s, `${c.id}.constraints.${name}`)]);
  for (const id of s.refs) if (!s.utils.has(id)) throw new Error(`${c.id}: matches refers to undefined util ${id}`);
  for (const [name] of constraints) if (!s.vars.has(name)) throw new Error(`${c.id}: constraint on undefined metavariable ${name}`);
  cycles(utils, c.id);
  s.indexed = !timedRegex([c.rule, c.constraints, utils]);
  const requires = ruleRequirements(c.rule, { utils, leaves: s.leaves }, new Set()).groups;
  // A timed regex can reject the whole search before another test rejects its kind.
  // Keep its original traversal, including failed alternatives and constraints.
  return { grammar: g, rule, constraints, ...(s.indexed && rule.kinds ? { kinds: rule.kinds } : {}), ...(requires.length ? { requires } : {}) };
}

// Conservative literal prefilter: groups of alternatives where a match requires at least one
// alternative to occur in the source text. Only unambiguous positive constraints are collected;
// anything complex returns no requirement, so the matcher keeps its original traversal.
const KEYWORD_KINDS: Record<string, string> = { catch_clause: "catch", import: "import" };
interface Requirement { groups: string[][]; cyclic: boolean }
interface RequirementSource { utils: Record<string, unknown>; leaves: ReadonlyMap<string, string[]> }
function ruleRequirements(raw: unknown, source: RequirementSource, active: Set<string>): Requirement {
  const out: Requirement = { groups: [], cyclic: false };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const r = raw as Record<string, unknown>;
  if (typeof r.kind === "string" && KEYWORD_KINDS[r.kind]) out.groups.push([KEYWORD_KINDS[r.kind]!]);
  // Every named leaf of a pattern matches a node with the same text (matchNode).
  if (typeof r.pattern === "string") out.groups.push(...(source.leaves.get(r.pattern) ?? []).map((leaf) => [leaf]));
  if (typeof r.regex === "string") out.groups.push(...regexRequirement(r.regex));
  for (const key of ["has", "inside", "precedes", "follows"]) if (r[key] !== undefined) mergeRequirement(out, ruleRequirements(r[key], source, active));
  if (Array.isArray(r.all)) for (const child of r.all) mergeRequirement(out, ruleRequirements(child, source, active));
  if (Array.isArray(r.any)) {
    const branches = r.any.map((child) => ruleRequirements(child, source, active));
    if (branches.length && branches.every((b) => b.groups.length > 0 || b.cyclic)) {
      const sets = branches.map((b) => new Set(b.groups.map((g) => JSON.stringify(g))));
      const common = [...sets[0]!].filter((key) => sets.every((set) => set.has(key)));
      for (const key of common) out.groups.push(JSON.parse(key) as string[]);
      const base = branches.filter((b) => b.groups.length > 0);
      if (base.length > 0) out.groups.push([...new Set(base.flatMap((b) => rarest(b.groups)))]);
      if (branches.some((b) => b.cyclic) && !common.length) out.cyclic = true;
    }
  }
  if (typeof r.matches === "string") {
    if (active.has(r.matches)) out.cyclic = true;
    else if (source.utils[r.matches] !== undefined) {
      const next = new Set(active); next.add(r.matches);
      mergeRequirement(out, ruleRequirements(source.utils[r.matches], source, next));
    }
  }
  return out;
}
function mergeRequirement(into: Requirement, from: Requirement): void {
  into.groups.push(...from.groups);
  if (from.cyclic) into.cyclic = true;
}

// The literal text that every match of a regex holds. One group for each literal run outside an
// optional part; alternatives give one group with a run of each, or nothing when one has no run.
// translate() takes only the syntax that these tokens know.
const REGEX_TOKEN = /\w+(?![?*+{])|\\(?:x..|u....|[^])|\[\^?\]?(?:\\[^]|[^\]\\])*\]|\{[^}]*\}|[^]/g;
const LITERAL = /^(?:\w+|[^\\^$.|?*+()[\]{}\ud800-\udfff]|\\[^0-9A-Za-z])$/;
const OPTIONAL = /^[?*{]/;
function regexRequirement(src: string): string[][] {
  if (/^\(\?s*i/.test(src)) return [];   // a letter in any case
  const tokens: string[] = src.replace(/^\(\?s+\)/, "").match(REGEX_TOKEN) ?? [];
  let at = 0;
  const alternatives = (): string[][] => {
    const branches: string[][][] = [[]];
    let run = "";
    const close = (): void => { if (run.length >= 2) branches.at(-1)!.push([run]); run = ""; };
    for (; at < tokens.length && tokens[at] !== ")"; at++) {
      const token = tokens[at]!;
      if (token === "(") {
        close();
        const flags = tokens[at + 1] === "?" && tokens[at + 2] !== "<" && tokens[at + 2] !== ":";
        if (tokens[at + 1] === "?") at = tokens[at + 2] === "<" ? tokens.indexOf(">", at) : at + 2;
        at++;
        const inner = alternatives();
        if (!flags && !OPTIONAL.test(tokens[at + 1] ?? "")) branches.at(-1)!.push(...inner);
      } else if (token === "|") { close(); branches.push([]); }
      else if (!LITERAL.test(token) || OPTIONAL.test(tokens[at + 1] ?? "")) close();
      else {
        run += token[0] === "\\" ? token[1] : token;
        if (tokens[at + 1] === "+") close();
      }
    }
    close();
    return branches.length === 1 ? branches[0]! : branches.every((groups) => groups.length > 0) ? [branches.flatMap(rarest)] : [];
  };
  return alternatives();
}

// The group with the longest words is the one a file is least likely to hold by chance. Of two equal
// ones the last says more: a member after its object, a value after its key.
function rarest(groups: string[][]): string[] {
  const shortest = (group: string[]) => Math.min(...group.map((word) => word.length));
  return groups.reduce((best, group) => shortest(group) >= shortest(best) ? group : best);
}

// A regex that gave up anywhere (even under a `not`) voids the whole search: the form names its line.
export function findAll(p: Parsed, c: Compiled, now: Clock): Match[] | Form {
  if (grammarOf(p.rel) !== c.grammar) throw new Error(`${p.rel}: patterns compiled for ${c.grammar}`);
  if (c.requires && !c.requires.every((group) => group.some((text) => p.text.includes(text)))) return [];
  const t = p.root.tree.walked(), found: Match[] = [];
  const inspect = (n: number): void => {
    const env = matchCore(t, n, c, now);
    if (env) found.push({ node: new Node(t, n), env: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, typeof v === "number" ? new Node(t, v) : v.map((at) => new Node(t, at))])) });
  };
  return search(t, c.kinds, inspect) ?? found;
}

// Each candidate list is in the same pre-order as the complete traversal.
function search(t: SourceTree, kinds: number[] | undefined, inspect: (n: number) => void): Form | null {
  try {
    if (kinds) for (const n of t.ofKinds(kinds)) inspect(n);
    else for (let n = 0; n < t.size; n++) inspect(n);
    return null;
  } catch (e) {
    if (e instanceof GaveUp) return { cause: "regex-limit", line: t.row(t.start[e.at]!) + 1 };
    throw e;
  }
}

class GaveUp {
  constructor(readonly at: number) {}
}

const EMPTY_ENV: Env = Object.freeze({});

// Constraints check the single captures the rule bound, each against the env as it grows.
function matchCore(t: SourceTree, n: number, c: Compiled, now: Clock): Env | null {
  const bound = c.rule(t, n, EMPTY_ENV, now);
  let env = bound;
  for (const [name, test] of c.constraints) {
    const v = bound?.[`$${name}`];
    if (env && typeof v === "number") env = test(t, v, env, now);
  }
  return env;
}

// ast-grep joins the keys with `all` in this order, which is the order in which metavariables bind:
// atomic keys, all, any, not, matches, relational. `not` binds nothing, so it runs last (O33) and
// still sees only the bindings made before its place: a node that the positive keys reject never
// pays for it. Otherwise a `not: { inside: { stopBy: end } }` beside `matches` climbs from every node.
function compileRule(raw: unknown, s: Scope, at: string): Test {
  const r = record(raw, at);
  const unknown = Object.keys(r).filter((k) => !RULE_KEYS.includes(k));
  if (unknown.length) throw new Error(`${at}: unknown key ${unknown.join(", ")}`);
  const head: Test[] = [];
  const tail: Test[] = [];
  if (r.pattern !== undefined) head.push(compilePatternText(str(r.pattern, `${at}.pattern`), s, `${at}.pattern`));
  if (r.kind !== undefined) head.push(kindTest(str(r.kind, `${at}.kind`), s, `${at}.kind`));
  if (r.regex !== undefined) head.push(regexTest(str(r.regex, `${at}.regex`), `${at}.regex`));
  if (r.nthChild !== undefined) head.push(nthChild(r.nthChild, s, `${at}.nthChild`));
  if (r.all !== undefined) head.push(allOf(list(r.all, `${at}.all`).map((x, i) => compileRule(x, s, `${at}.all[${i}]`))));
  if (r.any !== undefined) head.push(anyOf(list(r.any, `${at}.any`).map((x, i) => compileRule(x, s, `${at}.any[${i}]`))));
  const excluded = r.not === undefined || s.loose ? null : compileRule(r.not, s, `${at}.not`);
  if (r.matches !== undefined) {
    const id = str(r.matches, `${at}.matches`);
    s.refs.push(id);
    // Utilities can refer to one declared later. Read the hint only after all utilities
    // are compiled and same-node cycles have been rejected.
    if (s.loose) tail.push((t, n, env, now) => looseUtil(id, s)(t, n, env, now));
    else tail.push(Object.defineProperty((t: SourceTree, n: number, env: Env, now: Clock) => s.utils.get(id)!(t, n, env, now),
      "kinds", { get: () => s.utils.get(id)?.kinds }));
  }
  if (r.scope !== undefined) tail.push(scopeTest(str(r.scope, `${at}.scope`), `${at}.scope`));
  for (const key of ["inside", "has", "precedes", "follows"] as const) {
    if (r[key] !== undefined) tail.push(relation(key, r[key], s, `${at}.${key}`));
  }
  if (s.loose && !head.length && !tail.length) return (_t, _n, env) => env;   // only a `not`
  if (!head.length && !tail.length && !excluded) throw new Error(`${at}: a rule needs at least one matcher`);
  if (!excluded) return joined([...head, ...tail]);
  const [before, after] = [joined(head), joined(tail)];
  return Object.defineProperty((t: SourceTree, n: number, env: Env, now: Clock) => {
    const seen = before(t, n, env, now);
    const found = seen && after(t, n, seen, now);
    return found && !excluded(t, n, seen, now) ? found : null;
  }, "kinds", { get: () => before.kinds });
}

function requiredKey(raw: unknown, utils: Record<string, unknown>, seen = new Set<string>()): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const bare = typeof r.pattern === "string" ? metaVar(r.pattern.trim()) : null;
  if (bare?.name && !bare.multi) return `$${bare.name}`;
  for (const child of (r.all as unknown[] | undefined) ?? []) {
    const key = requiredKey(child, utils, new Set(seen));
    if (key) return key;
  }
  const descendant = requiredKey(r.has, utils, new Set(seen));
  if (descendant) return descendant;
  if (typeof r.matches === "string" && !seen.has(r.matches)) {
    const key = requiredKey(utils[r.matches], utils, new Set([...seen, r.matches]));
    if (key) return key;
  }
  const alternatives = (r.any as unknown[] | undefined)?.map(child => requiredKey(child, utils, new Set(seen)));
  return alternatives?.length && alternatives[0] && alternatives.every(key => key === alternatives[0]) ? alternatives[0] : null;
}

function queryHint(test: Test, raw: unknown, s: Scope): Test {
  const key = requiredKey(raw, s.rawUtils);
  if (!key) return test;
  const variables = new Set<string>(), seen = new Set<string>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    for (const [name, child] of Object.entries(value)) {
      if (name === "pattern" && typeof child === "string") for (const found of child.matchAll(/(\${1,3})([A-Z_][A-Z0-9_]*)/g)) {
        variables.add(`${found[1]!.length === 3 ? "$$$" : "$"}${found[2]}`);
      }
      if (name === "matches" && typeof child === "string" && !seen.has(child)) {
        seen.add(child); visit(s.rawUtils[child]);
      } else visit(child);
    }
  };
  visit(raw);
  test.query = { key, only: variables.size === 1 && variables.has(key) };
  return test;
}

function timedRegex(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  return Object.entries(raw).some(([key, value]) => key === "regex" && typeof value === "string"
    ? regex(value, "query index").repeatsGroup : timedRegex(value));
}

// With a leaf input, same() requires equal text even for a non-leaf candidate.
// Index all nodes of that length; remaining captures retain the original traversal.
function boundNodes(t: SourceTree, env: Env, test: Test): number[] | null {
  const bound = test.query && env[test.query.key];
  if (typeof bound !== "number" || t.children(bound).some((child) => t.isNamed(child))) return null;
  const subject = t.textOf(bound), size = subject.length;
  const { sizes, words } = t.memo(TEXT_INDEX, (): TextIndex => {
    const sizes = new Map<number, number[]>();
    for (let at = 0; at < t.size; at++) {
      const length = t.end[at]! - t.start[at]!, nodes = sizes.get(length);
      if (nodes) nodes.push(at); else sizes.set(length, [at]);
    }
    return { sizes, words: new Map() };
  });
  let index = words.get(size);
  if (!index) {
    index = new Map();
    for (const at of sizes.get(size) ?? []) {
      const word = t.textOf(at), entries = index.get(word) ?? [];
      entries.push(at); index.set(word, entries);
    }
    words.set(size, index);
  }
  return index.get(subject) ?? [];
}

// The nodes under `n` that hold one of these words, in pre-order.
function descendants(t: SourceTree, n: number, words: number[]): number[] {
  const found = new Set<number>();
  for (let i = lowerBound(words, n + 1); i < words.length && words[i]! < t.next[n]!; i++) {
    for (let at = words[i]!; at !== n && !found.has(at); at = t.parent[at]!) found.add(at);
  }
  return [...found].sort((a, b) => a - b);
}

function indexedSiblings(t: SourceTree, n: number, words: number[], forward: boolean): number[] {
  const parent = t.parent[n]! < 0 ? n : t.parent[n]!, possible = new Set<number>();
  const cutoff = siblingFrom(t, n);
  if (cutoff < 0) return [];
  for (const word of words) {
    let at = word;
    while (t.parent[at]! >= 0 && t.parent[at] !== parent) at = t.parent[at]!;
    if (t.parent[at] === parent && (forward ? at > cutoff : at < cutoff)) possible.add(at);
  }
  return [...possible].sort((a, b) => forward ? a - b : b - a);
}

function* possibleSiblings(t: SourceTree, n: number, few: number[], forward: boolean): Generator<number> {
  const cutoff = few.length ? siblingFrom(t, n) : -1;
  if (cutoff < 0) return;
  if (forward) { for (const at of few) if (at > cutoff) yield at; }
  else for (let i = few.length - 1; i >= 0; i--) if (few[i]! < cutoff) yield few[i]!;
}

function joined(tests: Test[]): Test {
  return tests.length === 1 ? tests[0]! : allOf(tests);
}

function allOf(tests: Test[]): Test {
  return Object.defineProperty((t: SourceTree, n: number, env: Env, now: Clock) => {
    let e: Env | null = env;
    for (const test of tests) if (!(e = test(t, n, e, now))) return null;
    return e;
  }, "kinds", { get: () => tests.find(t => t.kinds)?.kinds });
}

function anyOf(tests: Test[]): Test {
  return Object.defineProperty((t: SourceTree, n: number, env: Env, now: Clock) => {
    for (const test of tests) {
      const found = test(t, n, env, now);
      if (found) return found;
    }
    return null;
  }, "kinds", { get: () => tests.every(t => t.kinds) ? [...new Set(tests.flatMap(t => t.kinds!))] : undefined });
}

const SEMANTIC_KINDS: Record<string, Record<Grammar, string[]>> = {
  "@fn": {
    typescript: ["function_declaration", "generator_function_declaration", "function_expression", "generator_function", "arrow_function", "method_definition"],
    tsx: ["function_declaration", "generator_function_declaration", "function_expression", "generator_function", "arrow_function", "method_definition"],
    python: ["function_definition", "lambda"], go: ["function_declaration", "method_declaration", "func_literal"],
    rust: ["function_item", "function_signature_item", "closure_expression"],
  },
  "@call": {
    typescript: ["call_expression", "new_expression"], tsx: ["call_expression", "new_expression"],
    python: ["call"], go: ["call_expression"], rust: ["call_expression", "macro_invocation"],
  },
  "@import": {
    typescript: ["import_statement"], tsx: ["import_statement"],
    python: ["import_statement", "import_from_statement"], go: ["import_declaration", "import_spec"],
    rust: ["use_declaration", "extern_crate_declaration"],
  },
  "@loop": {
    typescript: ["for_statement", "for_in_statement", "while_statement", "do_statement"],
    tsx: ["for_statement", "for_in_statement", "while_statement", "do_statement"],
    python: ["for_statement", "while_statement"], go: ["for_statement"],
    rust: ["for_expression", "while_expression", "loop_expression"],
  },
  "@branch": {
    typescript: ["if_statement", "switch_statement", "ternary_expression"],
    tsx: ["if_statement", "switch_statement", "ternary_expression"],
    python: ["if_statement", "match_statement", "conditional_expression"],
    go: ["if_statement", "expression_switch_statement", "type_switch_statement", "select_statement"],
    rust: ["if_expression", "match_expression"],
  },
  "@class": {
    typescript: ["class_declaration", "abstract_class_declaration", "class"],
    tsx: ["class_declaration", "abstract_class_declaration", "class"],
    python: ["class_definition"], go: ["type_spec"],
    rust: ["struct_item", "enum_item", "trait_item", "impl_item"],
  },
  "@return": {
    typescript: ["return_statement"], tsx: ["return_statement"],
    python: ["return_statement"], go: ["return_statement"], rust: ["return_expression"],
  },
  "@throw": {
    typescript: ["throw_statement"], tsx: ["throw_statement"],
    python: ["raise_statement"], go: ["defer_statement"], rust: ["try_expression"],
  },
};
const SCOPES = new Set<ScopeKind>(["local", "module", "parameter", "unshadowed"]);

function kindTest(kind: string, s: Scope, at: string): Test {
  const lang = languageOf(s.grammar);
  const names = SEMANTIC_KINDS[kind]?.[s.grammar] ?? [kind];
  const ids = names.map((name) => lang.idForNodeType(name, true)).filter((id): id is number => id !== null && id > 0);
  if (!ids.length) throw new Error(`${at}: unknown kind ${kind} in the ${s.grammar} grammar`);
  const [only] = ids, set = new Set(ids);
  return Object.assign(ids.length === 1 ? (t: SourceTree, n: number, env: Env) => (t.kind[n] === only ? env : null)
    : (t: SourceTree, n: number, env: Env) => (set.has(t.kind[n]!) ? env : null), { kinds: ids });
}

function scopeTest(raw: string, at: string): Test {
  if (!SCOPES.has(raw as ScopeKind)) throw new Error(`${at}: unknown scope ${raw}`);
  return (t, n, env) => (identifierScopeOf(new Node(t, n)) === raw ? env : null);
}

// nthChild counts named siblings (comments included), 1-based; ofRule filters them first.
function nthChild(raw: unknown, s: Scope, at: string): Test {
  const spec = typeof raw === "number" ? { position: raw } : record(raw, at);
  const keys = Object.keys(spec).filter((k) => !["position", "reverse", "ofRule"].includes(k));
  if (keys.length || !Number.isInteger(spec.position) || (spec.position as number) < 0
    || (spec.reverse !== undefined && typeof spec.reverse !== "boolean")) throw new Error(`${at}: invalid nthChild`);
  const position = spec.position as number;
  if (s.loose && spec.ofRule !== undefined) return (_t, _n, env) => env;
  const of = spec.ofRule === undefined ? null : compileRule(spec.ofRule, s, `${at}.ofRule`);
  return (t, n, env, now) => {
    const siblings = t.parent[n]! < 0 ? [] : t.children(t.parent[n]!).filter((c) => t.isNamed(c) && (!of || of(t, c, env, now)));
    if (spec.reverse) siblings.reverse();
    const i = siblings.indexOf(n);
    if (i < 0 || i + 1 !== position) return null;
    return of ? of(t, n, env, now) : env;
  };
}

function relation(key: "inside" | "has" | "precedes" | "follows", raw: unknown, s: Scope, at: string): Test {
  const r = record(raw, at);
  const relational = key === "inside" || key === "has";
  if (r.field !== undefined && !relational) throw new Error(`${at}: field is only supported in has and inside`);
  const rawInner = Object.fromEntries(Object.entries(r).filter(([k]) => k !== "field" && k !== "stopBy"));
  const inner = compileRule(rawInner, s, at);
  if (key !== "inside") queryHint(inner, rawInner, s);
  const field = r.field === undefined ? null : fieldId(str(r.field, `${at}.field`), s, `${at}.field`);
  const stop: Stop = r.stopBy === undefined || r.stopBy === "neighbor" ? "neighbor" : r.stopBy === "end" ? "end"
    : compileRule(r.stopBy, s.loose ? s.twin! : s, `${at}.stopBy`);
  const stops: Stops = (t, n, now) => typeof stop === "function" && stop(t, n, {}, now) !== null;
  const free = key === "has" && stop !== "neighbor" ? freeVariables([rawInner, r.stopBy]) : null;
  // A loose rule answers for the node alone, so its own relations need no second index.
  const possible = possibleNodes(s.loose ? () => inner : () => compileRule(rawInner, looseScope(s), at), () => bounded(rawInner, s));
  const search: Search = { inner, stop, stops, s, possible };
  if (key === "has") return free === null ? has(search, field) : once(has(search, field), free);
  if (key === "inside") return inside(inner, field, stop, stops);
  return sibling(search, key === "precedes");
}

// The loose form of a rule is the rule without its metavariables, without `not` and without a list
// inside a pattern: it reads no bindings and holds at every node where the rule can hold, whatever
// was bound before. So one pass over the file finds the only nodes that a relation must ask, for all
// the candidates that ask. `follows: { stopBy: end, matches: … }` under `inside: { stopBy: end }` asks
// each statement before each enclosing block; in a minified bundle of 3 MB that ran for minutes.
// The pass starts only after the direct search has read as many nodes as the file has: a rule that
// asks a few times never pays for it. A timed regex keeps the direct search (compilePattern).
// What a relation looks for (`inner`), where its walk ends, and the nodes that can match.
interface Search { inner: Test; stop: Stop; stops: Stops; s: Scope; possible: Possible }
const FEW = 8;   // a list this short is read as it is
interface Possible { spend(t: SourceTree, nodes: number): void; within(t: SourceTree, n: number, now: Clock): Uint32Array | null; children(t: SourceTree, parent: number, now: Clock): number[] | null }

function looseScope(s: Scope): Scope {
  return s.twin ??= { ...s, utils: new Map(), refs: [], vars: new Set(), leaves: new Map(), loose: true, twin: s };
}

function looseUtil(id: string, s: Scope): Test {
  let test = s.utils.get(id);
  if (!test) s.utils.set(id, test = compileRule(s.rawUtils[id], s, `utils.${id}`));
  return test;
}

// A list asks every node of the file, also those that the direct search never reaches, and there a
// utility that reaches itself through a walk can cost without limit. Such a rule keeps the direct
// search. A utility that only steps from a node to its own children ends with the tree.
const RELATIONS = new Set(["has", "inside", "precedes", "follows"]);
function bounded(raw: unknown, s: Scope): boolean {
  const facts = new Map<string, { uses: Set<string>; walks: boolean }>();
  const read = (value: unknown, into: { uses: Set<string>; walks: boolean }): void => {
    if (value === null || typeof value !== "object") return;
    for (const [key, part] of Object.entries(value)) {
      if (key === "matches" && typeof part === "string" && Object.hasOwn(s.rawUtils, part)) into.uses.add(part);
      const stop = RELATIONS.has(key) ? (part as { stopBy?: unknown } | null)?.stopBy ?? "neighbor" : null;
      if (stop !== null && (key !== "has" || stop !== "neighbor")) into.walks = true;
      read(part, into);
    }
  };
  const reached = (from: Iterable<string>): Set<string> => {
    const all = new Set(from);
    for (const id of all) {
      let fact = facts.get(id);
      if (!fact) { facts.set(id, fact = { uses: new Set(), walks: false }); read(s.rawUtils[id], fact); }
      for (const next of fact.uses) all.add(next);
    }
    return all;
  };
  const first = { uses: new Set<string>(), walks: false };
  read(raw, first);
  return ![...reached(first.uses)].some((id) => {
    const own = reached(facts.get(id)!.uses);
    return own.has(id) && [...own].some((other) => facts.get(other)!.walks && reached(facts.get(other)!.uses).has(id));
  });
}

// A tree too deep for the stack in a place that the direct search does not reach is no error either.
function listed<T>(seen: { off: boolean }, make: () => T): T | null {
  try { return make(); }
  catch (e) {
    if (!(e instanceof RangeError)) throw e;
    seen.off = true;
    return null;
  }
}

function possibleNodes(compiled: () => Test, usable: () => boolean): Possible {
  let loose: Test | null = null, may: boolean | null = null;
  const owner = {};
  const state = (t: SourceTree) => t.memo(owner, () => ({ spent: 0, off: false, all: null as Uint32Array | null, children: new Map<number, number[] | null>() }));
  const holds = (t: SourceTree, n: number, now: Clock) => (loose ??= compiled())(t, n, EMPTY_ENV, now) !== null;
  const ready = (t: SourceTree, seen: ReturnType<typeof state>): boolean => !seen.off && seen.spent > t.size && (may ??= usable());
  const pass = (t: SourceTree, now: Clock): Uint32Array => {
    const found: number[] = [];
    for (let at = 0; at < t.size; at++) if (holds(t, at, now)) found.push(at);
    return Uint32Array.from(found);
  };
  return {
    spend(t, nodes) { state(t).spent += nodes; },
    within(t, n, now) {
      const seen = state(t);
      const all = seen.all ??= ready(t, seen) ? listed(seen, () => pass(t, now)) : null;
      return all === null ? null : all.subarray(lowerBound(all, n + 1), lowerBound(all, t.next[n]!));
    },
    children(t, parent, now) {
      const seen = state(t);
      if (!ready(t, seen)) return null;
      let found = seen.children.get(parent);
      if (found === undefined) seen.children.set(parent, found = listed(seen, () => t.children(parent).filter((child) => holds(t, child, now))));
      return found;
    },
  };
}

// A rule that reads no metavariable gives `has` to the end of a node one answer for that node,
// whoever asks. `inside: { kind: program, stopBy: end, has: … }` asks the same question of the
// program from every candidate; without this, a 68,000-line bundle scans its whole tree once per
// call expression and one rule runs for minutes.
// The same holds when the rule binds metavariables that are still free where it runs: the answer,
// with the bindings it adds, depends on the node alone. A candidate that already carries one of them
// is asked directly. A utility, a scope or a `$$$` list is not analyzed here and is never remembered.
// A stopBy rule is tested without bindings, so the answer up to it depends on the node alone too: five
// thousand awaits in one loop ask its body once whether it returns, not five thousand times.
function freeVariables(raw: unknown): string[] | null {
  const source = JSON.stringify(raw);
  if (/"(?:matches|scope)"\s*:/.test(source) || source.includes("$$$")) return null;
  return [...new Set([...source.matchAll(/\$\$?([A-Z][A-Z0-9_]*)/g)].map((m) => `$${m[1]}`))];
}

function once(test: Test, variables: string[]): Test {
  const owner = {};
  return (t, n, env, now) => {
    if (variables.some((name) => env[name] !== undefined)) return test(t, n, env, now);
    const answers = t.memo(owner, () => new Map<number, Env | null>());   // the bindings the test adds at a node, or null
    let added = answers.get(n);
    if (added === undefined) {
      const found = test(t, n, env, now);
      added = found === null ? null : Object.fromEntries(variables.flatMap((name) => found[name] === undefined ? [] : [[name, found[name]!]]));
      answers.set(n, added);
    }
    return added === null ? null : { ...env, ...added };
  };
}

function inside(inner: Test, field: number | null, stop: Stop, stops: Stops): Test {
  return (t, n, env, now) => {
    let last = n;
    for (let a = t.parent[n]!; a >= 0; a = t.parent[a]!) {
      const expected = last;
      last = a;
      const found = field !== null && t.fieldChild(a, field) !== expected ? null : inner(t, a, env, now);
      if (found || stop === "neighbor" || stops(t, a, now)) return found;
    }
    return null;
  };
}

// precedes (forward) and follows.
function sibling({ inner, stop, stops, s, possible }: Search, forward: boolean): Test {
  return (t, n, env, now) => {
    const parent = t.parent[n]!;
    if (stop === "neighbor") {
      if (parent < 0) return null;
      if (forward) return t.next[n]! < t.next[parent]! ? inner(t, t.next[n]!, env, now) : null;
      const before = previousSibling(t, n);
      return before < 0 ? null : inner(t, before, env, now);
    }
    const indexed = s.indexed && stop === "end";
    const few = indexed ? possible.children(t, parent < 0 ? n : parent, now) : null;
    const words = indexed && !(few && few.length <= FEW) ? boundNodes(t, env, inner) : null;
    if (words) possible.spend(t, words.length);
    const siblings = few && !(words && words.length < few.length) ? possibleSiblings(t, n, few, forward)
      : words ? indexedSiblings(t, n, words, forward) : siblingsPast(t, n, forward);
    for (const sib of siblings) {
      if (!few) possible.spend(t, 1);
      const found = inner(t, sib, env, now);
      if (found || stops(t, sib, now)) return found;
    }
    return null;
  };
}

function has(search: Search, field: number | null): Test {
  const { inner, stop, stops } = search;
  const children = (t: SourceTree, n: number, env: Env, now: Clock): Env | null => {
    for (let at = n + 1, end = t.next[n]!; at < end; at = t.next[at]!) {
      const found = inner(t, at, env, now);
      if (found) return found;
    }
    return null;
  };
  if (field !== null) {
    const below = belowAll(search);
    return (t, n, env, now) => {
      const child = t.fieldChild(n, field);
      if (child < 0) return null;
      const direct = inner(t, child, env, now);
      if (direct || stop === "neighbor") return direct;
      if (stop === "end") return below(t, child, env, now);
      return stops(t, child, now) ? null : children(t, child, env, now);
    };
  }
  return stop === "neighbor" ? children : stop === "end" ? belowAll(search) : belowUntil(search);
}

// The nodes under `n` that can match, by their form or by the word already bound: the shorter list.
// null: the direct search has not cost enough yet.
function candidates({ inner, s, possible }: Search, t: SourceTree, n: number, env: Env, now: Clock): ArrayLike<number> & Iterable<number> | null {
  const few = s.indexed ? possible.within(t, n, now) : null;
  const words = few && few.length > FEW ? boundNodes(t, env, inner) : null;
  if (!words) return few;
  const from = lowerBound(words, n + 1), to = lowerBound(words, t.next[n]!);
  return to - from < few!.length ? descendants(t, n, words.slice(from, to)) : few;
}

// `has` to the end: every node under this one.
function belowAll(search: Search): Test {
  const { inner, possible } = search;
  return (t, n, env, now) => {
    const few = candidates(search, t, n, env, now);
    if (few) {
      for (const at of few) {
        const found = inner(t, at, env, now);
        if (found) return found;
      }
      return null;
    }
    const end = t.next[n]!;
    for (let at = n + 1; at < end; at++) {
      const found = inner(t, at, env, now);
      if (found) return possible.spend(t, at - n), found;
    }
    possible.spend(t, end - n);
    return null;
  };
}

// `has` up to a rule: nothing under a node where that rule holds.
function belowUntil(search: Search): Test {
  const { inner, s } = search, direct = directUntil(search), owner = {};
  return (t, n, env, now) => {
    const words = s.indexed ? boundNodes(t, env, inner) : null;
    if (!words) return direct(t, n, env, now);
    const key = inner.query!.key, subject = t.textOf(env[key] as number);
    const memo = t.memo(owner, () => new Map<number, Map<string, number>>());
    let saved = memo.get(n);
    if (inner.query!.only && saved?.has(subject)) {
      const captured = saved.get(subject)!;
      return captured >= 0 ? { ...env, [key]: captured } : null;
    }
    const found = amongReachable(search, descendants(t, n, words), t, n, env, now);
    if (inner.query!.only) {
      if (!saved) memo.set(n, saved = new Map());
      saved.set(subject, found ? found[key] as number : -1);
    }
    return found;
  };
}

function directUntil(search: Search): Test {
  const { inner, stops, possible } = search;
  return (t, n, env, now) => {
    const few = candidates(search, t, n, env, now);
    if (few) return amongReachable(search, few, t, n, env, now);
    let read = 0;
    for (let at = n + 1, end = t.next[n]!; at < end;) {
      read++;
      const found = inner(t, at, env, now);
      if (found) return possible.spend(t, read), found;
      at = stops(t, at, now) ? t.next[at]! : at + 1;
    }
    possible.spend(t, read);
    return null;
  };
}

function amongReachable({ inner, stops }: Search, few: Iterable<number>, ...[t, n, env, now]: Parameters<Test>): Env | null {
  let open = 0;   // the nodes before this position are under a node where stopBy holds
  const clear = new Set<number>();   // it does not hold here, nor at a node between this one and `n`
  for (const at of few) {
    if (at < open) continue;
    for (let up = t.parent[at]!; up !== n && at >= open && !clear.has(up); up = t.parent[up]!) {
      if (stops(t, up, now)) open = t.next[up]!;
      else clear.add(up);
    }
    const found = at < open ? null : inner(t, at, env, now);
    if (found) return found;
  }
  return null;
}

// ast-grep's next_all/prev_all: the siblings past the parent's first child that ends after this node
// starts (for the root, past its own first child), nearest first. One at a time: a file can have
// thousands of statements, and a rule usually stops at the first.
function* siblingsPast(t: SourceTree, n: number, forward: boolean): Generator<number> {
  let at = siblingFrom(t, n);
  if (at < 0) return;
  const stop = t.next[t.parent[at]!]!;
  if (forward) while ((at = t.next[at]!) < stop) yield at;
  else while ((at = previousSibling(t, at)) >= 0) yield at;
}

// No child before the node ends after the start of the node, so the search begins at the node.
function siblingFrom(t: SourceTree, n: number): number {
  const root = t.parent[n]! < 0, stop = t.next[root ? n : t.parent[n]!]!;
  let at = root ? n + 1 : n;
  while (at < stop && t.end[at]! <= t.start[n]!) at = t.next[at]!;
  return at < stop ? at : -1;
}

// The node before this one in pre-order is the last leaf of the sibling before it, or the parent.
function previousSibling(t: SourceTree, n: number): number {
  const parent = t.parent[n]!;
  let at = n - 1;
  if (at <= parent) return -1;
  while (t.parent[at] !== parent) at = t.parent[at]!;
  return at;
}

function fieldId(name: string, s: Scope, at: string): number {
  const id = languageOf(s.grammar).fieldIdForName(name);
  if (!id) throw new Error(`${at}: unknown field ${name} in the ${s.grammar} grammar`);
  return id;
}

// Leading `(?i)`/`(?s)` become flags and `.` excludes only \n, as in Rust. What Rust's linear regex
// rejects (lookaround, backreferences, a `{` that is no counted repetition) and what JS would read
// differently (nested classes, set operations, other escapes) is an error, never a different match.
function regex(src: string, at: string): { re: RegExp; repeatsGroup: boolean } {
  const { source, flags, repeatsGroup, groups } = translate(src, at);
  if (repeatsGroup && groups > MAX_GROUPS) {
    throw new Error(`${at}: a regex with a repeated group can have at most ${MAX_GROUPS} groups, ${src} has ${groups}`);
  }
  return { re: compiledRegex(source, flags, src, at), repeatsGroup };
}

function compiledRegex(source: string, flags: string, src: string, at: string): RegExp {
  try {
    return new RegExp(source, flags);
  } catch {
    throw new Error(`${at}: invalid regex ${src}`);
  }
}

// Rust's syntax as the JS source and flags that read it the same, with what O27 needs to know.
function translate(src: string, at: string): { source: string; flags: string; repeatsGroup: boolean; groups: number } {
  const lead = /^\(\?([is]+)\)/.exec(src);
  const flags = lead?.[1] ?? "";
  const body = src.slice(lead?.[0].length ?? 0);
  let out = "";
  let inClass = false;
  let repeatsGroup = false;
  let groups = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    const rest = body.slice(i);
    if (c === "\\") {
      const escape = SAME_ESCAPE.exec(rest.slice(1))?.[0];
      if (!escape) throw new Error(`${at}: unsupported escape in ${src} (backreferences are not supported)`);
      out += c + escape;
      i += escape.length;
    } else if (inClass) {
      if (c === "[" || /^(&&|--|~~)/.test(rest)) throw new Error(`${at}: nested classes and set operations are not supported in ${src}`);
      inClass = c !== "]";
      out += c;
    } else if (c === "[") {
      const open = /^\[\^?\]?/.exec(rest)![0];   // a leading ] is literal in Rust and an empty class in JS
      out += open.endsWith("]") ? `${open.slice(0, -1)}\\]` : open;
      i += open.length - 1;
      inClass = true;
    } else if (/^\(\?(=|!|<=|<!)/.test(rest)) {
      throw new Error(`${at}: lookaround is not supported in ${src}`);
    } else if (c === "{" && !/^\{\d+(,\d*)?\}/.test(rest)) {
      throw new Error(`${at}: a literal { must be escaped in ${src}`);
    } else {
      repeatsGroup ||= /^\)[*+{]/.test(rest);
      groups += c === "(" ? 1 : 0;
      out += c !== "." ? c : flags.includes("s") ? "[^]" : "[^\\n]";
    }
  }
  return { source: out, flags: flags.replace("s", ""), repeatsGroup, groups };
}

// Only a regex with a repeated group can give up (SLOW_MS), and only its "no match" is in doubt.
// A regex over a node's text has one answer for that node. `inside: { stopBy: end, regex }` asks it of
// the same enclosing function or call from every node within; a bundle wrapped in one 1.9 MB call ran
// the expression over that text once per candidate. A short text is cheaper to test than to remember.
const REMEMBER_FROM = 2048;

function regexTest(src: string, at: string): Test {
  const { re, repeatsGroup } = regex(src, at);
  const owner = {};
  const matches = (t: SourceTree, n: number, now: Clock): boolean => {
    const subject = t.textOf(n);
    if (!repeatsGroup) return re.test(subject);
    const start = now(), matched = re.test(subject);
    if (!matched && (subject.length > LONG || now() - start > SLOW_MS)) throw new GaveUp(n);
    return matched;
  };
  return (t, n, env, now) => {
    if (t.end[n]! - t.start[n]! < REMEMBER_FROM) return matches(t, n, now) ? env : null;
    const answers = t.memo(owner, () => new Map<number, boolean>());
    let matched = answers.get(n);
    if (matched === undefined) answers.set(n, matched = matches(t, n, now));
    return matched ? env : null;
  };
}

function compilePatternText(src: string, s: Scope, at: string): Test {
  const { root } = parse(grammarPath(s.grammar), src), t = root.tree.walked();
  let goal: PNode;
  try {
    const children = t.children(0);
    if (!children.length) throw new Error(`${at}: empty pattern`);
    if (children.length > 1) throw new Error(`${at}: the pattern ${src} has more than one node`);
    if (root.hasError) throw new Error(`${at}: the pattern ${src} does not parse in the ${s.grammar} grammar`);
    let n = 0;
    for (let only = children; only.length === 1; only = t.children(n)) n = only[0]!;
    goal = toPattern(t, n, s);
    s.leaves.set(src, namedLeaves(goal));
  } finally { t.delete(); }
  if ("var" in goal && goal.var.multi) throw new Error(`${at}: a pattern cannot be only ${src}`);
  if (s.loose && src.includes("$$$") && !("var" in goal)) {   // a list looks ahead with the bindings it has
    const { kind } = goal;
    return Object.assign((t: SourceTree, cand: number, env: Env) => (t.kind[cand] === kind ? env : null), { kinds: [kind] });
  }
  return Object.assign((t: SourceTree, cand: number, env: Env) => {
    if (!("var" in goal) && goal.kind !== t.kind[cand]) return null;
    if ("var" in goal && goal.var.named && !t.isNamed(cand)) return null;
    const agg = { env };
    const ok = "var" in goal ? bindVar(t, goal.var, cand, agg) : matchNode(t, goal, cand, agg) === "both";
    return ok ? agg.env : null;
  }, { kinds: "var" in goal ? undefined : [goal.kind] });
}

function namedLeaves(goal: PNode): string[] {
  if ("var" in goal) return [];
  if ("leaf" in goal) return goal.named ? [goal.leaf] : [];
  return [...new Set(goal.children.flatMap(namedLeaves))];
}

function toPattern(t: SourceTree, n: number, s: Scope): PNode {
  const v = metaVar(t.textOf(n));
  if (v) {
    if (v.name) s.vars.add(v.name);
    return { var: s.loose ? { ...v, name: null } : v };
  }
  const kind = t.kind[n]!, children = t.children(n);
  if (!children.length) return { leaf: t.textOf(n), named: t.isNamed(n), kind };
  return { kind, children: children.map((c) => toPattern(t, c, s)) };
}

// $A (named node), $$A (any node), $_ (ignored), $$$ and $$$A (a list); names are [A-Z_][A-Z0-9_]*.
function metaVar(t: string): MetaVar | null {
  const m = /^(\$\$\$|\$\$|\$)([A-Z_][A-Z0-9_]*)?$/.exec(t);
  if (!m || (m[1] !== "$$$" && m[2] === undefined)) return null;
  const name = m[2] === undefined || m[2].startsWith("_") ? null : m[2];
  return { name, multi: m[1] === "$$$", named: m[1] === "$" };
}

type Agg = { env: Env };
type One = "both" | "skip" | "no";   // MatchedBoth, SkipCandidate, NoMatch

function matchNode(t: SourceTree, goal: PNode, cand: number, agg: Agg): One {
  if ("var" in goal) return t.isExtra(cand) ? "skip" : bindVar(t, goal.var, cand, agg) ? "both" : "no";
  const kindOk = goal.kind === t.kind[cand];
  if ("leaf" in goal) {
    if (kindOk && (!goal.named || goal.leaf === t.textOf(cand))) return "both";
    return t.isExtra(cand) || !t.isNamed(cand) ? "skip" : "no";
  }
  return kindOk && matchChildren(t, goal.children, t.children(cand), agg) ? "both" : "no";
}

function matchChildren(t: SourceTree, goals: PNode[], cands: number[], agg: Agg): boolean {
  const at = { g: 0, c: 0 };
  if (!cands.length) return false;
  for (;;) {
    const ellipsis = matchEllipsis(t, goals, cands, at, agg);
    if (ellipsis === "fail") return false;
    if (ellipsis === "done") return true;
    if (ellipsis === "next") continue;
    if (!matchOne(t, goals, cands, at, agg)) return false;
    if (at.g < goals.length) {
      at.g++;
      at.c++;
    }
    if (at.g >= goals.length) return true;   // smart strictness skips any trailing candidates
    if (at.c >= cands.length) return false;
  }
}

function ellipsisOf(goal: PNode | undefined): MetaVar | null {
  return goal && "var" in goal && goal.var.multi ? goal.var : null;
}

function trivial(goal: PNode | undefined): boolean {
  return goal !== undefined && "leaf" in goal && !goal.named;
}

function matchEllipsis(t: SourceTree, goals: PNode[], cands: number[], at: { g: number; c: number }, agg: Agg): "fail" | "done" | "next" | "on" {
  if (at.g >= goals.length) return "done";
  const v = ellipsisOf(goals[at.g]);
  if (!v) return "on";
  const matched: number[] = [];
  at.g++;
  let skipped = 0;
  while (trivial(goals[at.g])) {
    at.g++;
    skipped++;
  }
  if (at.g >= goals.length) {
    matched.push(...cands.slice(at.c));
    at.c = cands.length;
    return bindList(t, v, matched, skipped, agg) ? "done" : "fail";
  }
  if (ellipsisOf(goals[at.g])) {
    matched.push(cands[at.c++]!);
    return at.c < cands.length && bindList(t, v, matched, skipped, agg) ? "next" : "fail";
  }
  for (;;) {
    if (matchNode(t, goals[at.g]!, cands[at.c]!, { env: agg.env }) === "both") return bindList(t, v, matched, skipped, agg) ? "on" : "fail";
    matched.push(cands[at.c++]!);
    if (at.c >= cands.length) return "fail";
  }
}

function matchOne(t: SourceTree, goals: PNode[], cands: number[], at: { g: number; c: number }, agg: Agg): boolean {
  for (;;) {
    if (at.c >= cands.length) {
      while (ellipsisOf(goals[at.g])) at.g++;
      return at.g >= goals.length;
    }
    const one = matchNode(t, goals[at.g]!, cands[at.c]!, agg);
    if (one === "both") return true;
    if (one === "no") return false;
    at.c++;
  }
}

function bindVar(t: SourceTree, v: MetaVar, cand: number, agg: Agg): boolean {
  if (v.named && !v.multi && !t.isNamed(cand)) return false;
  if (!v.name) return true;
  return v.multi ? bindList(t, v, [cand], 0, agg) : bind(t, `$${v.name}`, cand, agg);
}

// A list drops the anonymous tokens that closed it (`)`, `]`) when they were skipped in the goal.
function bindList(t: SourceTree, v: MetaVar, matched: number[], skipped: number, agg: Agg): boolean {
  if (!v.name) return true;
  const list = matched.slice(0, Math.max(0, matched.length - skipped));
  const key = `$$$${v.name}`;
  const prev = agg.env[key] as readonly number[] | undefined;
  if (prev) {
    const [a, b] = [prev.filter((n) => t.isNamed(n)), list.filter((n) => t.isNamed(n))];
    if (a.length !== b.length || a.some((n, i) => !same(t, n, b[i]!))) return false;
  }
  agg.env = { ...agg.env, [key]: list };
  return true;
}

// A consistent rebinding moves the metavariable to the newer node, as ast-grep's env does.
function bind(t: SourceTree, key: string, cand: number, agg: Agg): boolean {
  const prev = agg.env[key] as number | undefined;
  if (prev !== undefined && !same(t, prev, cand)) return false;
  agg.env = { ...agg.env, [key]: cand };
  return true;
}

// A repeated metavariable matches the same code: same node, or same text for a node without named
// children, or same kind with matching children.
function same(t: SourceTree, a: number, b: number): boolean {
  if (a === b) return true;
  const [left, right] = [t.children(a), t.children(b)];
  if (!left.some((c) => t.isNamed(c)) || !right.some((c) => t.isNamed(c))) return t.textOf(a) === t.textOf(b);
  return t.kind[a] === t.kind[b] && left.length === right.length && left.every((c, i) => same(t, c, right[i]!));
}

function cycles(utils: Record<string, unknown>, id: string): void {
  // Composite keys recurse on the same node, and so does nthChild.ofRule (the node is among its own
  // siblings); has/inside/… always move.
  const deps = (raw: unknown): string[] => {
    const r = raw as Record<string, unknown>;
    const nth = r.nthChild as { ofRule?: unknown } | undefined;
    const nested = [...((r.all as unknown[]) ?? []), ...((r.any as unknown[]) ?? []), ...(r.not ? [r.not] : []), ...(nth?.ofRule ? [nth.ofRule] : [])];
    return [...(typeof r.matches === "string" ? [r.matches] : []), ...nested.flatMap(deps)];
  };
  const done = new Set<string>();
  const visit = (name: string, path: string[]): void => {
    if (path.includes(name)) throw new Error(`${id}: util ${name} refers to itself through ${path.join(" > ")}`);
    if (done.has(name) || !(name in utils)) return;
    for (const d of deps(utils[name])) visit(d, [...path, name]);
    done.add(name);
  };
  for (const name of Object.keys(utils)) visit(name, []);
}

function record(v: unknown, at: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${at}: expected an object`);
  return v as Record<string, unknown>;
}

function list(v: unknown, at: string): unknown[] {
  if (!Array.isArray(v)) throw new Error(`${at}: expected an array`);
  return v;
}

function str(v: unknown, at: string): string {
  if (typeof v !== "string") throw new Error(`${at}: expected a string`);
  return v;
}
