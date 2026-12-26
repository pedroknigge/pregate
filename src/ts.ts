/// <reference path="../vendor/web-tree-sitter/web-tree-sitter.d.ts" />
// The core tree-sitter boundary: parse, syntax errors in a window, and the facts the
// metric and import primitives measure. The shell supplies an initialized parser and grammar loader.
import type { Node, Parser, Tree, TreeCursor } from "web-tree-sitter";
import type { CodeImport, Grammar, ScopeKind } from "./types.ts";
import { commentKinds, grammarOf } from "./languages.ts";
import { RUST_FUNCTIONS, rustFunctions, rustImports, rustNestings, rustSymbol } from "./rust-facts.ts";
import { isGuardClause, languageClasses, languageFunctions, languageImports, languageNestings, languageSymbol, OTHER_CLASSES, OTHER_FUNCTIONS } from "./language-facts.ts";
export { grammarOf } from "./languages.ts";

export type { Node };

// The vendored d.ts declares the ambient module "web-tree-sitter". Initialization and runtime
// loading belong to assets.ts; no core module imports the vendored executable.
declare global { interface EmscriptenModule { wasmBinary: Uint8Array } }
type ParserRuntime = Pick<typeof import("web-tree-sitter"), "Parser" | "Language">;
let wts: ParserRuntime | null = null;

export interface Parsed { rel: string; text: string; root: Node }

let grammarBytes: ((g: Grammar) => Uint8Array) | null = null;
const parsers = new Map<Grammar, Parser>();
const treeGrammars = new WeakMap<Tree, Grammar>();

export function setGrammars(runtime: ParserRuntime, load: (g: Grammar) => Uint8Array): void {
  wts = runtime;
  grammarBytes = load;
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
  treeGrammars.set(tree, g);
  return { rel, text: source, root: tree.rootNode };
}

// One plain-record pass over a parsed tree. Pattern matching and TypeScript facts read these records
// instead of crossing the WASM boundary for every field, child and parent lookup.
export interface Rec {
  src: string; kind: number; named: boolean;
  start: number; end: number; order: number; parent: Rec | null; children: Rec[]; field: number;
}
const EMPTY_CHILDREN: Rec[] = [];
const recNativeNodes = new WeakMap<Rec, Node>();
const recRootNodes = new WeakMap<Rec, Node>();
const recKindIndexes = new WeakMap<Rec, Rec[][]>();
export function recKindIndex(root: Rec): Rec[][] {
  return recKindIndexes.get(root)!;
}
interface GrammarInfo { types: (string | undefined)[]; named: Uint8Array; fields: Map<string, number | null>; kinds: Map<string, number | null>; fieldParents: Set<number> | null }
const grammarInfos = new Map<Grammar, GrammarInfo>();
const recTrees = new WeakMap<Parsed, Rec>();
const REC_FIELD_PARENTS = [
  "for_statement", "for_in_statement", "if_statement", "required_parameter", "optional_parameter", "pair_pattern",
  "object_assignment_pattern", "assignment_pattern", "generic_type", "property_signature", "arrow_function",
  "function_declaration", "generator_function_declaration", "function_expression", "generator_function",
  "method_definition", "pair", "variable_declarator", "class_declaration", "abstract_class_declaration", "class",
  "public_field_definition", "internal_module", "module", "interface_declaration", "type_alias_declaration",
  "enum_declaration", "import_statement", "export_statement", "import_require_clause", "import_specifier",
  "call_expression", "member_expression", "subscript_expression", "assignment_expression", "binary_expression",
  "unary_expression", "await_expression", "parenthesized_expression", "ternary_expression", "type_annotation",
  "type_arguments", "catch_clause", "try_statement", "object_pattern", "array_pattern", "rest_pattern",
  "statement_block", "computed_property_name", "expression_statement", "return_statement", "new_expression",
];

function grammarInfo(g: Grammar): GrammarInfo {
  let info = grammarInfos.get(g);
  if (!info) {
    const lang = parserFor(g).language;
    if (!lang) throw new Error("parserFor returned no language");
    const named = new Uint8Array(lang.types.length);
    for (let id = 0; id < named.length; id++) named[id] = lang.nodeTypeIsNamed(id) ? 1 : 0;
    const fieldParents = g === "typescript" || g === "tsx"
      ? new Set(REC_FIELD_PARENTS.flatMap((name) => { const id = lang.idForNodeType(name, true); return id === null || id <= 0 ? [] : [id]; }))
      : null;
    info = { types: lang.types, named, fields: new Map(), kinds: new Map(), fieldParents };
    grammarInfos.set(g, info);
  }
  return info;
}

