/// <reference path="../vendor/web-tree-sitter/web-tree-sitter.d.ts" />
// The core tree-sitter boundary: parse, syntax errors in a window, and the facts the
// metric and import primitives measure. The shell supplies an initialized parser and grammar loader.
import type { Language, Node as RuntimeNode, Parser, Tree, TreeCursor } from "web-tree-sitter";
import type { CodeImport, Grammar, ScopeKind } from "./types.ts";
import { commentKinds, grammarOf } from "./languages.ts";
import { RUST_FUNCTIONS, rustFunctions, rustImports, rustNestings, rustSymbol } from "./rust-facts.ts";
import { isGuardClause, languageClasses, languageFunctions, languageImports, languageNestings, languageSymbol, OTHER_CLASSES, OTHER_FUNCTIONS } from "./language-facts.ts";
export { grammarOf } from "./languages.ts";

// The vendored d.ts declares the ambient module "web-tree-sitter". Initialization and runtime
// loading belong to assets.ts; no core module imports the vendored executable.
declare global { interface EmscriptenModule { wasmBinary: Uint8Array } }
type ParserRuntime = Pick<typeof import("web-tree-sitter"), "Parser" | "Language">;
let wts: ParserRuntime | null = null;

export interface Parsed { rel: string; text: string; root: Node }

// The runtime functions one walk over a tree needs, as its WASM module exports them. The cursor of the
// runtime copies its state in and out of WASM memory around each call; a loop that owns the only
// cursor leaves the state where it is, and a node then costs a fraction of the time.
type Call = (tree: number) => number;
export interface TreeCalls {
  _ts_tree_root_node_wasm: Call; _ts_node_descendant_count_wasm: Call; _ts_tree_cursor_new_wasm: Call; _ts_tree_cursor_delete_wasm: Call;
  _ts_tree_cursor_goto_first_child_wasm: Call; _ts_tree_cursor_goto_next_sibling_wasm: Call; _ts_tree_cursor_goto_parent_wasm: Call;
  _ts_tree_cursor_current_node_type_id_wasm: Call; _ts_tree_cursor_current_field_id_wasm: Call;
  _ts_tree_cursor_start_index_wasm: Call; _ts_tree_cursor_end_index_wasm: Call;
}

let grammarBytes: ((g: Grammar) => Uint8Array) | null = null;
let calls: TreeCalls | null = null;
const parsers = new Map<Grammar, Parser>();

// `exports` are those of the module that `runtime` runs on; without them the last ones stay.
export function setGrammars(runtime: ParserRuntime, load: (g: Grammar) => Uint8Array, exports: TreeCalls | null = calls): void {
  wts = runtime;
  grammarBytes = load;
  calls = exports;
  parsers.clear();
  grammarInfos.clear();
}

// Each grammar is compiled on first use, so a call pays only for the language of its file.
function parserFor(g: Grammar): Parser {
  const cached = parsers.get(g);
  if (cached) return cached;
  if (!grammarBytes || !wts) throw new Error("ts.setGrammars was not called");
  const parser = new wts.Parser();
  parser.setLanguage(wts.Language.loadSync(new WebAssembly.Module(grammarBytes(g))));
  parsers.set(g, parser);
  return parser;
}

function blankOutside(text: string): string {
  return text.replace(/<!--([\s\S]*?)-->|[^\n]/g, (_, body: string | undefined) =>
    body === undefined ? " " : `/*  ${body.replace(/\*\//g, "  ")} */`);
}

export function sfcScript(rel: string, text: string): string {
  if (!/\.(vue|svelte)$/i.test(rel)) return text;
  let out = "", at = 0;
  // An HTML comment is matched first and skipped, so a <script> inside one is not read as code.
  // Inside a real <script> the first </script> ends it, also in a string or a comment: that is how
  // the HTML parser of Vue and Svelte reads the file too.
  for (const m of text.matchAll(/<!--[\s\S]*?(?:-->|$)|<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)(?:<\/script>|$)/gi)) {
    if (m[2] === undefined) continue;
    const start = m.index! + 8 + m[1]!.length;
    const end = start + m[2]!.length;
    out += blankOutside(text.slice(at, start)) + m[2]!;
    at = end;
  }
  return out + blankOutside(text.slice(at));
}

export function parse(rel: string, text: string): Parsed {
  const g = grammarOf(rel);
  if (!g) throw new Error(`${rel}: no grammar for this extension`);
  const source = sfcScript(rel, text);
  const tree = parserFor(g).parse(source);
  if (!tree) throw new Error(`${rel}: parse returned no tree`);
  return { rel, text: source, root: new Node(new SourceTree(tree, g, source), 0) };
}

const ERROR_KIND = 65535;
interface GrammarInfo { language: Language; types: (string | undefined)[]; named: Uint8Array; fields: Map<string, number>; kinds: Map<string, number[]>; extras: Set<number> }
const grammarInfos = new Map<Grammar, GrammarInfo>();

function grammarInfo(g: Grammar): GrammarInfo {
  let info = grammarInfos.get(g);
  if (!info) {
    const language = parserFor(g).language;
    if (!language) throw new Error("parserFor returned no language");
    const { types, fields } = language, named = new Uint8Array(types.length), kinds = new Map<string, number[]>();
    for (let id = 0; id < types.length; id++) {
      named[id] = language.nodeTypeIsNamed(id) ? 1 : 0;
      const ids = kinds.get(types[id]!);
      if (ids) ids.push(id); else kinds.set(types[id]!, [id]);
    }
    kinds.set("ERROR", [ERROR_KIND]);
    info = { language, types, named, kinds, fields: new Map(fields.flatMap((name, id) => name && id ? [[name, id] as const] : [])),
      extras: new Set(["comment", "html_comment", "line_comment", "block_comment", "line_continuation"].flatMap((name) => kinds.get(name) ?? [])) };
    grammarInfos.set(g, info);
  }
  return info;
}

export function languageOf(g: Grammar): Language {
  return grammarInfo(g).language;
}

function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  return starts;
}

function rowAt(starts: number[], index: number): number {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (starts[mid]! <= index) lo = mid; else hi = mid - 1;
  }
  return lo;
}

const NO_NODES = new Uint32Array(0);

// A parsed file as columns of numbers. A node is its position in the pre-order of the tree, so its
// parent comes before it and its descendants are the positions up to next[node]. One walk copies the
// tree out of WASM memory: 19 bytes for each node, and no later question about a node crosses the
// boundary. The walk waits until something asks: most files of most rule sets need only the parser.
export class SourceTree {
  size = 0;
  kind = new Uint16Array(0);
  field = new Uint8Array(0);
  start = NO_NODES;
  end = NO_NODES;
  next = NO_NODES;
  parent = new Int32Array(0);
  readonly info: GrammarInfo;
  private sorted: { nodes: Uint32Array; from: Uint32Array } | null = null;
  private lines: number[] | null = null;
  private readonly memos = new Map<object, unknown>();

  constructor(private runtime: Tree | null, readonly grammar: Grammar, readonly text: string) {
    this.info = grammarInfo(grammar);
  }

  // The tree in WASM memory. A walked tree answers without it.
  get native(): Tree {
    if (!this.runtime) throw new Error("the syntax tree was deleted");
    return this.runtime;
  }

