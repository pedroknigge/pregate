import { beforeAll, expect, test } from "bun:test";
import * as fc from "fast-check";
import { BUILTIN } from "../../src/assets.ts";
import { compile } from "../../src/compile.ts";
import { analyze } from "../../src/evaluate.ts";
import { clock, grammars, VERSIONS } from "../../src/gate.ts";
import { librarySource } from "../../src/library.ts";
import type { Lock, Preset } from "../../src/types.ts";
import { importSource, propertyOptions } from "./generators.ts";

// CA-DEP-002 scopes @layers:core and bans `next`. A saved map may still call the Next.js app
// router core. Delivery files (route, page, actions, Pages API, middleware, proxy) are outside the
// rule; a core file is not. The property generates both sides and every import form the primitive
// sees, then runs the real architecture lock through `analyze`.
const RULE = "architecture/CA-DEP-002";
let lock!: Lock;

beforeAll(async () => {
  await grammars();
  const files = librarySource("architecture");
  if (files === null) throw new Error("architecture library is missing");
  const version = (JSON.parse(files["source.json"]!) as { version: string }).version;
  const preset: Preset = {
    name: "property-clean-architecture-next",
    version: "1.0.0",
    engine: VERSIONS.engine,
    sources: [
      { ns: "core", kind: "builtin", version: VERSIONS.core },
      { ns: "architecture", kind: "library", version },
    ],
    methodologies: ["architecture/clean-architecture"],
    enforcement: "enforce",
    layers: {
      domain: { paths: ["src/domain/**"], mayImport: [], kind: "core" },
      app: { paths: ["src/app/**", "app/**"], mayImport: ["domain"], kind: "core" },
      core: { paths: ["src/core/**"], mayImport: [], kind: "core" },
      edge: {
        paths: ["middleware.ts", "src/middleware.ts", "proxy.ts", "src/proxy.ts", "src/pages/**", "pages/**"],
        mayImport: [],
        kind: "core",
      },
    },
  };
  const out = compile(JSON.stringify(preset), (source) => source.kind === "builtin" ? BUILTIN : librarySource(source.ns), VERSIONS);
  if ("errors" in out) throw new Error(out.errors.join("\n"));
  lock = out.lock;
});

function rules(path: string, source: string): string[] {
  const out = analyze(lock, "pre", path, source, { now: clock, read: () => null });
  if ("cause" in out) throw new Error(out.cause);
  return out.violations.map((finding) => finding.rule);
}

const segment = fc.constantFrom("admin", "billing", "orders", "api", "dashboard", "reports");
const coreName = fc.constantFrom("policy", "order", "service", "model", "helper", "checkout");

const deliveryPath = fc.oneof(
  fc.tuple(fc.constantFrom("src/app", "app"), segment, fc.constantFrom(
    "route.ts", "route.tsx", "page.tsx", "layout.tsx", "template.tsx", "loading.tsx",
    "error.tsx", "not-found.tsx", "default.tsx", "global-error.tsx",
  )).map(([root, name, file]) => `${root}/${name}/${file}`),
  fc.tuple(fc.constantFrom("src/app", "app"), segment, fc.constantFrom("save", "submit", "load"))
    .map(([root, name, action]) => `${root}/${name}/actions/${action}.ts`),
  fc.constantFrom(
    "src/pages/api/health.ts", "pages/api/admin/route.ts", "middleware.ts", "src/middleware.ts", "proxy.ts", "src/proxy.ts",
  ),
);

const corePath = fc.oneof(
  fc.tuple(fc.constantFrom("src/core", "src/domain"), coreName).map(([root, name]) => `${root}/${name}.ts`),
  fc.tuple(fc.constantFrom("src/app", "app"), segment, coreName).map(([root, name, file]) => `${root}/${name}/${file}.ts`),
  fc.tuple(segment, coreName).map(([name, file]) => `src/domain/${name}/${file}.ts`),
  fc.tuple(fc.constantFrom("src/core", "src/domain"), segment, fc.constantFrom("middleware", "policy"))
    .map(([root, name, file]) => `${root}/${name}/${file}.ts`),
);

const classified = fc.oneof(
  deliveryPath.map((path) => ({ path, delivery: true })),
  corePath.map((path) => ({ path, delivery: false })),
);
const specifier = fc.constantFrom(
  "next", "next/server", "next/headers", "next/navigation", "next/cache", "next/link", "next/image", "next/font/google",
);
const form = fc.constantFrom("named", "namespace", "default", "require", "dynamic", "type");

test("CA-DEP-002: delivery files may import next/server, core files may not", () => {
  fc.assert(fc.property(classified, specifier, form, (target, spec, importForm) => {
    const found = rules(target.path, importSource(spec, importForm));
    const context = `${target.path} ${spec} ${importForm}`;
    if (target.delivery) expect(found, context).not.toContain(RULE);
    else expect(found, context).toContain(RULE);
  }), propertyOptions);
});
