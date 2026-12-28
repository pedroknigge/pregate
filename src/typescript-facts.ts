// Same-file TypeScript facts the pack cannot express as a pattern: merged compiler options,
// bindings that are never reassigned, type-only imports, a value that stays unparsed, and a comment
// whose words the code beside it already says.
// Each fact is a proxy. The pack methodology says what it does not prove.
import { loadCompilerOptions } from "./resolve.ts";
import type { Node, Parsed } from "./ts.ts";
import type { Read } from "./types.ts";

type TypescriptFact = "prefer-const" | "type-only-import" | "boundary-parse" | "parameter-sort" | "readonly-array" | "rethrow-cause" | "interface-prefix" | "boolean-mode" | "comment-narration";
interface FactHit { line: number; warn: boolean }

const REQUIRED_FLAGS = ["noUncheckedIndexedAccess", "noImplicitOverride", "noImplicitReturns", "noFallthroughCasesInSwitch", "forceConsistentCasingInFileNames", "verbatimModuleSyntax"];
const STRICT_FLAGS = ["strictNullChecks", "noImplicitAny", "strictFunctionTypes", "strictBindCallApply", "strictPropertyInitialization", "noImplicitThis", "useUnknownInCatchVariables", "alwaysStrict"];
const ADVISOR_FLAGS = ["skipLibCheck", "exactOptionalPropertyTypes"];
const BUNDLER_CONFLICT = new Set(["node16", "nodenext", "commonjs", "amd", "umd", "system", "none"]);
const PARSERS = new Set(["parse", "safeParse", "validate", "decode", "parseAsync", "safeParseAsync"]);
const FUNCTIONS = new Set(["function_declaration", "generator_function_declaration", "function_expression", "arrow_function", "method_definition"]);
const PATTERNS = new Set(["object_pattern", "array_pattern", "rest_pattern", "assignment_pattern", "pair_pattern"]);

export function typescriptFactNodes(fact: TypescriptFact, parsed: Parsed): Node[] {
  const root = parsed.root;
  // A component template can assign a script binding (bind:value, @click="open = true"), and only the script is parsed.
  if (fact === "prefer-const") return /\.(vue|svelte)$/i.test(parsed.rel) ? [] : preferConst(root);
  if (fact === "type-only-import") return typeOnlyImports(root);
  if (fact === "boundary-parse") return /json/i.test(parsed.text) ? boundaryParses(root) : [];
  if (fact === "parameter-sort") return parameterSorts(root);
  if (fact === "readonly-array") return mutableArrays(root);
  if (fact === "rethrow-cause") return rethrows(root);
  if (fact === "interface-prefix") return interfacePrefix(root);
  if (fact === "comment-narration") return narrations(parsed);
  return booleanModes(root);
}