  get alive(): boolean {
    return this.runtime !== null;
  }

  delete(): void {
    this.runtime?.delete();
    this.runtime = null;
  }

  walked(): this {
    if (this.size === 0) this.walk();
    return this;
  }

  private walk(): void {
    if (!calls) throw new Error("ts.setGrammars got no tree calls");
    const { _ts_tree_cursor_goto_first_child_wasm: child, _ts_tree_cursor_goto_next_sibling_wasm: sibling, _ts_tree_cursor_goto_parent_wasm: up,
      _ts_tree_cursor_current_node_type_id_wasm: kindOf, _ts_tree_cursor_current_field_id_wasm: fieldOf,
      _ts_tree_cursor_start_index_wasm: startOf, _ts_tree_cursor_end_index_wasm: endOf } = calls;
    const tree = (this.native as unknown as { 0: number })[0];
    calls._ts_tree_root_node_wasm(tree);
    const size = calls._ts_node_descendant_count_wasm(tree);
    const kind = new Uint16Array(size), field = new Uint8Array(size), parent = new Int32Array(size);
    const start = new Uint32Array(size), end = new Uint32Array(size), next = new Uint32Array(size);
    calls._ts_tree_root_node_wasm(tree);
    calls._ts_tree_cursor_new_wasm(tree);
    let count = 0, at = -1;
    do {
      kind[count] = kindOf(tree);
      field[count] = fieldOf(tree);
      start[count] = startOf(tree);
      end[count] = endOf(tree);
      parent[count] = at;
      at = count++;
      if (child(tree) === 1) continue;
      while (at >= 0) {
        next[at] = count;
        at = parent[at]!;
        if (at < 0 || sibling(tree) === 1) break;
        up(tree);
      }
    } while (at >= 0);
    calls._ts_tree_cursor_delete_wasm(tree);
    if (count !== size) throw new Error(`the walk read ${count} of ${size} nodes`);
    Object.assign(this, { size, kind, field, start, end, next, parent });
  }

  // The line starts, for the row of an index.
  get starts(): number[] {
    return this.lines ??= lineStartsOf(this.text);
  }

  row(index: number): number {
    return rowAt(this.starts, index);
  }

  type(node: number): string {
    return this.info.types[this.kind[node]!] ?? "ERROR";
  }

  isNamed(node: number): boolean {
    return this.info.named[this.kind[node]!] === 1;
  }

  textOf(node: number): string {
    return this.text.slice(this.start[node], this.end[node]);
  }

  // Every node of one kind, in pre-order.
  ofKind(kind: number): Uint32Array {
    if (!this.sorted) {
      // A counting sort of the nodes by kind; ERROR takes the slot after the last kind.
      const last = this.info.types.length, from = new Uint32Array(last + 2), nodes = new Uint32Array(this.size), column = this.kind;
      for (let at = 0; at < column.length; at++) from[Math.min(column[at]!, last) + 1]!++;
      for (let slot = 1; slot < from.length; slot++) from[slot]! += from[slot - 1]!;
      const free = from.slice();
      for (let at = 0; at < column.length; at++) nodes[free[Math.min(column[at]!, last)]!++] = at;
      this.sorted = { nodes, from };
    }
    const { nodes, from } = this.sorted, slot = Math.min(kind, from.length - 2);
    return from[slot] === from[slot + 1] ? NO_NODES : nodes.subarray(from[slot], from[slot + 1]);
  }

  // Every node of these kinds from `root` down, in pre-order.
  ofKinds(kinds: readonly number[], root = 0): number[] {
    const out: number[] = [], stop = this.next[root]!;
    let sources = 0;
    for (const kind of kinds) {
      const list = this.ofKind(kind), before = out.length;
      for (let i = root === 0 ? 0 : lowerBound(list, root); i < list.length && list[i]! < stop; i++) out.push(list[i]!);
      if (out.length > before) sources++;
    }
    return sources > 1 ? out.sort((a, b) => a - b) : out;
  }

  // The nodes with one of these type names from `root` down. named: without the tokens of the same
  // name, such as the `class` keyword.
  ofTypes(names: readonly string[], named: boolean, root = 0): number[] {
    const { info } = this;
    const kinds = new Set(names.flatMap((name) => info.kinds.get(name) ?? []));
    return this.ofKinds(named ? [...kinds].filter((kind) => info.named[kind] === 1) : [...kinds], root);
  }

  fieldChild(node: number, field: number): number {
    const { next, field: fields } = this;
    for (let at = node + 1, stop = next[node]!; at < stop; at = next[at]!) if (fields[at] === field) return at;
    return -1;
  }

  children(node: number): number[] {
    const out: number[] = [], { next } = this;
    for (let at = node + 1, stop = next[node]!; at < stop; at = next[at]!) out.push(at);
    return out;
  }

  // A node the parser accepted without a place in the grammar: a comment, or skipped text.
  isExtra(node: number): boolean {
    const kind = this.kind[node]!;
    return kind === ERROR_KIND ? this.runtimeNode(node).isExtra : this.info.extras.has(kind);
  }

  runtimeNode(node: number): RuntimeNode {
    const parent = this.parent[node] ?? -1;
    if (parent < 0) return this.native.rootNode;
    let index = 0;
    for (let at = parent + 1; at < node; at = this.next[at]!) index++;
    return this.runtimeNode(parent).child(index)!;
  }

  // What one owner (a rule, a measure) remembers about this tree. It goes away with the tree.
  memo<T>(owner: object, make: () => T): T {
    let found = this.memos.get(owner) as T | undefined;
    if (found === undefined) this.memos.set(owner, found = make());
    return found;
  }
}

export function lowerBound(sorted: ArrayLike<number>, x: number): number {
  let lo = 0, hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! < x) lo = mid + 1; else hi = mid;
  }
  return lo;
}

// One node of a SourceTree, with the names and the answers of the runtime's own Node.
export class Node {
  private kids: Node[] | null = null;
  private namedKids: Node[] | null = null;

  constructor(readonly tree: SourceTree, readonly id: number) {}

  get type(): string { return this.tree.walked().type(this.id); }
  get isNamed(): boolean { const { tree, id } = this; return tree.walked().isNamed(id) || tree.kind[id] === ERROR_KIND; }
  get hasError(): boolean { return this.tree.runtimeNode(this.id).hasError; }
  get startIndex(): number { return this.tree.walked().start[this.id]!; }
  get endIndex(): number { return this.tree.walked().end[this.id]!; }
  get startPosition(): { row: number; column: number } { return this.position(this.startIndex); }
  get endPosition(): { row: number; column: number } { return this.position(this.endIndex); }
  get text(): string { return this.tree.walked().textOf(this.id); }
  get parent(): Node | null { return this.at(this.tree.walked().parent[this.id]!); }
  get children(): Node[] { return this.kids ??= this.tree.walked().children(this.id).map((id) => new Node(this.tree, id)); }
  get namedChildren(): Node[] { return this.namedKids ??= this.children.filter((child) => child.isNamed); }

  get nextNamedSibling(): Node | null {
    const { tree, id } = this, parent = tree.walked().parent[id]!;
    for (let at = tree.next[id]!; parent >= 0 && at < tree.next[parent]!; at = tree.next[at]!) {
      const sibling = new Node(tree, at);
      if (sibling.isNamed) return sibling;
    }
    return null;
  }

