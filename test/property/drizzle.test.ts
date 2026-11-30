import { beforeAll, expect, test } from "bun:test";
import * as fc from "fast-check";
import { fixtureLock } from "../../src/compile.ts";
import { analyze } from "../../src/evaluate.ts";
import { clock, grammars } from "../../src/gate.ts";
import { librarySource } from "../../src/library.ts";
import type { Check } from "../../src/types.ts";
import { propertyOptions } from "./generators.ts";

// DRIZ-RAW-001 flagged a plus that only builds a value inside a sql template parameter. Drizzle
// binds that interpolation. The same plus in a string or a plain template passed to `.execute`
// is SQL concatenation and still denies.
const RULE = "drizzle/queries/no-sql-concat";
let check!: Check;

beforeAll(async () => {
  await grammars();
  const files = librarySource("drizzle");
  if (files === null) throw new Error("drizzle library is missing");
  check = JSON.parse(files["checks/queries/no-sql-concat/check.json"]!) as Check;
});

function findings(source: string): string[] {
  const out = analyze(fixtureLock(check, {}, undefined), "pre", "src/budget/contingency.ts", source, { now: clock, read: () => null });
  if ("cause" in out) throw new Error(out.cause);
  return out.violations.map((finding) => finding.rule);
}

const placement = fc.constantFrom("inside", "outside");
const prefix = fc.stringMatching(/^[a-z][a-z0-9:_-]{0,12}$/).map((value) => `d2d-${value}`);
const value = fc.constantFrom("canonicalId", "id", "userId", "accountKey");
const quote = fc.constantFrom('"', "'", "`");

test("DRIZ-RAW-001: a plus inside a sql template parameter is bound; outside it is concatenation", () => {
  fc.assert(fc.property(placement, prefix, value, quote, (where, text, name, mark) => {
    const literal = `${mark}${text}${mark}`;
    const source = where === "inside"
      ? `return db.execute(sql\`select \${${literal} + ${name}}\`);`
      : `return db.execute(${literal} + ${name});`;
    const found = findings(source);
    const context = `${where} ${literal} + ${name}`;
    if (where === "inside") expect(found, context).not.toContain(RULE);
    else expect(found, context).toContain(RULE);
  }), propertyOptions);
});
