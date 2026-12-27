import { beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { setUpGrammars } from "../src/assets.ts";
import { errorIn, parse } from "../src/ts.ts";
import { removeTree } from "./remove-tree.ts";

beforeAll(setUpGrammars);

test("reported contextual syntax agrees with the pinned TypeScript compiler on valid and missing-type controls", () => {
  const area = mkdtempSync(join(tmpdir(), "pregate-contextual-compiler-"));
  const cases: [string, boolean][] = [
    ["test/fixtures/parser-contextual/using-newline-control.ts.fixture", true],
    ["test/fixtures/parser-contextual/using-newline-invalid.ts.fixture", false],
    ["test/fixtures/parser-contextual/pinia-parser-control.ts.fixture", true],
    ["test/fixtures/parser-contextual/pinia-parser-invalid.ts.fixture", false],
  ];
  compilerAgreement(area, cases);
});

function compilerAgreement(area: string, cases: [string, boolean][]): void {
  try {
    for (const ext of ["ts", "tsx"]) for (const [source, valid] of cases) {
      const text = readFileSync(source, "utf8"), path = join(area, `control.${ext}`);
      writeFileSync(path, text);
      const result = Bun.spawnSync([process.execPath, resolve("node_modules/typescript/bin/tsc"), "--ignoreConfig", "--noEmit",
        "--strict", "--skipLibCheck", "--target", "es2022", "--jsx", "preserve", path], { stdout: "pipe", stderr: "pipe" });
      // TypeScript 7 ends with 2, not 1, when it found errors and wrote nothing because of --noEmit.
      expect(result.exitCode, `${source}: ${result.stdout.toString()}${result.stderr.toString()}`).toBe(valid ? 0 : 2);
      if (!valid) expect(result.stdout.toString()).toContain("TS1110: Type expected.");
      const parsed = parse(path, text);
      expect(errorIn(parsed, null) === null).toBe(valid);
      expect(parsed.root.text).toBe(text);
      parsed.root.tree.delete();
    }
  } finally { removeTree(area); }
}

// Each line failed with a syntax error before, although the TypeScript compiler accepts it. `ast` names a node the tree must hold.
const ACCEPTED: [source: string, ast: string][] = [
  ["export const p = String.raw`C:\\users\\x \\d{4}`;", "escape_sequence"],
  ["export type A = `a\\n\\`${string}`;", "template_literal_type"],
  ["export * from \"./b\" with { type: \"json\" };", "import_attribute"],
  ["export type { D } from \"./b\" with { \"resolution-mode\": \"import\" };", "import_attribute"],
  ["import defer * as ns from \"./b\";", "namespace_import"],
  ["export class A { static accessor q = 1; accessor = 2; private static override accessor r = 3; }", "public_field_definition"],
  ["export class A { static [k: string]: 1; static readonly [k: number]: 1; }", "index_signature"],
  ["export abstract class A { abstract override x: string; }", "override_modifier"],
  ["export type A = [spoken: string, symbol: string, any?: 1];", "required_parameter"],
  ["export type A = Extract<import(\"./b\").B[\"c\"][number], { t: 1 }>;", "lookup_type"],
  ["export type A = keyof import(\"./b\").B;", "index_type_query"],
  ["export interface A extends import(\"./b\").B<1> {}", "extends_type_clause"],
  ["for (using x of y) {}", "for_in_statement"],
  ["for await (await using x of y) {}", "for_in_statement"],
  ["using x: T = f();", "lexical_declaration"],
  ["export const a = using(x);", "call_expression"],
];

test("valid TypeScript that the grammar rejected parses in both dialects", () => {
  for (const ext of ["ts", "tsx"]) for (const [source, ast] of ACCEPTED) {
    const parsed = parse(`a.${ext}`, source);
    expect(errorIn(parsed, null), `${ext}: ${source}`).toBeNull();
    expect(parsed.root.descendantsOfType(ast).length, `${ext}: ${source}`).toBeGreaterThan(0);
    parsed.root.tree.delete();
  }
});

test("names that are also new keywords stay names, and broken forms stay errors", () => {
  const valid = ["import defer from \"x\";", "import defer, { a } from \"x\";", "import defer = require(\"x\");", "const accessor = 1; accessor(using); using = 2;", "using\nx = 1", "for (using of y) {}"];
  for (const source of valid) {
    const parsed = parse("a.ts", source);
    expect(errorIn(parsed, null), source).toBeNull();
    expect(parsed.root.descendantsOfType("lexical_declaration").length, source).toBe(source.startsWith("const") ? 1 : 0);
    parsed.root.tree.delete();
  }
  for (const source of ["using x;", "type A = import(\"b\").B[;", "export * from \"b\" with;", "class A { static accessor = ; }", "type A = [symbol: ];"]) {
    const parsed = parse("a.ts", source);
    expect(errorIn(parsed, null), source).toBe(1);
    parsed.root.tree.delete();
  }
});

test("a using declaration is a declaration and not an assignment", () => {
  const parsed = parse("a.ts", "await using x = f(), y = g();");
  expect(parsed.root.descendantsOfType("assignment_expression")).toEqual([]);
  expect(parsed.root.descendantsOfType("variable_declarator").map((node) => node.childForFieldName("name")!.text)).toEqual(["x", "y"]);
  parsed.root.tree.delete();
});