  childForFieldName(name: string): Node | null {
    const { tree, id } = this, field = tree.info.fields.get(name);
    return field === undefined ? null : this.at(tree.walked().fieldChild(id, field));
  }

  childrenForFieldName(name: string): Node[] {
    const { tree, id } = this, field = tree.info.fields.get(name);
    return field === undefined ? [] : tree.walked().children(id).filter((at) => tree.field[at] === field).map((at) => new Node(tree, at));
  }

  // Tokens of the same name count too ("class", "import").
  descendantsOfType(types: string | string[]): Node[] {
    const { tree, id } = this;
    // The runtime leaves out a node that ends at the first character of the file.
    return tree.walked().ofTypes(typeof types === "string" ? [types] : types, false, id).filter((at) => tree.end[at]! > 0).map((at) => new Node(tree, at));
  }

  walk(): TreeCursor { return this.tree.runtimeNode(this.id).walk(); }
  toString(): string { return this.tree.runtimeNode(this.id).toString(); }

  private at(id: number): Node | null { return id < 0 ? null : new Node(this.tree, id); }

  private position(index: number): { row: number; column: number } {
    const row = this.tree.row(index);
    return { row, column: index - this.tree.starts[row]! };
  }
}

function fieldOf(t: SourceTree, node: number, name: string): number {
  const id = t.info.fields.get(name);
  return id === undefined || node < 0 ? -1 : t.fieldChild(node, id);
}

function firstField(t: SourceTree, node: number, ...names: string[]): number {
  for (const name of names) {
    const found = fieldOf(t, node, name);
    if (found >= 0) return found;
  }
  return -1;
}

function memberIds(t: SourceTree, node: number): number[] {
  return t.children(node).filter((at) => t.isNamed(at) && t.type(at) !== "comment");
}

// The nodes of these type names, without the tokens of the same name.
function descendants(n: Node, kinds: string[]): Node[] {
  return n.tree.walked().ofTypes(kinds, true, n.id).map((id) => new Node(n.tree, id));
}

function members(n: Node): Node[] {
  return n.namedChildren.filter((c) => c.type !== "comment");
}

function lineOf(n: Node): number {
  return n.startPosition.row + 1;
}

// window: [start, end) in UTF-16 units of the text, as reconstruct.window computes it; null = no
// base, the whole file is new. Bounds are inclusive so that an error touching a pure deletion or the
// edge of the change counts. Any ERROR or MISSING node that intersects counts, even one that starts
// outside; the line reported is the innermost error first in the text (recovery often wraps the real
// spot in an ERROR that starts many lines above), clamped to the window. 1-based.
export function errorIn(p: Parsed, window: [number, number] | null): number | null {
  const [from, to] = window ?? [0, p.text.length];
  const visit = (n: RuntimeNode): number | null => {
    if (!n.hasError || n.startIndex > to || n.endIndex < from) return null;
    for (const c of n.children) {
      const line = visit(c);
      if (line !== null) return line;
    }
    if (!n.isError && !n.isMissing) return null;
    return n.startIndex >= from ? n.startPosition.row + 1 : p.text.slice(0, from).split("\n").length;
  };
  return visit(p.root.tree.runtimeNode(p.root.id));
}

const FUNCTION_KINDS = [
  "function_declaration", "generator_function_declaration", "function_expression",
  "generator_function", "arrow_function", "method_definition",
];
const CONTROL_KINDS = ["if_statement", "for_statement", "for_in_statement", "while_statement", "do_statement", "switch_statement", "try_statement"];

// Blocks do not add depth; else-if stays at its branch's depth. A nested function starts anew.
// A guard clause (if with no else whose body is only return, continue, break, or throw) is not a level.
export function nestings(p: Parsed): { symbol: string; line: number; measured: number; own: null }[] {
  if (grammarOf(p.rel) === "rust") return rustNestings(p);
  if (["python", "go"].includes(grammarOf(p.rel)!)) return languageNestings(p);
  return scriptNestings(p);
}

const EXIT_KINDS = new Set(["return_statement", "continue_statement", "break_statement", "throw_statement", "raise_statement", "return_expression", "continue_expression", "break_expression"]);
const COMMENT_KINDS = new Set(["comment", "line_comment", "block_comment"]);
const LOOP_KINDS = new Set(["for_statement", "for_in_statement", "while_statement", "do_statement", "for_expression", "while_expression", "loop_expression"]);
const BRANCH_KINDS = new Set(["if_statement", "if_expression", "switch_statement", "try_statement", "with_statement", "match_statement", "match_expression", "select_statement", "expression_switch_statement", "type_switch_statement"]);
const FUNCTION_BOUNDARY = new Set([...OTHER_FUNCTIONS, ...FUNCTION_KINDS, "function_item", "function_signature_item", "closure_expression"]);

// The functions below take a tree and the position of a node in it; -1 stands for no node.
function onlyExit(t: SourceTree, node: number): boolean {
  if (node < 0) return false;
  if (EXIT_KINDS.has(t.type(node))) return true;
  const named = t.children(node).filter((c) => t.isNamed(c) && !COMMENT_KINDS.has(t.type(c)));
  return named.length === 1 && onlyExit(t, named[0]!);
}

function isGuard(t: SourceTree, node: number): boolean {
  const type = t.type(node);
  if (type !== "if_statement" && type !== "if_expression") return false;
  if (fieldOf(t, node, "alternative") >= 0) return false;
  const consequence = fieldOf(t, node, "consequence");
  if (!onlyExit(t, consequence >= 0 ? consequence : fieldOf(t, node, "body"))) return false;
  if (exitsAhead(t, node)) return true;
  for (let parent = t.parent[node]!; parent >= 0; parent = t.parent[parent]!) {
    const kind = t.type(parent);
    if (FUNCTION_BOUNDARY.has(kind)) return true;
    if (LOOP_KINDS.has(kind)) return true;
    if (BRANCH_KINDS.has(kind)) return false;
  }
  return true;
}

const EXIT_BLOCKS = new Set(["statement_block", "switch_case", "switch_default"]);
// Inside another branch, an exit is a guard when more code of its block or case follows it.
// As the last step of the branch it is the innermost level of the nesting.
function exitsAhead(t: SourceTree, node: number): boolean {
  const block = t.parent[node]!;
  if (block < 0 || !EXIT_BLOCKS.has(t.type(block))) return false;
  for (let at = t.next[node]!; at < t.next[block]!; at = t.next[at]!) if (t.isNamed(at) && t.type(at) !== "comment") return true;
  return false;
}

// `else if`: the head of the chain already reports the depth that every branch shares.
function continuesChain(t: SourceTree, node: number): boolean {
  const parent = t.parent[node]!;
  return t.type(node) === "if_statement" && parent >= 0 && t.type(parent) === "else_clause";
}

