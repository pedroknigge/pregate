import { beforeAll, expect, test } from "bun:test";
import * as fc from "fast-check";
import { fixtureLock } from "../../src/compile.ts";
import { analyze } from "../../src/evaluate.ts";
import { clock, grammars } from "../../src/gate.ts";
import { librarySource } from "../../src/library.ts";
import type { Check } from "../../src/types.ts";
import { propertyOptions } from "./generators.ts";

// NEXT-SEGMENT-001 flagged params.kind inside defineRoute after the wrapper had already awaited
// the segment Promise. The property generates a field and one of four forms: the wrapper and an
// awaited destructure are resolved; a direct read and an unawaited destructure are not.
const RULE = "nextjs/data/no-sync-segment-params";
let check!: Check;

beforeAll(async () => {
  await grammars();
  const files = librarySource("nextjs");
  if (files === null) throw new Error("nextjs library is missing");
  check = JSON.parse(files["checks/data/no-sync-segment-params/check.json"]!) as Check;
});

function findings(source: string): string[] {
  const out = analyze(fixtureLock(check, {}, undefined), "pre", "src/app/api/item/[id]/route.ts", source, { now: clock, read: () => null });
  if ("cause" in out) throw new Error(out.cause);
  return out.violations.map((finding) => finding.rule);
}

function sourceFor(form: string, field: string, method: string): string {
  switch (form) {
    case "defineRoute": return `import { defineRoute } from "@/kernel/app/define-route";

export const ${method} = defineRoute({
  handler: async ({ params }) => {
    const value = params.${field};
    return Response.json({ value });
  },
});
`;
    case "await-destructure": return `export async function ${method}(_request: Request, props: Promise<{ params: { ${field}: string } }>) {
  const { params } = await props;
  return Response.json({ value: params.${field} });
}
`;
    case "sync-param": return `export async function ${method}(_request: Request, { params }: { params: Promise<{ ${field}: string }> }) {
  return Response.json({ value: params.${field} });
}
`;
    case "sync-destructure": return `export async function ${method}(_request: Request, props: { params: Promise<{ ${field}: string }> }) {
  const { params } = props;
  return Response.json({ value: params.${field} });
}
`;
    default: throw new Error(`unknown form: ${form}`);
  }
}

const form = fc.constantFrom("defineRoute", "await-destructure", "sync-param", "sync-destructure");
const field = fc.constantFrom("id", "kind", "slug", "key");
const method = fc.constantFrom("GET", "POST", "PUT", "PATCH");

test("NEXT-SEGMENT-001: defineRoute and awaited params are resolved; sync reads still deny", () => {
  fc.assert(fc.property(form, field, method, (shape, name, verb) => {
    const resolved = shape === "defineRoute" || shape === "await-destructure";
    const found = findings(sourceFor(shape, name, verb));
    const context = `${shape} params.${name} ${verb}`;
    if (resolved) expect(found, context).not.toContain(RULE);
    else expect(found, context).toContain(RULE);
  }), propertyOptions);
});