// Tests explain their setup in the words of the code under test.
const TEST_FILE = /(^|\/)(__tests__|tests?)\/|\.(test|spec|tst)(-d)?\.[^/]*$|(^|\/)test\.[cm]?[jt]sx?$/;
// Comments a tool or an editor reads, and debt with an owner.
const MARKER = /\b(TODO|FIXME|HACK|XXX)\([A-Za-z0-9][A-Za-z0-9._-]+|@ts-expect-error|eslint-|biome-ignore|pregate-|istanbul|#(end)?region\b|\bc8\b|SPDX-License-Identifier|Copyright|@license|\/\/\/\s*<reference/i;
// A retired API with no word on what replaces it.
const RETIRED = /@deprecated[\s*]*(\/\s*$|\n\s*\*\s*(@|$))/;
const SILENCED = /@ts-(ignore|nocheck)\b/;
const UNEXPLAINED = /@ts-(ignore|nocheck)[\s*:-]*(\/\s*)?$/;
const ORDER = /^\/\/\s*do not (remove|delete|touch|edit|modify)\b/i;
// A block, a citation, a license, a label, or a comment that gives a reason, a condition or an aside in parentheses.
const EXPLAINS = /^\/\*|\bhttps?:\/\/|\blicen[sc]e|:\s*$|\b(because|since|so|otherwise|instead of|rather than|in order to|to avoid|to prevent|to ensure|due to|workaround|why|must|never|always|only|unless|until|except|already|cannot|no-?op|intentional(ly)?|(special|edge|corner) case|see|c\.?f|e\.g|i\.e)\b|\s\([^()]*\w[^()]*\)/i;
// Code that is commented out, or a line of it. PS-COMMENTED-001 owns that shape.
const CODE = /[;{(,<]\s*$|=>|^\/\/\s*(export|import|const|let|var|function|class|interface|type)\s[^=({<:;]*[=({<:;]|^\/\/\s*[\w$.]+(<|\??:\s|\(.*\)$)|^\/\/\s*[}\])<]/;
// What the code does not do is not in its names.
const DENIES = /\b(not|no|without)\b|n't\b/i;
// A line of rules or dashes draws a section.
const RULED = /^\/\/\s*([-=*#~/_+])\1{2,}|([-=*#~/])\2{2,}\s*$/;
// Where statements run. Everywhere else (a module, a type, a class, a list) a comment that names the
// next item is a heading, unless it is an instruction that says the operation again.
const BODIES = new Set(["statement_block", "switch_case", "switch_default"]);
const INSTRUCTION = /^\/\/\s*(load|get|fetch|read|write|create|make|return|define|declare|initiali[sz]e|init|handle|check|verify|validate|parse|convert|compute|calculate|call|invoke|run|start|stop|add|remove|delete|update|send|save|store|render|print|log|generate|construct|instantiate|assign|append|iterate|loop|increment|decrement|register|skip|exit)s?\s+[\w"'`]/i;
// The unit of a value is a fact a number does not carry.
const UNIT = /\b(in|\d+) ?(ms|(milli|micro|nano)?seconds|minutes|hours|days|bytes|[kmg]i?b|px|pixels|percent|cents|degrees|radians|utc)\b/i;
const FILLER = new Set(["the", "and", "its", "for", "with", "when", "then", "that", "this", "from", "into", "our", "all", "any", "are", "was", "has", "have", "will", "non", "not", "but", "you", "your", "them", "their", "can", "now", "here"]);
const SHORT: Record<string, string> = { err: "error", req: "request", res: "response" };

// A comment narrates when at least half of its words are names in the code it sits on. That is what
// the tree can decide; a paraphrase in other words stays unreported. A comment that runs over
// several lines is usually an explanation: only its first line is judged. That line, and a comment of
// more than four words, needs two thirds.
// A heading and a line of code that is commented out repeat names by nature, so they are not judged.
function narrations(parsed: Parsed): Node[] {
  if (TEST_FILE.test(parsed.rel)) return [];
  const comments = parsed.root.descendantsOfType("comment");
  const runs = commentRuns(comments, parsed.text);
  return comments.filter((comment, index) => {
    const text = comment.text;
    if (MARKER.test(text)) return false;
    if (RETIRED.test(text)) return true;
    if (EXPLAINS.test(text) || UNIT.test(text)) return UNEXPLAINED.test(text);
    if (SILENCED.test(text)) return UNEXPLAINED.test(text);
    if (ORDER.test(text)) return true;
    if (DENIES.test(text) || RULED.test(text) || CODE.test(text) || heading(comment, runs[index])) return false;
    const { code, lines } = narrated(comment, runs[index], parsed.text);
    const names = words(code);
    const said = words(text).filter((word) => !FILLER.has(word));
    const repeated = said.filter((word) => names.some((name) => sameWord(word, name)));
    // A number alone is not a name: `4096 KB` beside 4096 gives the unit.
    return repeated.some((word) => !/^[0-9]/.test(word)) && repeated.length / said.length >= (lines > 1 || said.length > 4 ? 2 / 3 : 1 / 2);
  });
}

// A name over an item of a module, a type, a class or a list, or one word over a block of statements.
function heading(comment: Node, last: Node | undefined): boolean {
  if (!BODIES.has(comment.parent?.type ?? "")) return !INSTRUCTION.test(comment.text);
  const next = last?.nextNamedSibling;
  return !!next && next.endPosition.row - next.startPosition.row > 2 && /^\/\/\s*\S+$/.test(comment.text);
}

// The last comment of each run of comments on consecutive lines, at the index of the first one. A
// comment with code before it on its line has no run, and a later line of a run has none either.
function commentRuns(comments: Node[], text: string): (Node | undefined)[] {
  const runs: (Node | undefined)[] = [];
  let first = -1;
  comments.forEach((comment, index) => {
    if (beside(comment, text).trim() !== "") first = -1;
    else {
      if (first < 0 || comment.startPosition.row !== runs[first]!.endPosition.row + 1) first = index;
      runs[first] = comment;
    }
  });
  return runs;
}

// The code on the comment's own line, or the first lines of the statement right below the comment
// and the lines that continue it. A blank line between them makes the comment a heading, and a line
// that continues another comment is a fragment: both have no code of their own.
function narrated(comment: Node, last: Node | undefined, text: string): { code: string; lines: number } {
  if (!last) return { code: beside(comment, text), lines: 1 };
  const next = last.nextNamedSibling;
  const code = next && next.startPosition.row === last.endPosition.row + 1 ? next.text.split("\n").slice(0, 3).join("\n") : "";
  return { code, lines: last.endPosition.row - comment.startPosition.row + 1 };
}

// The text before the node on its line.
function beside(node: Node, text: string): string {
  return text.slice(text.lastIndexOf("\n", node.startIndex - 1) + 1, node.startIndex);
}

function words(text: string): string[] {
  const parts = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().match(/[\p{L}\p{M}]+|[0-9]+/gu) ?? [];
  return [...new Set(parts.map((part) => SHORT[part] ?? part).filter((part) => part.length > 2 || /[^\x00-\x7f]/.test(part)))];
}

// The same word, a longer form of it (fresh, freshness), or a word inside a joined name (onaborted).
function sameWord(word: string, name: string): boolean {
  const [short, long] = word.length < name.length ? [word, name] : [name, word];
  return short === long || (short.length > 3 && long.startsWith(short)) || (word.length > 4 && name.endsWith(word));
}

export function tsconfigFindings(rel: string, text: string, read: Read): FactHit[] {
  if (rel.split("/").includes("node_modules")) return [];
  const loaded = loadCompilerOptions(read, rel, text);
  if (loaded === null || loaded.referencesOnly) return [];
  if (loaded.invalid) return [{ line: 1, warn: false }];
  const uncertain = loaded.missing.length > 0;
  const options = loaded.options;
  const hits: FactHit[] = [];
  const flag = (key: string, warn: boolean): void => {
    if (options[key] === true) return;
    if (options[key] === undefined && uncertain) return;
    hits.push({ line: lineOf(text, key), warn });
  };
  if (options.strict === true) {
    for (const key of STRICT_FLAGS) if (options[key] === false) hits.push({ line: lineOf(text, key), warn: false });
  } else if (!(options.strict === undefined && uncertain)) hits.push({ line: lineOf(text, "strict"), warn: false });
  for (const key of REQUIRED_FLAGS) flag(key, false);
  const resolution = resolutionProblem(options);
  if (resolution && !(resolution.absent && uncertain)) hits.push({ line: lineOf(text, resolution.key), warn: false });
  if (!targetOk(options.target) && !(options.target === undefined && uncertain)) hits.push({ line: lineOf(text, "target"), warn: false });
  for (const key of ADVISOR_FLAGS) flag(key, true);
  return hits;
}

function lineOf(text: string, key: string): number {
  return keyLine(text, key) ?? keyLine(text, "extends") ?? keyLine(text, "compilerOptions") ?? 1;
}

function keyLine(text: string, key: string): number | null {
  const match = new RegExp(`["']${key}["']\\s*:`).exec(text);
  return match ? text.slice(0, match.index).split("\n").length : null;
}

function targetOk(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const name = value.toLowerCase();
  if (name === "esnext") return true;
  const year = name === "es3" ? 3 : name === "es5" ? 5 : name === "es6" || name === "es2015" ? 2015 : /^es20\d\d$/.test(name) ? Number(name.slice(2)) : null;
  return year !== null && year >= 2022;
}

function resolutionProblem(options: Record<string, unknown>): { key: string; absent: boolean } | null {
  const moduleName = typeof options.module === "string" ? options.module.toLowerCase() : "";
  const set = typeof options.moduleResolution === "string" ? options.moduleResolution.toLowerCase() : "";
  const implied = moduleName === "node16" || moduleName === "nodenext" ? moduleName : "";
  const effective = set || implied;
  if (effective !== "bundler" && effective !== "node16" && effective !== "nodenext") return { key: set ? "moduleResolution" : "module", absent: effective === "" };
  if (effective === "node16" && moduleName !== "node16") return { key: "module", absent: false };
  if (effective === "nodenext" && moduleName !== "nodenext") return { key: "module", absent: false };
  if (effective === "bundler" && BUNDLER_CONFLICT.has(moduleName)) return { key: "module", absent: false };
  return null;
}

function preferConst(root: Node): Node[] {
  const hits: Node[] = [];
  const lets = [...root.descendantsOfType("lexical_declaration"), ...root.descendantsOfType("for_in_statement")]
    .filter((node) => node.children.some((child) => child.type === "let") && !ambient(node, root));
  const written = reassignedBindings(root, letNames(lets));
  const constant = (declarator: Node): boolean => declarator.childForFieldName("value") !== null && !written.has(declarator.id);
  for (const decl of lets) {
    if (decl.type === "for_in_statement") {
      const left = decl.childForFieldName("left");
      if (left && !written.has(left.id)) hits.push(left);
      continue;
    }
    const declarators = decl.namedChildren.filter((child) => child.type === "variable_declarator");
    // One keyword covers a whole for header: `let i = 0, end = n` cannot make only `end` const.
    if (decl.parent?.type === "for_statement" && !declarators.every(constant)) continue;
    hits.push(...declarators.filter(constant));
  }
  return hits;
}

function letNames(lets: Node[]): Set<string> {
  const names = new Set<string>();
  for (const node of lets) {
    const patterns = node.type === "for_in_statement" ? [node.childForFieldName("left")] : node.namedChildren.map((child) => child.childForFieldName("name"));
    for (const pattern of patterns) {
      for (const name of pattern?.descendantsOfType(["identifier", "shorthand_property_identifier_pattern"]) ?? []) names.add(name.text);
    }
  }
  return names;
}

// The declarations that an assignment, an update, or a `for (x of xs)` header without a keyword writes.
// Binding lookup walks every enclosing scope, so only a name that some `let` declares is looked up.
function reassignedBindings(root: Node, names: Set<string>): Set<number> {
  const written = new Set<number>();
  if (!names.size) return written;
  for (const node of root.descendantsOfType(["assignment_expression", "augmented_assignment_expression", "update_expression", "for_in_statement"])) {
    if (node.type === "for_in_statement" && declaresLoopBinding(node)) continue;
    const target = node.type === "update_expression" ? node.childForFieldName("argument") : node.childForFieldName("left");
    for (const name of target ? assignmentNames(target) : []) {
      const decl = names.has(name.text) ? resolveBinding(name) : null;
      if (decl) written.add(decl.id);
    }
  }
  return written;
}

function declaresLoopBinding(loop: Node): boolean {
  return loop.children.some((child) => child.type === "let" || child.type === "const" || child.type === "var");
}

function assignmentNames(node: Node): Node[] {
  if (node.type === "identifier" || node.type === "shorthand_property_identifier_pattern") return [node];
  if (node.type === "assignment_pattern" || node.type === "object_assignment_pattern" || node.type === "parenthesized_expression"
    || node.type === "non_null_expression" || node.type === "as_expression" || node.type === "satisfies_expression") {
    return node.namedChildren[0] ? assignmentNames(node.namedChildren[0]) : [];
  }
  if (node.type === "pair_pattern" || node.type === "rest_pattern" || node.type === "type_assertion") {
    const inner = node.namedChildren[node.namedChildren.length - 1];
    return inner ? assignmentNames(inner) : [];
  }
  if (node.type === "object_pattern" || node.type === "array_pattern") return node.namedChildren.flatMap(assignmentNames);
  return [];
}

function typeOnlyImports(root: Node): Node[] {
  const hits: Node[] = [];
  for (const stmt of root.namedChildren) {
    if (stmt.type !== "import_statement" || stmt.children.some((child) => child.type === "type")) continue;
    for (const spec of stmt.descendantsOfType("import_specifier")) {
      if (spec.children.some((child) => child.type === "type")) continue;
      const local = spec.childForFieldName("alias") ?? spec.childForFieldName("name");
      if (local && onlyTypes(root, spec, local.text)) hits.push(spec);
    }
    const clause = stmt.namedChildren.find((child) => child.type === "import_clause");
    const def = clause?.namedChildren.find((child) => child.type === "identifier");
    if (def && onlyTypes(root, def, def.text)) hits.push(def);
  }
  return hits;
}

function onlyTypes(root: Node, decl: Node, name: string): boolean {
  const uses = identifiersNamed(root, name).filter((node) => !contains(decl, node) && same(resolveBinding(node), decl));
  return uses.length > 0 && uses.every((node) => !isValueUse(node));
}

const IDENTIFIERS = {};
function identifiersNamed(root: Node, name: string): Node[] {
  return root.tree.memo(IDENTIFIERS, () => Map.groupBy(root.descendantsOfType(["identifier", "type_identifier"]), (node) => node.text)).get(name) ?? [];
}

function isValueUse(node: Node): boolean {
  if (node.type !== "identifier") return false;
  let cur: Node | null = node.parent;
  while (cur && cur.type !== "statement_block" && cur.type !== "program") {
    if (cur.type === "export_statement" && cur.children.some((child) => child.type === "type")) return false;
    cur = cur.parent;
  }
  return true;
}

// The declarations that hold an unparsed JSON value at this point of the walk.
type Taint = Set<number>;
function boundaryParses(root: Node): Node[] {
  const walk = new BoundaryWalk(root);
  walk.within(root);
  return walk.hits;
}

class BoundaryWalk {
  readonly hits: Node[] = [];
  private readonly taint: Taint = new Set();
  // Only these nodes make, move or use a value, and the walk goes from one to the next in source order.
  private readonly steps: Node[];
  private step = 0;
  private changed = new Map<number, boolean>();   // what the current branch changed, with the value before it

  constructor(root: Node) {
    this.steps = root.descendantsOfType(["if_statement", "variable_declarator", "assignment_expression", "as_expression"]);
  }

  within(part: Node | null): void {
    if (!part) return;
    const { next } = part.tree, { steps } = this;
    while (this.step < steps.length && steps[this.step]!.id < next[part.id]!) {
      const node = steps[this.step++]!;
      if (node.id < part.id) continue;   // in a part that has no value: the target of an assignment
      this.visit(node);
      while (this.step < steps.length && steps[this.step]!.id < next[node.id]!) this.step++;
    }
  }

  private mark(decl: number, tainted: boolean): void {
    if (!this.changed.has(decl)) this.changed.set(decl, this.taint.has(decl));
    if (tainted) this.taint.add(decl); else this.taint.delete(decl);
  }

  // The state at the end of the branch, for what it changed. The other branch starts from the same state.
  private branch(part: Node | null): Map<number, boolean> {
    const outer = this.changed;
    const changed = this.changed = new Map<number, boolean>();
    this.within(part);
    const after = new Map([...changed.keys()].map((decl) => [decl, this.taint.has(decl)]));
    for (const [decl, before] of changed) this.mark(decl, before);
    this.changed = outer;
    return after;
  }

  private visit(node: Node): void {
    if (node.type === "if_statement") {
      this.within(node.childForFieldName("condition"));
      const branches = [this.branch(node.childForFieldName("consequence")), this.branch(node.childForFieldName("alternative"))];
      for (const decl of new Set(branches.flatMap((after) => [...after.keys()]))) {
        const before = this.taint.has(decl);
        this.mark(decl, branches.some((after) => after.get(decl) ?? before));
      }
    } else if (node.type === "variable_declarator") {
      const value = node.childForFieldName("value"), type = node.childForFieldName("type");
      this.within(value);
      const tainted = exprTaint(value, this.taint);
      this.mark(node.id, tainted);
      if (tainted && type && !isUnknownAnnotation(type)) this.hits.push(node);
    } else if (node.type === "assignment_expression") {
      const right = node.childForFieldName("right"), left = node.childForFieldName("left");
      this.within(right);
      const decl = left?.type === "identifier" ? resolveBinding(left) : null;
      if (decl) this.mark(decl.id, exprTaint(right, this.taint));
    } else {
      const inner = node.namedChildren[0] ?? null;
      this.within(inner);
      if (exprTaint(inner, this.taint) && !isUnknownOnly(node)) this.hits.push(node);
    }
  }
}

function exprTaint(expr: Node | null, taint: Taint): boolean {
  if (!expr) return false;
  if (expr.type === "parenthesized_expression" || expr.type === "await_expression" || expr.type === "non_null_expression" || expr.type === "satisfies_expression" || expr.type === "as_expression") {
    return exprTaint(expr.namedChildren[0] ?? null, taint);
  }
  if (expr.type === "identifier") {
    const decl = resolveBinding(expr);
    return decl !== null && taint.has(decl.id);
  }
  if (expr.type === "member_expression") return exprTaint(expr.childForFieldName("object") ?? null, taint);
  if (isJsonParse(expr) || isJsonCall(expr)) return true;
  if (isParserCall(expr)) return false;
  return false;
}

function isUnknownOnly(node: Node): boolean {
  const type = node.namedChildren[node.namedChildren.length - 1];
  return type?.type === "predefined_type" && type.text === "unknown";
}

function isUnknownAnnotation(typeNode: Node): boolean {
  const inner = typeNode.type === "type_annotation" ? typeNode.namedChildren[0] : typeNode;
  return inner?.type === "predefined_type" && inner.text === "unknown";
}

function isJsonParse(expr: Node): boolean {
  const member = calledMember(expr);
  return member !== null && member.object.type === "identifier" && member.object.text === "JSON" && member.property === "parse";
}

function isJsonCall(expr: Node): boolean {
  const member = calledMember(expr);
  return member !== null && member.property === "json" && !isJsonParse(expr);
}

function isParserCall(expr: Node): boolean {
  if (expr.type !== "call_expression" || isJsonParse(expr)) return false;
  const fn = expr.childForFieldName("function");
  if (fn?.type === "identifier") return PARSERS.has(fn.text);
  return fn?.type === "member_expression" && PARSERS.has(fn.childForFieldName("property")?.text ?? "");
}

function calledMember(expr: Node): { object: Node; property: string } | null {
  if (expr.type !== "call_expression") return null;
  const fn = expr.childForFieldName("function");
  if (fn?.type !== "member_expression") return null;
  const object = fn.childForFieldName("object");
  const property = fn.childForFieldName("property")?.text;
  return object && property ? { object, property } : null;
}

function parameterSorts(root: Node): Node[] {
  const hits: Node[] = [];
  for (const call of root.descendantsOfType("call_expression")) {
    const member = calledMember(call);
    if (!member || (member.property !== "sort" && member.property !== "reverse")) continue;
    const object = unwrap(member.object);
    if (object?.type !== "identifier") continue;
    const decl = resolveBinding(object);
    if (decl && isParameter(decl)) hits.push(call);
  }
  return hits;
}

function mutableArrays(root: Node): Node[] {
  const hits: Node[] = [];
  for (const param of root.descendantsOfType(["required_parameter", "optional_parameter", "rest_parameter"])) {
    if (exportedParameter(param) && mutableArray(param.childForFieldName("type")) && !collects(param)) hits.push(param);
  }
  for (const prop of root.descendantsOfType("property_signature")) {
    if (exportedProperty(prop) && mutableArray(prop.childForFieldName("type"))) hits.push(prop);
  }
  return hits;
}

// A rest parameter is an array of its own, and an array that the function writes to is its output.
// Not sort and reverse: they change the order of the caller's array, which is what readonly prevents.
const ARRAY_WRITES = new Set(["push", "unshift", "pop", "shift", "splice", "fill", "copyWithin"]);
function collects(param: Node): boolean {
  const pattern = param.childForFieldName("pattern");
  if (pattern?.type !== "identifier") return pattern?.type === "rest_pattern";
  const fn = param.parent?.type === "formal_parameters" ? param.parent.parent : param.parent;
  const body = fn?.childForFieldName("body");
  return body?.descendantsOfType(["call_expression", "assignment_expression"]).some((node) => {
    const target = node.childForFieldName(node.type === "call_expression" ? "function" : "left");
    if (target?.childForFieldName("object")?.text !== pattern.text) return false;
    return node.type === "assignment_expression" || ARRAY_WRITES.has(target.childForFieldName("property")?.text ?? "");
  }) ?? false;
}

function mutableArray(typeNode: Node | null): boolean {
  const inner = typeNode?.type === "type_annotation" ? typeNode.namedChildren[0] ?? null : typeNode;
  if (!inner) return false;
  if (inner.type === "array_type") return true;
  if (inner.type === "readonly_type") return false;
  if (inner.type === "generic_type") return inner.namedChildren[0]?.text === "Array";
  if (inner.type === "union_type" || inner.type === "intersection_type" || inner.type === "parenthesized_type") return inner.namedChildren.some((child) => mutableArray(child));
  return false;
}

function exportedParameter(param: Node): boolean {
  const list = param.parent;
  const fn = list?.type === "formal_parameters" ? list.parent : list?.childForFieldName("parameter") === param ? list : null;
  return fn !== null && FUNCTIONS.has(fn.type) && fn.type !== "method_definition" && directlyExported(fn);
}

function exportedProperty(prop: Node): boolean {
  let cur: Node | null = prop.parent;
  while (cur) {
    if (cur.type === "interface_declaration" || cur.type === "type_alias_declaration") return cur.parent?.type === "export_statement";
    if (cur.type === "required_parameter" || cur.type === "optional_parameter" || cur.type === "rest_parameter") return exportedParameter(cur);
    if (NESTED_MEMBER.has(cur.type)) return false;
    cur = cur.parent;
  }
  return false;
}
// The array belongs to a nested object, a type argument or a function type, not to the exported shape.
const NESTED_MEMBER = new Set(["statement_block", "class_body", "property_signature", "type_arguments", "function_type", "method_signature"]);

function directlyExported(fn: Node): boolean {
  let cur: Node | null = fn.parent;
  while (cur) {
    if (cur.type === "export_statement") return true;
    if (cur.type === "statement_block" || cur.type === "class_body" || FUNCTIONS.has(cur.type)) return false;
    cur = cur.parent;
  }
  return false;
}

function rethrows(root: Node): Node[] {
  return root.descendantsOfType("throw_statement").filter((node) => inside(node, "catch_clause") && !hasCause(node) && !throwsCaughtAgain(node));
}

// The caught error, thrown again after other work, keeps its own stack. A catch that only throws it again has no purpose.
function throwsCaughtAgain(node: Node): boolean {
  const thrown = node.namedChildren[0];
  if (thrown?.type !== "identifier") return false;
  const clause = ancestors(node).find((item) => item.type === "catch_clause" && item.childForFieldName("parameter")?.text === thrown.text);
  const body = clause?.childForFieldName("body");
  if (!body || body.namedChildren.filter((child) => child.type !== "comment").every((child) => same(child, node))) return false;
  return !body.descendantsOfType("assignment_expression").some((write) => write.childForFieldName("left")?.text === thrown.text);
}

function hasCause(node: Node): boolean {
  const expr = node.namedChildren[0] ?? null;
  return expr !== null && objectHasCause(thrownObject(expr));
}

function thrownObject(expr: Node): Node | null {
  if (expr.type === "object") return expr;
  if (expr.type === "parenthesized_expression") return expr.namedChildren[0] ? thrownObject(expr.namedChildren[0]) : null;
  if (expr.type === "new_expression" || expr.type === "call_expression") {
    const args = expr.childForFieldName("arguments") ?? expr.namedChildren.find((child) => child.type === "arguments");
    return args?.namedChildren.find((child) => child.type === "object" && objectHasCause(child)) ?? null;
  }
  return null;
}

function objectHasCause(object: Node | null): boolean {
  if (!object || object.type !== "object") return false;
  return object.namedChildren.some((child) => {
    if (child.type === "shorthand_property_identifier") return child.text === "cause";
    const key = child.type === "pair" ? child.childForFieldName("key") ?? child.namedChildren[0] : null;
    return key?.text === "cause";
  });
}

function interfacePrefix(root: Node): Node[] {
  return root.descendantsOfType("interface_declaration").filter((node) => /^I[A-Z]/.test(node.childForFieldName("name")?.text ?? node.namedChildren.find((child) => child.type === "type_identifier")?.text ?? ""));
}

function booleanModes(root: Node): Node[] {
  const hits: Node[] = [];
  for (const decl of root.descendantsOfType(["interface_declaration", "type_alias_declaration"])) {
    if (decl.parent?.type !== "export_statement") continue;
    const body = decl.childForFieldName("body") ?? decl.childForFieldName("value") ?? decl.namedChildren.find((child) => child.type === "interface_body" || child.type === "object_type" || child.type === "union_type");
    if (!body || body.type === "union_type" || body.type === "intersection_type" || (body.type !== "interface_body" && body.type !== "object_type")) continue;
    const flags = body.namedChildren.filter((child) => child.type === "property_signature" && isBoolean(child.childForFieldName("type")));
    if (flags.length >= 2) hits.push(decl.childForFieldName("name") ?? decl);
  }
  return hits;
}

function isBoolean(typeNode: Node | null): boolean {
  const inner = typeNode?.type === "type_annotation" ? typeNode.namedChildren[0] : typeNode;
  return inner?.type === "predefined_type" && inner.text === "boolean";
}

const DECLARED = {};
function ambient(node: Node, root: Node): boolean {
  const declared = root.tree.memo(DECLARED, () => new Set(root.descendantsOfType("declare").map((word) => word.parent!.id)));
  return ancestors(node).some((item) => item.type === "ambient_declaration" || declared.has(item.id));
}

function inside(node: Node, type: string): boolean {
  return ancestors(node).some((item) => item.type === type);
}

function ancestors(node: Node): Node[] {
  const found: Node[] = [];
  let cur: Node | null = node;
  while (cur) {
    found.push(cur);
    cur = cur.parent;
  }
  return found;
}

function resolveBinding(use: Node): Node | null {
  let cur: Node | null = use.parent;
  while (cur) {
    const found = declaredHere(cur, use);
    if (found) return found;
    cur = cur.parent;
  }
  return null;
}

function same(left: Node | null, right: Node | null): boolean {
  return left !== null && right !== null && left.id === right.id;
}

function declaredHere(scope: Node, use: Node): Node | null {
  const name = use.text;
  if (FUNCTIONS.has(scope.type)) {
    const params = scope.childForFieldName("parameters");
    const single = scope.childForFieldName("parameter");
    for (const param of params ? params.namedChildren : single ? [single] : []) {
      if (binds(param.childForFieldName("pattern") ?? param, name) && !contains(param, use)) return param;
    }
  }
  if (scope.type === "catch_clause") {
    const param = scope.namedChildren.find((child) => child.type === "identifier" || PATTERNS.has(child.type));
    if (param && binds(param, name) && !contains(param, use)) return param;
  }
  if (scope.type === "for_statement" || scope.type === "for_in_statement") {
    const header = loopBinding(scope, name);
    if (header) return header;
  }
  if (scope.type === "statement_block" || scope.type === "program" || scope.type === "switch_body") {
    return blockBindings(scope).get(name) ?? null;
  }
  return null;
}

// A block binding covers its whole block: a function above `let x`, or in its own initial value, still writes that x.
// The first declaration of a name holds. One pass per block, because every use in it asks.
const BLOCKS = {};
function blockBindings(scope: Node): Map<string, Node> {
  const blocks = scope.tree.memo(BLOCKS, () => new Map<number, Map<string, Node>>());
  let bindings = blocks.get(scope.id);
  if (!bindings) {
    bindings = new Map();
    const statements = scope.type === "switch_body" ? scope.namedChildren.flatMap((clause) => clause.namedChildren) : scope.namedChildren;
    for (const [name, decl] of statements.flatMap(statementBindings)) if (!bindings.has(name)) bindings.set(name, decl);
    blocks.set(scope.id, bindings);
  }
  return bindings;
}

function loopBinding(scope: Node, name: string): Node | null {
  if (scope.type === "for_statement") {
    const init = scope.namedChildren.find((child) => child.type === "lexical_declaration");
    return (init && declarators(init).find(([bound]) => bound === name)?.[1]) ?? null;
  }
  const left = declaresLoopBinding(scope) ? scope.childForFieldName("left") : null;
  return binds(left, name) ? left : null;
}

type Binding = [name: string, decl: Node];
function statementBindings(stmt: Node): Binding[] {
  if (stmt.type === "lexical_declaration") return declarators(stmt);
  if (stmt.type === "import_statement") return importBindings(stmt);
  if (stmt.type === "export_statement") {
    const inner = stmt.namedChildren.find((child) => child.type === "lexical_declaration");
    return inner ? declarators(inner) : [];
  }
  if (stmt.type === "function_declaration" || stmt.type === "class_declaration") {
    const id = stmt.childForFieldName("name");
    return id ? [[id.text, id]] : [];
  }
  return [];
}

function declarators(decl: Node): Binding[] {
  return decl.namedChildren.filter((child) => child.type === "variable_declarator")
    .flatMap((declarator) => boundNames(declarator.childForFieldName("name")).map((name): Binding => [name, declarator]));
}

function importBindings(stmt: Node): Binding[] {
  const found = stmt.descendantsOfType("import_specifier").flatMap((spec): Binding[] => {
    const local = spec.childForFieldName("alias") ?? spec.childForFieldName("name");
    return local ? [[local.text, spec]] : [];
  });
  const clause = stmt.namedChildren.find((child) => child.type === "import_clause");
  const space = stmt.descendantsOfType("namespace_import")[0];
  for (const from of [clause, space]) {
    const id = from?.namedChildren.find((child) => child.type === "identifier");
    if (id) found.push([id.text, id]);
  }
  return found;
}

function binds(pattern: Node | null, name: string): boolean {
  return boundNames(pattern).includes(name);
}

function boundNames(pattern: Node | null): string[] {
  if (!pattern) return [];
  if (pattern.type === "identifier" || pattern.type === "shorthand_property_identifier_pattern") return [pattern.text];
  if (pattern.type === "rest_pattern" || pattern.type === "assignment_pattern" || pattern.type === "object_assignment_pattern") return boundNames(pattern.namedChildren[0] ?? null);
  if (pattern.type === "pair_pattern") return boundNames(pattern.namedChildren[pattern.namedChildren.length - 1] ?? null);
  if (pattern.type === "object_pattern" || pattern.type === "array_pattern") return pattern.namedChildren.flatMap(boundNames);
  return [];
}

function contains(node: Node, use: Node): boolean {
  return node.startIndex <= use.startIndex && use.endIndex <= node.endIndex;
}

function unwrap(node: Node | null): Node | null {
  let cur = node;
  while (cur && (cur.type === "parenthesized_expression" || cur.type === "non_null_expression")) cur = cur.namedChildren[0] ?? null;
  return cur;
}

function isParameter(node: Node): boolean {
  return node.type === "required_parameter" || node.type === "optional_parameter" || node.type === "rest_parameter";
}