function scriptNestings(p: Parsed): { symbol: string; line: number; measured: number; own: null }[] {
  const { t, controls } = scanOf(p);
  const out: { symbol: string; line: number; measured: number; own: null }[] = [];
  for (const node of controls) {
    if (isGuard(t, node) || continuesChain(t, node)) continue;
    let depth = 1, child = node;
    for (let parent = t.parent[node]!; parent >= 0 && !FUNCTION_KINDS.includes(t.type(parent)); parent = t.parent[parent]!) {
      const inner = t.type(child), outer = t.type(parent);
      const chain = inner === "if_statement" || (inner === "else_clause" && t.children(child).some((c) => t.type(c) === "if_statement"));
      if (CONTROL_KINDS.includes(outer) && !(chain && outer === "if_statement" && fieldOf(t, parent, "alternative") === child) && !isGuard(t, parent)) depth++;
      child = parent;
    }
    out.push({ symbol: symbolAt(t, node), line: t.row(t.start[node]!) + 1, measured: depth, own: null });
  }
  return out;
}

interface Scan { t: SourceTree; statements: number[]; functions: number[]; controls: number[]; importNodes: number[] }

// What the measures of a TypeScript or JavaScript file share. One object per tree.
const SCAN = {}, CODE_LINES = {}, SYMBOLS = {};
function scanOf(p: Parsed): Scan {
  const t = p.root.tree.walked();
  return t.memo(SCAN, () => {
    const calls = /\brequire\b|\bimport\s*(?:\(|`|\/\*|\/\/)/.test(p.text);
    const forHeaders = new Set<number>();
    for (const node of t.ofTypes(["for_statement"], true)) {
      const body = fieldOf(t, node, "body");
      for (const c of t.children(node)) if (t.isNamed(c) && c !== body) forHeaders.add(c);
    }
    return {
      t, statements: t.ofTypes(STATEMENT_KINDS, true).filter((node) => !forHeaders.has(node)).map((node) => t.start[node]!),
      functions: t.ofTypes(FUNCTION_KINDS, true), controls: t.ofTypes(CONTROL_KINDS, true),
      importNodes: t.ofTypes(calls ? ["import_statement", "export_statement", "call_expression"] : ["import_statement", "export_statement"], true),
    };
  });
}

function widthOf(t: SourceTree, node: number): number {
  if (node < 0) return 0;
  switch (t.type(node)) {
    case "required_parameter": case "optional_parameter": {
      const pattern = firstField(t, node, "pattern", "name");
      const type = fieldOf(t, node, "type");
      if (pattern >= 0 && t.type(pattern) === "this") return 0;
      return Math.max(namedType(t, type) ? 1 : widthOf(t, pattern), widthOf(t, type));
    }
    case "type_annotation": return widthOf(t, memberIds(t, node)[0] ?? -1);
    case "property_signature": return Math.max(1, widthOf(t, fieldOf(t, node, "type")));
    case "pair_pattern": return widthOf(t, fieldOf(t, node, "value"));
    case "object_assignment_pattern": case "assignment_pattern": return widthOf(t, fieldOf(t, node, "left"));
    case "parenthesized_type": return widthOf(t, memberIds(t, node)[0] ?? -1);
    case "union_type": return Math.max(1, ...memberIds(t, node).map((m) => widthOf(t, m)));
    case "intersection_type": case "object_pattern": case "array_pattern": case "object_type": case "tuple_type":
      return memberIds(t, node).reduce((sum, m) => sum + widthOf(t, m), 0);
    case "generic_type": {
      const args = fieldOf(t, node, "type_arguments");
      return Math.max(1, ...(args >= 0 ? memberIds(t, args).filter((a) => t.type(a) === "object_type").map((a) => widthOf(t, a)) : []));
    }
    default: return 1;
  }
}

// named: an object of named fields is one input, and a placeholder (`_`, `__`) is none.
function namedWidth(t: SourceTree, param: number): number {
  const found = firstField(t, param, "pattern", "left", "name"), pattern = found >= 0 ? found : param;
  if (/^_+$/.test(t.textOf(pattern))) return 0;
  const type = fieldOf(t, param, "type");
  const shape = type >= 0 && t.type(type) === "type_annotation" ? memberIds(t, type)[0] ?? -1 : type;
  if (t.type(pattern) === "object_pattern" || (shape >= 0 && ["object_type", "intersection_type", "union_type", "generic_type"].includes(t.type(shape)))) return 1;
  return widthOf(t, param);
}

// `{ title, body }: MailProps` is one argument: the inputs already have a named type.
function namedType(t: SourceTree, annotation: number): boolean {
  const type = annotation < 0 ? undefined : memberIds(t, annotation)[0];
  return type !== undefined && ["type_identifier", "nested_type_identifier", "generic_type"].includes(t.type(type));
}

function paramCount(t: SourceTree, fn: number, markupStarts: number[], named = false): number {
  if (t.type(fn) === "arrow_function" && fieldOf(t, fn, "parameter") >= 0) return 1;
  const list = fieldOf(t, fn, "parameters");
  const params = list >= 0 ? memberIds(t, list) : [];
  // React calls a component with one props object, so destructuring it is not a choice of arity.
  const props = params.length === 1 ? fieldOf(t, params[0]!, "pattern") : -1, end = t.end[fn]!;
  if (props >= 0 && t.type(props) === "object_pattern" && (markupStarts[lowerBound(markupStarts, t.start[fn]!)] ?? end) < end) return 1;
  return params.reduce((sum, param) => sum + (named ? namedWidth(t, param) : widthOf(t, param)), 0);
}

// The parameters belong to a contract that the function cannot change: the called function, the
// declared type of the variable or of the returned value, or the class that a method overrides.
function fixedSignature(t: SourceTree, fn: number): boolean {
  let child = fn, parent = t.parent[fn]!;
  if (parent >= 0 && t.type(fn) === "method_definition" && t.type(parent) === "class_body") {
    const own = t.children(fn).some((c) => ["private_property_identifier", "static"].includes(t.type(c)) || (t.type(c) === "accessibility_modifier" && t.textOf(c) === "private"));
    return !own && t.parent[parent]! >= 0 && t.children(t.parent[parent]!).some((c) => t.type(c) === "class_heritage");
  }
  while (parent >= 0 && TRANSPARENT_KINDS.has(t.type(parent))) { child = parent; parent = t.parent[parent]!; }
  if (parent < 0) return false;
  const type = t.type(parent);
  if (type === "arguments" || type === "jsx_expression" || type === "satisfies_expression" || type === "as_expression") return true;
  if (type === "variable_declarator" || type === "public_field_definition") return fieldOf(t, parent, "type") >= 0;
  if (type === "return_statement" || (type === "arrow_function" && fieldOf(t, parent, "body") === child)) {
    let owner = parent;
    while (owner >= 0 && !FUNCTION_KINDS.includes(t.type(owner))) owner = t.parent[owner]!;
    return owner >= 0 && (fieldOf(t, owner, "return_type") >= 0 || fixedSignature(t, owner));
  }
  return false;
}
// A function value keeps the type of the object, or of the parentheses, around it.
const TRANSPARENT_KINDS = new Set(["pair", "object", "parenthesized_expression", "array"]);

// `describe(…)`, `it.each(table)(…)`: a list of cases or one scenario, not a function that callers read.
const TEST_CALL = /^(?:(?:Deno|QUnit|tap|t)\.test|(?:describe|it|test|specify)(?:\.\w+)*|(?:beforeEach|afterEach|beforeAll|afterAll))\s*(?:$|[(`<])/;
// These names also belong to production code (after() of a web framework, a context() helper), so the path decides.
const TEST_FILE_CALL = /^(?:context|suite|bench|before|after)(?:\.(?:only|skip|todo|concurrent|sequential|each))*\s*(?:$|[(`<])/;
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|specs?|e2e|cypress|bench|benchmarks?)\/|(?:^|[./_-])(?:test|spec|cy|e2e|bench)\.[cm]?[jt]sx?$/;
function testCallback(t: SourceTree, fn: number, testFile: boolean): boolean {
  const parent = t.parent[fn]!, call = parent >= 0 && t.type(parent) === "arguments" ? t.parent[parent]! : -1;
  const callee = fieldOf(t, call, "function");
  if (callee < 0) return false;
  const start = t.start[callee]!, name = t.text.slice(start, Math.min(t.end[callee]!, start + 80));
  return TEST_CALL.test(name) || (testFile && TEST_FILE_CALL.test(name));
}

const MARKUP_KINDS = ["jsx_element", "jsx_self_closing_element"];
const TABLE_KINDS = ["object", "array"];
// What a table can hold: anything else (a call, a function, an expression) is a step.
const DATA_KINDS = new Set([...TABLE_KINDS, "pair", "property_identifier", "computed_property_name", "shorthand_property_identifier", "identifier", "member_expression", "string", "string_fragment", "escape_sequence", "template_string", "number", "unary_expression", "regex", "regex_pattern", "regex_flags", "true", "false", "null", "undefined", "comment", "as_expression"]);

// Rows inside a data table or inside markup, which are declarations and not steps of the function.
// The first and last row stay, and so do the statements inside markup (an event handler).
function declarativeRows(t: SourceTree, markup: number[]): Uint8Array {
  const rows = new Uint8Array(t.starts.length);
  const tables = new Set<number>();
  // Inner tables come after outer ones, so going backwards each node is read once.
  for (const table of t.ofTypes(TABLE_KINDS, true).reverse()) if (onlyData(t, table, tables)) tables.add(table);
  const blocks = markup.length ? t.ofTypes(["statement_block"], true) : [];
  const open: { end: number; declared: boolean }[] = [];
  for (const node of [...tables, ...markup, ...blocks].sort((a, b) => a - b)) {
    while (open.length && open.at(-1)!.end <= t.start[node]!) open.pop();
    const declared = t.type(node) !== "statement_block";
    if (declared === (open.at(-1)?.declared ?? false)) continue;
    open.push({ end: t.end[node]!, declared });
    const first = t.row(t.start[node]!), last = t.row(t.end[node]!);
    if (declared) rows.fill(1, first + 1, Math.max(first + 1, last));
    else rows.fill(0, first, last + 1);
  }
  return rows;
}

function onlyData(t: SourceTree, table: number, tables: Set<number>): boolean {
  const stack = t.children(table);
  while (stack.length) {
    const node = stack.pop()!;
    const type = t.type(node);
    if (!t.isNamed(node) || tables.has(node)) continue;
    if (TABLE_KINDS.includes(type) || !DATA_KINDS.has(type)) return false;
    if (type !== "as_expression") for (const child of t.children(node)) stack.push(child);
  }
  return true;
}

function scriptFunctions(p: Parsed): FunctionFact[] {
  const { t, statements, functions } = scanOf(p);
  const codeBefore = codeLinePrefix(p), testFile = TEST_PATH.test(p.rel);
  const markup = t.ofTypes(MARKUP_KINDS, true), markupStarts = markup.map((node) => t.start[node]!);
  const declared = declarativeRows(t, markup), declaredBefore = [0];
  for (let row = 0; row < declared.length; row++) declaredBefore.push(declaredBefore[row]! + (declared[row] ? (codeBefore[row + 1] ?? 0) - (codeBefore[row] ?? 0) : 0));
  return functions.map((fn) => {
    const startRow = t.row(t.start[fn]!), endRow = t.row(t.end[fn]!);
    const code = (codeBefore[endRow + 1] ?? 0) - (codeBefore[startRow] ?? 0) - (declaredBefore[endRow + 1] ?? 0) + (declaredBefore[startRow] ?? 0);
    const body = fieldOf(t, fn, "body");
    const count = body >= 0 ? lowerBound(statements, t.end[body]!) - lowerBound(statements, t.start[body]!) : 0;
    const params = paramCount(t, fn, markupStarts), named = paramCount(t, fn, markupStarts, true);
    return { symbol: symbolAt(t, fn), line: startRow + 1, lines: Math.max(code, count), params, ...(named === params ? {} : { named }), ...(fixedSignature(t, fn) ? { callback: true } : {}), ...(testCallback(t, fn, testFile) ? { test: true } : {}) };
  });
}
// The "statement" supertype of the grammar, without blocks and empty statements.
const STATEMENT_KINDS = [
  "break_statement", "continue_statement", "debugger_statement", "do_statement",
  "export_statement", "expression_statement", "for_in_statement", "for_statement", "if_statement",
  "import_statement", "labeled_statement", "return_statement", "switch_statement",
  "throw_statement", "try_statement", "while_statement", "with_statement",
  "abstract_class_declaration", "ambient_declaration", "class_declaration", "enum_declaration",
  "function_declaration", "function_signature", "generator_function_declaration", "import_alias",
  "interface_declaration", "internal_module", "lexical_declaration", "module",
  "type_alias_declaration", "variable_declaration",
];

// lines = max(non-blank non-comment lines, statements): packing statements onto one line does not
// shrink a function. params counts each member of an inline object or tuple type and of a
// destructured pattern, so `opts: {a; b; c; d}` weighs 4; a named type weighs 1. In TypeScript and
// JavaScript, the rows of a data table or of markup are not lines, callback marks a function whose
// parameters another contract fixes, and test marks the callback of a test or a suite. named: the
// parameters as a caller writes them, where one object of named fields is one input, present when it differs.
interface FunctionFact { symbol: string; line: number; lines: number; params: number; named?: number; callback?: boolean; test?: boolean }
export function functions(p: Parsed): FunctionFact[] {
  const g = grammarOf(p.rel)!;
  if (g === "rust") return rustFunctions(p, codeLinePrefix(p));
  if (g === "python" || g === "go") return languageFunctions(p, codeLinePrefix(p));
  return scriptFunctions(p);
}

// codeBefore[r] = number of rows before row r with code once comments are blanked out.
function codeLinePrefix(p: Parsed): number[] {
  const t = p.root.tree.walked();
  return t.memo(CODE_LINES, () => {
    let stripped = "";
    let at = 0;
    for (const c of t.ofTypes(commentKinds(p.rel), true)) {
      stripped += p.text.slice(at, t.start[c]) + t.textOf(c).replace(/[^\n]/g, " ");
      at = t.end[c]!;
    }
    stripped += p.text.slice(at);
    const prefix = [0];
    let total = 0;
    for (const row of stripped.split("\n")) prefix.push(total += /\S/.test(row) ? 1 : 0);
    return prefix;
  });
}

const CLASS_KINDS = ["class_declaration", "abstract_class_declaration", "class"];
const METHOD_KINDS = new Set(["method_definition", "method_signature", "abstract_method_signature"]);
const FUNCTION_VALUES = new Set(["arrow_function", "function_expression", "generator_function"]);

// Public methods by distinct name: overloads and get/set pairs count once; static methods and public
// fields holding a function count, because both are callable surface.
export function classes(p: Parsed): { symbol: string; line: number; publicMethods: number }[] {
  if (grammarOf(p.rel) === "rust") return [];
  if (["python", "go"].includes(grammarOf(p.rel)!)) return languageClasses(p);
  return descendants(p.root, CLASS_KINDS).map((c) => {
    const names = new Set<string>();
    const body = c.childForFieldName("body");
    for (const m of body ? members(body) : []) {
      const name = m.childForFieldName("name");
      const callable = METHOD_KINDS.has(m.type)
        || (m.type === "public_field_definition" && FUNCTION_VALUES.has(m.childForFieldName("value")?.type ?? ""));
      if (!callable || !name || name.type === "private_property_identifier" || name.text === "constructor") continue;
      if (m.children.some((k) => k.type === "accessibility_modifier" && k.text !== "public")) continue;
      names.add(m.children.some((k) => k.type === "static") ? `static ${name.text}` : name.text);
    }
    return { symbol: symbolOf(c), line: lineOf(c), publicMethods: names.size };
  });
}

type Import = CodeImport;

// One hash per symbol the node itself declares. The name and parameters sit outside the body, so a
// rename does not change it. An anonymous callback inherits its parent's symbol and is not a second body.
export function symbolBodies(p: Parsed): Record<string, string> {
  const kinds = grammarOf(p.rel) === "rust" ? RUST_FUNCTIONS : ["python", "go"].includes(grammarOf(p.rel)!) ? [...OTHER_FUNCTIONS, ...OTHER_CLASSES] : [...FUNCTION_KINDS, ...CLASS_KINDS];
  const found = new Map<string, string>();
  for (const n of descendants(p.root, kinds)) {
    if (!declaresSymbol(n)) continue;
    const symbol = symbolOf(n);
    const hash = astHash({ ...p, root: n.childForFieldName("body") ?? n });
    const prev = found.get(symbol);
    if (prev === undefined) found.set(symbol, hash);
    else if (prev !== hash) found.set(symbol, "");
  }
  const out: Record<string, string> = {};
  for (const [symbol, hash] of found) if (hash !== "") out[symbol] = hash;
  return out;
}

function declaresSymbol(n: Node): boolean {
  const own = scopeName(n);
  const tail = symbolOf(n).split(".").pop();
  if (own !== null) return own === tail;
  const parent = n.parent;
  if (parent === null) return false;
  const binding = parent.type === "variable_declarator" || parent.type === "pair" || parent.type === "public_field_definition";
  return binding && scopeName(parent) === tail && parent.childForFieldName("value")?.id === n.id;
}

export function imports(p: Parsed): Import[] {
  if (grammarOf(p.rel) === "rust") return rustImports(p);
  if (["python", "go"].includes(grammarOf(p.rel)!)) return languageImports(p);
  return scriptImports(p);
}

function scriptImports(p: Parsed): Import[] {
  const { t, importNodes } = scanOf(p);
  return importNodes.flatMap((n) => (t.type(n) === "call_expression" ? callImport(t, n) : statementImport(t, n)) ?? []);
}

function isRequire(t: SourceTree, fn: number): boolean {
  if (fn < 0) return false;
  const type = t.type(fn);
  if (type === "identifier") return t.textOf(fn) === "require";
  if (type !== "member_expression") return false;
  const object = fieldOf(t, fn, "object"), property = fieldOf(t, fn, "property");
  return object >= 0 && property >= 0 && t.textOf(object) === "module" && t.textOf(property) === "require";
}

function callImport(t: SourceTree, n: number): Import | null {
  const fn = fieldOf(t, n, "function");
  const kind = fn >= 0 && t.type(fn) === "import" ? "dynamic" : isRequire(t, fn) ? "require" : null;
  if (!kind) return null;
  const args = fieldOf(t, n, "arguments");
  const arg = args >= 0 && t.type(args) === "arguments" ? memberIds(t, args)[0] ?? -1 : args;
  return { ...specOf(t, arg), line: t.row(t.start[n]!) + 1, kind };
}

function specOf(t: SourceTree, arg: number): { spec: string; literal: boolean } {
  if (arg < 0) return { spec: "", literal: false };
  const type = t.type(arg), literal = type === "string" || (type === "template_string" && !t.children(arg).some((c) => t.type(c) === "template_substitution"));
  return { spec: literal ? unquoted(t.textOf(arg)) : t.textOf(arg), literal };
}

function statementImport(t: SourceTree, n: number): Import | null {
  const children = t.children(n), clause = children.find((c) => t.type(c) === "import_require_clause");
  const source = fieldOf(t, clause ?? n, "source");
  if (source < 0) return null;
  const kind = t.type(n) === "export_statement" ? "reexport" : clause !== undefined ? "require" : children.some((c) => t.type(c) === "type") ? "type" : "static";
  return { spec: unquoted(t.textOf(source)), line: t.row(t.start[n]!) + 1, kind, literal: true };
}

// The module a quoted specifier names. "\u0066s" and "\x66s" are the module fs to Node and Bun, so
// the escapes are decoded before a rule compares the name.
function unquoted(quoted: string): string {
  return quoted.slice(1, -1).replace(/\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\s\S]))/g,
    (all, brace?: string, unicode?: string, hex?: string, other?: string) => {
      const code = brace ?? unicode ?? hex;
      if (code !== undefined) {
        const cp = Number.parseInt(code, 16);
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : all;
      }
      return ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0", "\n": "" } as Record<string, string>)[other!] ?? other!;
    });
}

// Non-blank, non-comment lines, or statements when they are packed onto fewer lines.
// A comment-only file measures 0. Python, Go and Rust have no file.lines implementation.
export function fileMeasure(p: Parsed): number {
  if (["python", "go", "rust"].includes(grammarOf(p.rel)!)) return 0;
  const code = codeLinePrefix(p).at(-1) ?? 0;
  return Math.max(code, scanOf(p).statements.length);
}

// Distinct public names. Overloads share a name. `export *` is one name per source module.
// Type exports count: they are part of the module's public surface.
export function publicExports(p: Parsed): { count: number; line: number } {
  if (["python", "go", "rust"].includes(grammarOf(p.rel)!)) return { count: 0, line: 1 };
  const names = new Set<string>();
  let line = 1;
  for (const stmt of descendants(p.root, ["export_statement"])) {
    const found = exportNames(stmt);
    if (!found.length) continue;
    if (names.size === 0) line = lineOf(stmt);
    for (const name of found) names.add(name);
  }
  return { count: names.size, line };
}

function exportNames(stmt: Node): string[] {
  if (stmt.children.some((c) => c.type === "default")) return ["default"];
  if (stmt.children.some((c) => c.type === "*")) return [`*${stmt.childForFieldName("source")?.text ?? "*"}`];
  const clause = stmt.namedChildren.find((c) => c.type === "export_clause");
  if (clause) return clause.namedChildren.filter((c) => c.type === "export_specifier").map(exportedName);
  const decl = stmt.namedChildren.find((c) => c.type !== "string");
  if (!decl) return [];
  if (decl.type === "lexical_declaration" || decl.type === "variable_declaration") {
    return members(decl).flatMap((d) => {
      const name = d.childForFieldName("name");
      return name === null ? [] : boundNames(name);
    });
  }
  const name = decl.childForFieldName("name");
  return name ? [name.text] : [];
}

// Every name a declarator binds: `a`, and each name inside `{ a, b: c, ...rest }` or `[x, y]`.
// A default value (`{ a = other }`) is an expression, not a binding, so its names are not counted.
function boundNames(target: Node): string[] {
  if (target.type === "identifier" || target.type === "shorthand_property_identifier_pattern") return [target.text];
  if (target.type === "pair_pattern") { const value = target.childForFieldName("value"); return value ? boundNames(value) : []; }
  if (target.type === "assignment_pattern" || target.type === "object_assignment_pattern") { const left = target.childForFieldName("left"); return left ? boundNames(left) : []; }
  if (target.type === "object_pattern" || target.type === "array_pattern" || target.type === "rest_pattern") return target.namedChildren.flatMap(boundNames);
  return [];
}

function exportedName(spec: Node): string {
  const ids = spec.namedChildren.filter((c) => c.type === "identifier");
  return ids.at(-1)?.text ?? spec.text;
}

// Value edges that can form a load cycle. `import type`, `export type`, a specifier list that is
// entirely `type`, and dynamic `import()` are not edges: the first three are erased, and dynamic
// import is the usual way to break a cycle.
export function cycleImports(p: Parsed): { spec: string; line: number }[] {
  if (["python", "go", "rust"].includes(grammarOf(p.rel)!)) return [];
  const statements = Map.groupBy(descendants(p.root, ["import_statement", "export_statement"]), lineOf);
  return imports(p).flatMap((edge) => {
    if (!edge.literal || edge.kind === "type" || edge.kind === "dynamic" || typeOnlyEdge(statements.get(edge.line) ?? [], edge)) return [];
    return [{ spec: edge.spec, line: edge.line }];
  });
}

function typeOnlyEdge(onLine: Node[], edge: Import): boolean {
  if (edge.kind !== "static" && edge.kind !== "reexport") return false;
  const kind = edge.kind === "reexport" ? "export_statement" : "import_statement";
  // Two statements on one line may name the same module: `import type { A } from "./b"; import { v } from "./b";`.
  // The edge is type-only when every such statement is, not when the first one is.
  const stmts = onLine.filter((n) => { const source = n.childForFieldName("source"); return n.type === kind && source !== null && unquoted(source.text) === edge.spec; });
  if (stmts.length === 0) return false;
  return stmts.every((stmt) => {
    if (stmt.children.some((c) => c.type === "type")) return true;
    const specs = descendants(stmt, [edge.kind === "reexport" ? "export_specifier" : "import_specifier"]);
    return specs.length > 0 && specs.every((spec) => spec.children.some((c) => c.type === "type"));
  });
}

const NAMED_SCOPES = new Set([
  "class_declaration", "abstract_class_declaration", "class", "function_declaration",
  "generator_function_declaration", "function_expression", "generator_function", "method_definition",
  "public_field_definition", "variable_declarator", "pair", "internal_module", "module",
  "interface_declaration", "type_alias_declaration", "enum_declaration",
]);

function scopeNameAt(t: SourceTree, node: number): string | null {
  const type = t.type(node);
  if (!NAMED_SCOPES.has(type)) return null;
  const name = fieldOf(t, node, type === "pair" ? "key" : "name");
  if (name < 0) return null;
  return type !== "variable_declarator" || t.type(name) === "identifier" ? t.textOf(name) : null;
}

function symbolChain(t: SourceTree, node: number, known: Map<number, string>): string {
  const hit = known.get(node);
  if (hit !== undefined) return hit;
  const parent = t.parent[node]! >= 0 ? symbolChain(t, t.parent[node]!, known) : "";
  const own = scopeNameAt(t, node);
  const chain = own === null ? parent : parent === "" ? own : `${parent}.${own}`;
  known.set(node, chain);
  return chain;
}

function symbolAt(t: SourceTree, node: number): string {
  return symbolChain(t, node, t.memo(SYMBOLS, () => new Map<number, string>())) || "<module>";
}

function scopeName(n: Node): string | null {
  return scopeNameAt(n.tree.walked(), n.id);
}

// The chain of named declarations that contain n ("Invoice.calculateTotals"); anonymous callbacks
// belong to the nearest named one, and code outside any is "<module>".
export function symbolOf(n: Node): string {
  const { grammar } = n.tree;
  if (grammar === "rust") return rustSymbol(n);
  if (grammar === "python" || grammar === "go") return languageSymbol(n);
  return symbolAt(n.tree.walked(), n.id);
}

// Every symbol of a file. In TypeScript only a named declaration scope can add one; elsewhere each
// node in a `name` or `key` field does.
export function symbols(p: Parsed): string[] {
  const t = p.root.tree.walked(), out = new Set(["<module>"]);
  if (!["python", "go", "rust"].includes(t.grammar)) {
    for (const node of t.ofTypes([...NAMED_SCOPES], true)) out.add(symbolAt(t, node));
    return [...out].sort();
  }
  const { fields } = t.info, name = fields.get("name"), key = fields.get("key");
  for (let node = 0; node < t.size; node++) {
    const field = t.field[node]!;
    if (field !== 0 && (field === name || field === key)) out.add(symbolOf(new Node(t, node)));
  }
  return [...out].sort();
}

const rootHashes = new Map<string, string>();   // by the hash of the text, which is not kept

export function textHash(text: string): string {
  return (require("node:crypto") as typeof import("node:crypto")).createHash("sha256").update(text).digest("hex");
}

// Pre-order over the tree without comments: whitespace is not in the tree and every other character
// of the text lives in a leaf, so the hash changes exactly when the code (not its layout) changes.
export function astHash(p: Parsed): string {
  const g = !p.root || p.root.id === 0 ? grammarOf(p.rel) : null;
  const key = g ? textHash(`${g}\0${p.text}`) : null;
  if (key && rootHashes.has(key)) return rootHashes.get(key)!;
  const own = p.root ? null : parse(p.rel, p.text);
  const hash = hashedTree(p, own);
  if (key && rootHashes.size < 4096) rootHashes.set(key, hash);
  return hash;
}

function hashedTree(source: Parsed, own: Parsed | null): string {
  const { tree, id } = (own ?? source).root;
  try {
    return treeHash(tree.walked(), id);
  } finally {
    own?.root.tree.delete();
  }
}

function treeHash(t: SourceTree, root: number): string {
  const { next, parent } = t;
  let out = "";
  for (let at = root, stop = next[root]!; at < stop;) {
    const type = t.type(at), comment = COMMENT_KINDS.has(type);
    if (!comment && next[at]! > at + 1) {
      out += `(${type}\0`;
      at++;
      continue;
    }
    if (!comment) out += `${type}\0${t.textOf(at)}\0`;
    const after = next[at]!;
    // The last child closes its parent, and every parent that ends with it.
    while (at !== root && next[parent[at]!] === after) {
      out += ")";
      at = parent[at]!;
    }
    at = after;
  }
  return textHash(out);
}

const ALL_FUNCTIONS = [...FUNCTION_KINDS, ...OTHER_FUNCTIONS, ...RUST_FUNCTIONS];
const ALL_CONTROLS = [...CONTROL_KINDS, "with_statement", "match_statement", "select_statement",
  "expression_switch_statement", "type_switch_statement", "if_expression", "for_expression", "while_expression", "loop_expression", "match_expression"];
const SCOPE_BLOCKS = new Set(["program", "module", "source_file", "statement_block", "block", "for_statement", "for_in_statement", "for_expression", "catch_clause", "except_clause", ...ALL_FUNCTIONS]);

function rootIdentifier(n: Node): Node | null {
  let cur: Node | null = n;
  while (cur && ["call_expression", "call", "member_expression", "attribute", "selector_expression", "field_expression", "parenthesized_expression", "await_expression"].includes(cur.type)) {
    cur = cur.childForFieldName("function") ?? cur.childForFieldName("object") ?? cur.childForFieldName("operand") ?? cur.childForFieldName("value") ?? cur.namedChildren[0] ?? null;
  }
  return cur && ["identifier", "shorthand_property_identifier", "type_identifier"].includes(cur.type) ? cur : null;
}

function bindingNames(n: Node | null): string[] {
  if (!n || ["type_annotation", "type", "arguments", "call_expression", "call"].includes(n.type)) return [];
  if (["identifier", "shorthand_property_identifier_pattern", "shorthand_property_identifier"].includes(n.type)) return [n.text];
  if (["variable_declarator", "var_spec", "const_spec", "let_declaration", "for_in_statement", "for_expression", "assignment", "assignment_pattern", "object_assignment_pattern", "short_var_declaration", "parameter_declaration", "required_parameter", "optional_parameter", "typed_parameter", "default_parameter", "typed_default_parameter"].includes(n.type)) {
    const slot = n.childForFieldName("name") ?? n.childForFieldName("pattern") ?? n.childForFieldName("left");
    return slot ? bindingNames(slot) : n.childrenForFieldName("name").flatMap(bindingNames);
  }
  if (["function_declaration", "generator_function_declaration", "function_definition", "function_item", "class_declaration", "class_definition", "struct_item", "enum_item", "const_item", "static_item"].includes(n.type)) {
    const slot = n.childForFieldName("name");
    return slot ? [slot.text] : [];
  }
  if (["import_statement", "import_from_statement", "import_declaration", "use_declaration"].includes(n.type)) {
    return n.descendantsOfType(["identifier"]).map((id) => id.text);
  }
  return n.namedChildren.flatMap(bindingNames);
}

function scopeDeclares(scope: Node, name: string): boolean {
  if (ALL_FUNCTIONS.includes(scope.type)) {
    const p = scope.childForFieldName("parameter") ?? scope.childForFieldName("parameters");
    return bindingNames(p).includes(name);
  }
  if (["for_statement", "for_in_statement", "for_expression", "catch_clause", "except_clause"].includes(scope.type)) {
    const head = scope.childForFieldName("initializer") ?? scope.childForFieldName("left") ?? scope.childForFieldName("pattern") ?? scope.childForFieldName("parameter") ?? scope.childForFieldName("name");
    if (bindingNames(head).includes(name)) return true;
  }
  for (const child of members(scope)) {
    const stmt = child.type === "export_statement" ? (child.childForFieldName("declaration") ?? members(child)[0] ?? null)
      : child.type === "expression_statement" && child.namedChildren[0]?.type === "assignment" ? child.namedChildren[0]! : child;
    if (stmt && !ALL_CONTROLS.includes(stmt.type) && (!ALL_FUNCTIONS.includes(stmt.type) || bindingNames(stmt).includes(name))) {
      if (["lexical_declaration", "variable_declaration", "var_declaration", "const_declaration", "short_var_declaration", "let_declaration", "assignment", "import_statement", "import_from_statement", "import_declaration", "use_declaration", "function_declaration", "generator_function_declaration", "function_definition", "function_item", "class_declaration", "class_definition", "struct_item", "enum_item", "const_item", "static_item"].includes(stmt.type) && bindingNames(stmt).includes(name)) return true;
    }
  }
  return false;
}

export function identifierScopeOf(n: Node): ScopeKind {
  const id = rootIdentifier(n);
  if (!id) return "unshadowed";
  const name = id.text;
  for (let up: Node | null = id.parent; up; up = up.parent) {
    if (!SCOPE_BLOCKS.has(up.type) || !scopeDeclares(up, name)) continue;
    if (ALL_FUNCTIONS.includes(up.type)) return "parameter";
    return up.parent === null ? "module" : "local";
  }
  return "unshadowed";
}

// The first node of a kind set on each line, built once per parsed file. A repair hint is looked up
// once per violation; walking the whole tree each time is quadratic, and a vendored 68,000-line
// bundle with thousands of long functions then takes minutes for one rule.
const FIRST_ON_LINE = new WeakMap<Parsed, Map<string[], Map<number, Node>>>();

function firstOnLine(p: Parsed, kinds: string[], line: number): Node | undefined {
  let perKinds = FIRST_ON_LINE.get(p);
  if (!perKinds) FIRST_ON_LINE.set(p, perKinds = new Map());
  let byLine = perKinds.get(kinds);
  if (!byLine) {
    byLine = new Map();
    for (const n of descendants(p.root, kinds)) if (!byLine.has(lineOf(n))) byLine.set(lineOf(n), n);
    perKinds.set(kinds, byLine);
  }
  return byLine.get(line);
}

export function suggestFunctionSplit(p: Parsed, fnLine: number, max: number): string | null {
  const g = grammarOf(p.rel);
  const fnKinds = g === "rust" ? RUST_FUNCTIONS : g === "python" || g === "go" ? OTHER_FUNCTIONS : FUNCTION_KINDS;
  const fn = firstOnLine(p, fnKinds, fnLine);
  const body = fn?.childForFieldName("body");
  const stmts = body ? members(body).filter((c) => !fnKinds.includes(c.type)) : [];
  if (!fn || stmts.length < 3) return null;
  const total = fn.endPosition.row - fn.startPosition.row + 1;
  const minExtract = Math.max(3, total - max);
  let best: { start: number; end: number; cost: number } | null = null;
  for (let i = 0; i < stmts.length; i++) {
    for (let j = i + 1; j < stmts.length; j++) {
      if (i === 0 && j === stmts.length - 1) continue;
      const start = lineOf(stmts[i]!), end = stmts[j]!.endPosition.row + 1, span = end - start + 1;
      if (span < 3 || span >= total - 1) continue;
      const penalty = Math.abs(span - Math.max(minExtract, Math.floor(total / 2)));
      if (!best || penalty < best.cost) best = { start, end, cost: penalty };
    }
  }
  return best ? `Suggested split: extract lines ${best.start}-${best.end} into a helper.` : null;
}

export function suggestNestingFix(p: Parsed, line: number): string | null {
  const node = firstOnLine(p, ALL_CONTROLS, line);
  if (!node) return null;
  let outer: Node | null = null;
  for (let up = node.parent; up && !ALL_FUNCTIONS.includes(up.type); up = up.parent) {
    if (ALL_CONTROLS.includes(up.type)) outer = up;
  }
  if (outer && ["if_statement", "if_expression"].includes(outer.type) && !outer.childForFieldName("alternative")) {
    return `Suggested refactor: invert condition at line ${lineOf(outer)} into a guard clause.`;
  }
  return `Suggested refactor: extract nested block at lines ${lineOf(node)}-${node.endPosition.row + 1} into a helper.`;
}