function fieldIdOf(g: Grammar, name: string): number | null {
  const info = grammarInfo(g);
  if (!info.fields.has(name)) info.fields.set(name, parserFor(g).language!.fieldIdForName(name));
  return info.fields.get(name)!;
}

function kindIdOf(g: Grammar, name: string): number | null {
  const info = grammarInfo(g);
  if (!info.kinds.has(name)) {
    const id = parserFor(g).language!.idForNodeType(name, true);
    info.kinds.set(name, id !== null && id > 0 ? id : null);
  }
  return info.kinds.get(name)!;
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

export function recTree(p: Parsed): Rec {
  const cached = recTrees.get(p);
  if (cached) return cached;
  const g = grammarOf(p.rel);
  if (!g) throw new Error(`${p.rel}: no grammar for this extension`);
  const info = grammarInfo(g), cursor = p.root.walk(), index: Rec[][] = [];
  try {
    let order = 0;
    const make = (parent: Rec | null): Rec => {
      const kind = cursor.nodeTypeId, named = info.named[kind] === 1;
      const start = cursor.startIndex, end = cursor.endIndex;
      const field = named && parent !== null && info.fieldParents?.has(parent.kind) ? cursor.currentFieldId : 0;
      const r: Rec = { src: p.text, kind, named, start, end, order: order++, parent, children: EMPTY_CHILDREN, field };
      (index[kind] ??= []).push(r);
      if (parent) {
        if (parent.children === EMPTY_CHILDREN) parent.children = [r]; else parent.children.push(r);
      }
      return r;
    };
    const root = make(null);
    recRootNodes.set(root, p.root);
    recKindIndexes.set(root, index);
    let at = root;
    for (;;) {
      if (cursor.gotoFirstChild()) { at = make(at); continue; }
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) { recTrees.set(p, root); return root; }
        at = at.parent!;
      }
      at = make(at.parent!);
    }
  } finally {
    cursor.delete();
  }
}

export function recNative(r: Rec): Node {
  const cached = recNativeNodes.get(r);
  if (cached) return cached;
  const n = r.parent ? recNative(r.parent).child(r.parent.children.indexOf(r))! : recRootNodes.get(r)!;
  recNativeNodes.set(r, n);
  return n;
}

export function forgetRecTree(p: Parsed): Rec | null {
  const root = recTrees.get(p) ?? null;
  recTrees.delete(p);
  recScans.delete(p);
  recCodePrefixes.delete(p);
  if (root) recKindIndexes.delete(root);
  return root;
}

function recType(r: Rec, info: GrammarInfo): string {
  return info.types[r.kind] ?? "ERROR";
}

function recText(r: Rec): string {
  return r.src.slice(r.start, r.end);
}

function recLine(r: Rec, starts: number[]): number {
  return rowAt(starts, r.start) + 1;
}

function recField(r: Rec, name: string, g: Grammar): Rec | null {
  const id = fieldIdOf(g, name);
  if (id === null) return null;
  for (const child of r.children) if (child.field === id) return child;
  return null;
}

function recWalk(root: Rec, visit: (r: Rec) => void): void {
  const stack: Rec[] = [root];
  while (stack.length) {
    const r = stack.pop()!;
    visit(r);
    const kids = r.children;
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
}

function recMembers(r: Rec, info: GrammarInfo): Rec[] {
  return r.children.filter((c) => c.named && recType(c, info) !== "comment");
}

function recNamedChildren(r: Rec): Rec[] {
  return r.children.filter((c) => c.named);
}

// descendantsOfType matches anonymous tokens of the same name too ("class", "import").
function descendants(n: Node, kinds: string[]): Node[] {
  return n.descendantsOfType(kinds).filter((d) => d.isNamed);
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
  const visit = (n: Node): number | null => {
    if (!n.hasError || n.startIndex > to || n.endIndex < from) return null;
    for (const c of n.children) {
      const line = visit(c);
      if (line !== null) return line;
    }
    if (!n.isError && !n.isMissing) return null;
    return n.startIndex >= from ? lineOf(n) : p.text.slice(0, from).split("\n").length;
  };
  return visit(p.root);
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
  return recNestings(p);
}

const REC_EXIT_KINDS = new Set(["return_statement", "continue_statement", "break_statement", "throw_statement", "raise_statement", "return_expression", "continue_expression", "break_expression"]);
const REC_COMMENT_KINDS = new Set(["comment", "line_comment", "block_comment"]);
const REC_LOOP_KINDS = new Set(["for_statement", "for_in_statement", "while_statement", "do_statement", "for_expression", "while_expression", "loop_expression"]);
const REC_BRANCH_KINDS = new Set(["if_statement", "if_expression", "switch_statement", "try_statement", "with_statement", "match_statement", "match_expression", "select_statement", "expression_switch_statement", "type_switch_statement"]);
const REC_FUNCTION_BOUNDARY = new Set([...OTHER_FUNCTIONS, ...FUNCTION_KINDS, "function_item", "function_signature_item", "closure_expression"]);

function recOnlyExit(node: Rec | null, info: GrammarInfo): boolean {
  if (!node) return false;
  if (REC_EXIT_KINDS.has(recType(node, info))) return true;
  const named = node.children.filter((c) => c.named && !REC_COMMENT_KINDS.has(recType(c, info)));
  return named.length === 1 && recOnlyExit(named[0] ?? null, info);
}

function recGuard(node: Rec | null, info: GrammarInfo, g: Grammar): boolean {
  if (!node) return false;
  const type = recType(node, info);
  if (type !== "if_statement" && type !== "if_expression") return false;
  if (recField(node, "alternative", g)) return false;
  if (!recOnlyExit(recField(node, "consequence", g) ?? recField(node, "body", g), info)) return false;
  if (exitsAhead(node, info)) return true;
  for (let parent = node.parent; parent; parent = parent.parent) {
    const pt = recType(parent, info);
    if (REC_FUNCTION_BOUNDARY.has(pt)) return true;
    if (REC_LOOP_KINDS.has(pt)) return true;
    if (REC_BRANCH_KINDS.has(pt)) return false;
  }
  return true;
}

const EXIT_BLOCKS = new Set(["statement_block", "switch_case", "switch_default"]);
// Inside another branch, an exit is a guard when more code of its block or case follows it.
// As the last step of the branch it is the innermost level of the nesting.
function exitsAhead(node: Rec, info: GrammarInfo): boolean {
  const block = node.parent;
  if (block === null || !EXIT_BLOCKS.has(recType(block, info))) return false;
  return block.children.findLast((c) => c.named && recType(c, info) !== "comment") !== node;
}

// `else if`: the head of the chain already reports the depth that every branch shares.
function continuesChain(node: Rec, info: GrammarInfo): boolean {
  return recType(node, info) === "if_statement" && node.parent !== null && recType(node.parent, info) === "else_clause";
}

function recNestings(p: Parsed): { symbol: string; line: number; measured: number; own: null }[] {
  const { g, info, starts, controls } = recScan(p);
  const out: { symbol: string; line: number; measured: number; own: null }[] = [];
  for (const node of controls) {
    if (recGuard(node, info, g) || continuesChain(node, info)) continue;
    let depth = 1, child = node;
    for (let parent = node.parent; parent !== null && !FUNCTION_KINDS.includes(recType(parent, info)); parent = parent.parent) {
      const ct = recType(child, info), pt = recType(parent, info);
      const chain = ct === "if_statement" || (ct === "else_clause" && child.children.some((n) => n.named && recType(n, info) === "if_statement"));
      if (CONTROL_KINDS.includes(pt) && !(chain && pt === "if_statement" && recField(parent, "alternative", g) === child) && !recGuard(parent, info, g)) depth++;
      child = parent;
    }
    out.push({ symbol: recSymbolOf(node, info, g), line: recLine(node, starts), measured: depth, own: null });
  }
  return out;
}

const recCodePrefixes = new WeakMap<Parsed, number[]>();
interface RecScan {
  g: Grammar; info: GrammarInfo; root: Rec; starts: number[]; comments: Rec[]; statements: number[];
  functions: Rec[]; controls: Rec[]; importNodes: Rec[]; calls: boolean;
}
const recScans = new WeakMap<Parsed, RecScan>();

function recNodesOfKinds(root: Rec, g: Grammar, names: readonly string[]): Rec[] {
  const index = recKindIndex(root), out: Rec[] = [];
  for (const name of names) {
    const id = kindIdOf(g, name);
    const list = id === null ? undefined : index[id];
    if (list) for (const r of list) out.push(r);
  }
  return out.length <= 1 ? out : out.sort((a, b) => a.order - b.order);
}

function recScan(p: Parsed): RecScan {
  const cached = recScans.get(p);
  if (cached) return cached;
  const g = grammarOf(p.rel)!, info = grammarInfo(g), root = recTree(p);
  const calls = /\brequire\b|\bimport\s*(?:\(|`|\/\*|\/\/)/.test(p.text);
  const forHeaders = new Set<Rec>();
  for (const node of recNodesOfKinds(root, g, ["for_statement"])) {
    const body = recField(node, "body", g);
    for (const c of node.children) if (c.named && c !== body) forHeaders.add(c);
  }
  const statements = recNodesOfKinds(root, g, STATEMENT_KINDS).filter((r) => !forHeaders.has(r)).map((r) => r.start);
  const importKinds = calls ? ["import_statement", "export_statement", "call_expression"] : ["import_statement", "export_statement"];
  const scan: RecScan = {
    g, info, root, starts: lineStartsOf(p.text), comments: recNodesOfKinds(root, g, ["comment"]),
    statements, functions: recNodesOfKinds(root, g, FUNCTION_KINDS), controls: recNodesOfKinds(root, g, CONTROL_KINDS),
    importNodes: recNodesOfKinds(root, g, importKinds), calls,
  };
  recScans.set(p, scan);
  return scan;
}

function recCodeLinePrefix(p: Parsed, scan: RecScan): number[] {
  const cached = recCodePrefixes.get(p);
  if (cached) return cached;
  let stripped = "", at = 0;
  for (const r of scan.comments) {
    stripped += p.text.slice(at, r.start) + p.text.slice(r.start, r.end).replace(/[^\n]/g, " ");
    at = r.end;
  }
  stripped += p.text.slice(at);
  const prefix = [0];
  let total = 0;
  for (const row of stripped.split("\n")) prefix.push(total += /\S/.test(row) ? 1 : 0);
  recCodePrefixes.set(p, prefix);
  return prefix;
}

function recWidth(n: Rec | null, info: GrammarInfo, g: Grammar): number {
  if (!n) return 0;
  switch (recType(n, info)) {
    case "required_parameter": case "optional_parameter": {
      const pattern = recField(n, "pattern", g) ?? recField(n, "name", g);
      const type = recField(n, "type", g);
      if (pattern && recType(pattern, info) === "this") return 0;
      return Math.max(namedType(type, info) ? 1 : recWidth(pattern, info, g), recWidth(type, info, g));
    }
    case "type_annotation": return recWidth(recMembers(n, info)[0] ?? null, info, g);
    case "property_signature": return Math.max(1, recWidth(recField(n, "type", g), info, g));
    case "pair_pattern": return recWidth(recField(n, "value", g), info, g);
    case "object_assignment_pattern": case "assignment_pattern": return recWidth(recField(n, "left", g), info, g);
    case "parenthesized_type": return recWidth(recMembers(n, info)[0] ?? null, info, g);
    case "union_type": return Math.max(1, ...recMembers(n, info).map((m) => recWidth(m, info, g)));
    case "intersection_type": case "object_pattern": case "array_pattern": case "object_type": case "tuple_type":
      return recMembers(n, info).reduce((sum, m) => sum + recWidth(m, info, g), 0);
    case "generic_type": {
      const args = recField(n, "type_arguments", g);
      return Math.max(1, ...(args ? recMembers(args, info).filter((a) => recType(a, info) === "object_type").map((a) => recWidth(a, info, g)) : []));
    }
    default: return 1;
  }
}

// named: an object of named fields is one input, and a placeholder (`_`, `__`) is none.
function recNamedWidth(param: Rec, info: GrammarInfo, g: Grammar): number {
  const pattern = recField(param, "pattern", g) ?? recField(param, "left", g) ?? recField(param, "name", g) ?? param;
  if (/^_+$/.test(recText(pattern))) return 0;
  const type = recField(param, "type", g);
  const shape = type && (recType(type, info) === "type_annotation" ? recMembers(type, info)[0] ?? null : type);
  if (recType(pattern, info) === "object_pattern" || (shape && ["object_type", "intersection_type", "union_type", "generic_type"].includes(recType(shape, info)))) return 1;
  return recWidth(param, info, g);
}

// `{ title, body }: MailProps` is one argument: the inputs already have a named type.
function namedType(annotation: Rec | null, info: GrammarInfo): boolean {
  const type = annotation && recMembers(annotation, info)[0];
  return !!type && ["type_identifier", "nested_type_identifier", "generic_type"].includes(recType(type, info));
}

function recParamCount(fn: Rec, info: GrammarInfo, g: Grammar, markupStarts: number[], named = false): number {
  if (recType(fn, info) === "arrow_function" && recField(fn, "parameter", g)) return 1;
  const list = recField(fn, "parameters", g);
  const params = list ? recMembers(list, info) : [];
  // React calls a component with one props object, so destructuring it is not a choice of arity.
  const props = params.length === 1 ? recField(params[0]!, "pattern", g) : null;
  if (props && recType(props, info) === "object_pattern" && (markupStarts[firstAtOrAfter(markupStarts, fn.start)] ?? fn.end) < fn.end) return 1;
  return params.reduce((sum, param) => sum + (named ? recNamedWidth(param, info, g) : recWidth(param, info, g)), 0);
}

// The parameters belong to a contract that the function cannot change: the called function, the
// declared type of the variable or of the returned value, or the class that a method overrides.
function fixedSignature(fn: Rec, info: GrammarInfo, g: Grammar): boolean {
  let child = fn, parent = fn.parent;
  if (parent && recType(fn, info) === "method_definition" && recType(parent, info) === "class_body") {
    const own = fn.children.some((c) => ["private_property_identifier", "static"].includes(recType(c, info)) || (recType(c, info) === "accessibility_modifier" && recText(c) === "private"));
    return !own && parent.parent !== null && parent.parent.children.some((c) => recType(c, info) === "class_heritage");
  }
  while (parent && TRANSPARENT_KINDS.has(recType(parent, info))) { child = parent; parent = parent.parent; }
  if (!parent) return false;
  const type = recType(parent, info);
  if (type === "arguments" || type === "jsx_expression" || type === "satisfies_expression" || type === "as_expression") return true;
  if (type === "variable_declarator" || type === "public_field_definition") return recField(parent, "type", g) !== null;
  if (type === "return_statement" || (type === "arrow_function" && recField(parent, "body", g) === child)) {
    let owner: Rec | null = parent;
    while (owner && !FUNCTION_KINDS.includes(recType(owner, info))) owner = owner.parent;
    return owner !== null && (recField(owner, "return_type", g) !== null || fixedSignature(owner, info, g));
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
function testCallback(fn: Rec, info: GrammarInfo, g: Grammar, testFile: boolean): boolean {
  const call = fn.parent && recType(fn.parent, info) === "arguments" ? fn.parent.parent : null;
  const callee = call && recField(call, "function", g);
  if (!callee) return false;
  const name = callee.src.slice(callee.start, Math.min(callee.end, callee.start + 80));
  return TEST_CALL.test(name) || (testFile && TEST_FILE_CALL.test(name));
}

const MARKUP_KINDS = ["jsx_element", "jsx_self_closing_element"];
const TABLE_KINDS = ["object", "array"];
// What a table can hold: anything else (a call, a function, an expression) is a step.
const DATA_KINDS = new Set([...TABLE_KINDS, "pair", "property_identifier", "computed_property_name", "shorthand_property_identifier", "identifier", "member_expression", "string", "string_fragment", "escape_sequence", "template_string", "number", "unary_expression", "regex", "regex_pattern", "regex_flags", "true", "false", "null", "undefined", "comment", "as_expression"]);

// Rows inside a data table or inside markup, which are declarations and not steps of the function.
// The first and last row stay, and so do the statements inside markup (an event handler).
function declarativeRows(scan: RecScan, markup: Rec[]): Uint8Array {
  const { g, info, starts, root } = scan;
  const rows = new Uint8Array(starts.length);
  const tables = new Set<Rec>();
  // Inner tables come after outer ones, so going backwards each node is read once.
  for (const table of recNodesOfKinds(root, g, TABLE_KINDS).reverse()) if (onlyData(table, info, tables)) tables.add(table);
  const blocks = markup.length ? recNodesOfKinds(root, g, ["statement_block"]) : [];
  const open: { end: number; declared: boolean }[] = [];
  for (const node of [...tables, ...markup, ...blocks].sort((a, b) => a.order - b.order)) {
    while (open.length && open.at(-1)!.end <= node.start) open.pop();
    const declared = recType(node, info) !== "statement_block";
    if (declared === (open.at(-1)?.declared ?? false)) continue;
    open.push({ end: node.end, declared });
    const first = rowAt(starts, node.start), last = rowAt(starts, node.end);
    if (declared) rows.fill(1, first + 1, Math.max(first + 1, last));
    else rows.fill(0, first, last + 1);
  }
  return rows;
}

function onlyData(table: Rec, info: GrammarInfo, tables: Set<Rec>): boolean {
  const stack = [...table.children];
  while (stack.length) {
    const node = stack.pop()!;
    const type = recType(node, info);
    if (!node.named || tables.has(node)) continue;
    if (TABLE_KINDS.includes(type) || !DATA_KINDS.has(type)) return false;
    if (type !== "as_expression") for (const child of node.children) stack.push(child);
  }
  return true;
}

function recFunctions(p: Parsed): FunctionFact[] {
  const scan = recScan(p), { g, info, starts, statements, functions } = scan;
  const codeBefore = recCodeLinePrefix(p, scan), testFile = TEST_PATH.test(p.rel);
  const markup = recNodesOfKinds(scan.root, g, MARKUP_KINDS), markupStarts = markup.map((node) => node.start);
  const declared = declarativeRows(scan, markup), declaredBefore = [0];
  for (let row = 0; row < declared.length; row++) declaredBefore.push(declaredBefore[row]! + (declared[row] ? (codeBefore[row + 1] ?? 0) - (codeBefore[row] ?? 0) : 0));
  return functions.map((fn) => {
    const startRow = rowAt(starts, fn.start), endRow = rowAt(starts, fn.end);
    const code = (codeBefore[endRow + 1] ?? 0) - (codeBefore[startRow] ?? 0) - (declaredBefore[endRow + 1] ?? 0) + (declaredBefore[startRow] ?? 0);
    const body = recField(fn, "body", g);
    const count = body ? firstAtOrAfter(statements, body.end) - firstAtOrAfter(statements, body.start) : 0;
    const params = recParamCount(fn, info, g, markupStarts), named = recParamCount(fn, info, g, markupStarts, true);
    return { symbol: recSymbolOf(fn, info, g), line: startRow + 1, lines: Math.max(code, count), params, ...(named === params ? {} : { named }), ...(fixedSignature(fn, info, g) ? { callback: true } : {}), ...(testCallback(fn, info, g, testFile) ? { test: true } : {}) };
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
  return recFunctions(p);
}

function firstAtOrAfter(sorted: number[], x: number): number {
  let [lo, hi] = [0, sorted.length];
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((sorted[mid] ?? x) < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// codeBefore[r] = number of rows before row r with code once comments are blanked out.
function codeLinePrefix(p: Parsed): number[] {
  let stripped = "";
  let at = 0;
  for (const c of descendants(p.root, commentKinds(p.rel))) {
    stripped += p.text.slice(at, c.startIndex) + p.text.slice(c.startIndex, c.endIndex).replace(/[^\n]/g, " ");
    at = c.endIndex;
  }
  stripped += p.text.slice(at);
  const prefix = [0];
  let total = 0;
  for (const row of stripped.split("\n")) prefix.push(total += /\S/.test(row) ? 1 : 0);
  return prefix;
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
  // Hash a copy. Walking cursors on the live tree drops nodes a later query still holds.
  const tree = p.root.tree.copy();
  try {
    return bodiesOf({ ...p, root: tree.rootNode });
  } finally {
    tree.delete();
  }
}

function bodiesOf(p: Parsed): Record<string, string> {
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
  return recImports(p);
}

function recImports(p: Parsed): Import[] {
  const { info, g, starts, importNodes } = recScan(p);
  const out: Import[] = [];
  for (const n of importNodes) {
    const found = recType(n, info) === "call_expression" ? callImportRec(n, info, g, starts) : statementImportRec(n, info, g, starts);
    if (found) out.push(found);
  }
  return out;
}

function recIsRequire(fn: Rec | null, info: GrammarInfo, g: Grammar): boolean {
  if (!fn) return false;
  const type = recType(fn, info);
  if (type === "identifier") return recText(fn) === "require";
  if (type !== "member_expression") return false;
  const object = recField(fn, "object", g), property = recField(fn, "property", g);
  return object !== null && property !== null && recText(object) === "module" && recText(property) === "require";
}

function callImportRec(n: Rec, info: GrammarInfo, g: Grammar, starts: number[]): Import | null {
  const text = recText(n);
  if (!text.includes("import") && !text.includes("require")) return null;
  const fn = recField(n, "function", g);
  const kind = fn && recType(fn, info) === "import" ? "dynamic" : recIsRequire(fn, info, g) ? "require" : null;
  const args = recField(n, "arguments", g);
  const arg = args && recType(args, info) === "arguments" ? recMembers(args, info)[0] ?? null : args;
  return kind ? { ...specOfRec(arg, info), line: recLine(n, starts), kind } : null;
}

function specOfRec(arg: Rec | null, info: GrammarInfo): { spec: string; literal: boolean } {
  const type = arg ? recType(arg, info) : null;
  const literal = type === "string" || (type === "template_string" && !recNamedChildren(arg!).some((c) => recType(c, info) === "template_substitution"));
  return literal && arg ? { spec: unquoted(recText(arg)), literal } : { spec: arg ? recText(arg) : "", literal: false };
}

function statementImportRec(n: Rec, info: GrammarInfo, g: Grammar, starts: number[]): Import | null {
  const clause = recNamedChildren(n).find((c) => recType(c, info) === "import_require_clause");
  const source = recField(clause ?? n, "source", g);
  if (!source) return null;
  const type = recType(n, info);
  const kind = type === "export_statement" ? "reexport" : clause ? "require" : n.children.some((c) => recType(c, info) === "type") ? "type" : "static";
  return { spec: unquoted(recText(source)), line: recLine(n, starts), kind, literal: true };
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
  return Math.max(code, statementCount(p));
}

function statementCount(p: Parsed): number {
  const forHeaderIds = new Set(descendants(p.root, ["for_statement"]).flatMap((f) => {
    const bodyId = f.childForFieldName("body")?.id;
    return f.namedChildren.filter((c) => c.id !== bodyId).map((c) => c.id);
  }));
  return descendants(p.root, STATEMENT_KINDS).filter((s) => !forHeaderIds.has(s.id)).length;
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
  return imports(p).flatMap((edge) => {
    if (!edge.literal || edge.kind === "type" || edge.kind === "dynamic" || typeOnlyEdge(p, edge)) return [];
    return [{ spec: edge.spec, line: edge.line }];
  });
}

function typeOnlyEdge(p: Parsed, edge: Import): boolean {
  if (edge.kind !== "static" && edge.kind !== "reexport") return false;
  const kinds = edge.kind === "reexport" ? ["export_statement"] : ["import_statement"];
  // Two statements on one line may name the same module: `import type { A } from "./b"; import { v } from "./b";`.
  // The edge is type-only when every such statement is, not when the first one is.
  const stmts = descendants(p.root, kinds).filter((n) => { const source = n.childForFieldName("source"); return lineOf(n) === edge.line && source !== null && unquoted(source.text) === edge.spec; });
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

const recSymbols = new WeakMap<Rec, string>();

function recScopeName(r: Rec, info: GrammarInfo, g: Grammar): string | null {
  const type = recType(r, info);
  if (!NAMED_SCOPES.has(type)) return null;
  const name = recField(r, type === "pair" ? "key" : "name", g);
  if (!name) return null;
  return type !== "variable_declarator" || recType(name, info) === "identifier" ? recText(name) : null;
}

function recSymbolChain(r: Rec, info: GrammarInfo, g: Grammar): string {
  const hit = recSymbols.get(r);
  if (hit !== undefined) return hit;
  const parent = r.parent ? recSymbolChain(r.parent, info, g) : "";
  const own = recScopeName(r, info, g);
  const chain = own === null ? parent : parent === "" ? own : `${parent}.${own}`;
  recSymbols.set(r, chain);
  return chain;
}

function recSymbolOf(r: Rec, info: GrammarInfo, g: Grammar): string {
  return recSymbolChain(r, info, g) || "<module>";
}

const treeSymbols = new WeakMap<Tree, Map<number, string>>();

function scopeName(at: Node): string | null {
  if (!NAMED_SCOPES.has(at.type)) return null;
  const name = at.childForFieldName(at.type === "pair" ? "key" : "name");
  return name && (at.type !== "variable_declarator" || name.type === "identifier") ? name.text : null;
}

function symbolChain(n: Node, cache: Map<number, string>): string {
  const hit = cache.get(n.id);
  if (hit !== undefined) return hit;
  const parent = n.parent ? symbolChain(n.parent, cache) : "";
  const own = scopeName(n);
  const chain = own === null ? parent : parent === "" ? own : `${parent}.${own}`;
  cache.set(n.id, chain);
  return chain;
}

// The chain of named declarations that contain n ("Invoice.calculateTotals"); anonymous callbacks
// belong to the nearest named one, and code outside any is "<module>".
export function symbolOf(n: Node): string {
  const grammar = treeGrammars.get(n.tree);
  if (grammar === "rust") return rustSymbol(n);
  if (grammar === "python" || grammar === "go") return languageSymbol(n);
  let cache = treeSymbols.get(n.tree);
  if (!cache) {
    cache = new Map();
    treeSymbols.set(n.tree, cache);
  }
  return symbolChain(n, cache) || "<module>";
}

// Only named declaration scopes can add TypeScript symbols. Ask the parser for
// those nodes instead of crossing the WASM boundary for every token's field.
export function symbols(p: Parsed): string[] {
  const g = grammarOf(p.rel)!;
  const out = new Set(["<module>"]);
  if (!["python", "go", "rust"].includes(g)) {
    const info = grammarInfo(g), root = recTree(p);
    recWalk(root, (n) => { if (n.named && NAMED_SCOPES.has(recType(n, info))) out.add(recSymbolOf(n, info, g)); });
    return [...out].sort();
  }
  addFieldSymbols(p.root.walk(), out);
  return [...out].sort();
}

function addFieldSymbols(cursor: TreeCursor, out: Set<string>): void {
  try {
    for (;;) {
      if (cursor.gotoFirstChild()) { addFieldSymbol(cursor, out); continue; }
      while (!cursor.gotoNextSibling()) if (!cursor.gotoParent()) return;
      addFieldSymbol(cursor, out);
    }
  } finally { cursor.delete(); }
}

function addFieldSymbol(cursor: TreeCursor, out: Set<string>): void {
  if (cursor.currentFieldName === "name" || cursor.currentFieldName === "key") out.add(symbolOf(cursor.currentNode));
}

const rootHashes = new Map<string, string>();

// Pre-order over the tree without comments: whitespace is not in the tree and every other character
// of the text lives in a leaf, so the hash changes exactly when the code (not its layout) changes.
export function astHash(p: Parsed): string {
  const g = !p.root?.parent ? grammarOf(p.rel) : null;
  const key = g ? `${g}\0${p.text}` : null;
  if (key && rootHashes.has(key)) return rootHashes.get(key)!;
  const own = p.root ? null : parse(p.rel, p.text);
  const hash = hashedTree(p, own);
  if (key && rootHashes.size < 4096 && key.length <= 262144) rootHashes.set(key, hash);
  return hash;
}

function hashedTree(source: Parsed, own: Parsed | null): string {
  try {
    return treeHash((own ?? source).root.walk(), source.text);
  } finally {
    own?.root.tree.delete();
  }
}

function treeHash(cursor: TreeCursor, text: string): string {
  try {
    let tree = "";
    for (;;) {
      const type = cursor.nodeType;
      if (!["comment", "line_comment", "block_comment"].includes(type)) {
        if (cursor.gotoFirstChild()) {
          tree += `(${type}\0`;
          continue;
        }
        tree += `${type}\0${text.slice(cursor.startIndex, cursor.endIndex)}\0`;
      }
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) return (require("node:crypto") as typeof import("node:crypto")).createHash("sha256").update(tree).digest("hex");
        tree += ")";
      }
    }
  } finally {
    // web-tree-sitter 0.27.0's cursor finalizer frees whatever cursor sits in its transfer buffer,
    // not this one, and corrupts the WASM heap; only an explicit delete frees the right memory.
    cursor.delete();
  }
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

