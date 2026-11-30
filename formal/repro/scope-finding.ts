// Direct reproduction of the exclusion-scanner counterexample found by
// formal/python/scope_model.py.  Run:
//   bun formal/repro/scope-finding.ts
//
// The model and this script use the real src/scope.ts and src/paths.ts code.
// Before the fix, a wildcard-first layer glob defeated dropsLayer(), so
// detectExclusions() proposed an exclusion that hid a file the layer map
// claimed. This script is the regression reproduction: the fixed scanner
// proposes nothing for that glob.

import { detectExclusions, type ExcludeFacts } from "../../src/scope.ts";
import { inScope, layerOf } from "../../src/paths.ts";
import type { Lock } from "../../src/types.ts";

const dirs = [
  { path: "src", files: 1, generatedHeaders: 0, minified: 0, protobuf: 0, complete: true },
  { path: "src/domain", files: 1, generatedHeaders: 1, minified: 0, protobuf: 0, complete: true },
  { path: "lib", files: 1, generatedHeaders: 0, minified: 0, protobuf: 0, complete: true },
];

const facts: ExcludeFacts = {
  dirs,
  ignored: [],
  submodules: [],
  layerGlobs: ["**/domain/**"],
  excludeGlobs: [],
  cargoDirs: [],
};

const found = detectExclusions(facts);
console.log("wildcard-first layer glob:", JSON.stringify(found));

const lock = {
  scope: { include: ["**"], exclude: found.map((item) => item.glob) },
  layers: {
    domain: { paths: ["**/domain/**"], mayImport: [], kind: "core" },
    lib: { paths: ["lib/**"], mayImport: ["domain"], kind: "adapter" },
    main: { paths: ["app/**"], mayImport: ["*"], kind: "main" },
  },
} as unknown as Lock;

for (const file of ["src/domain/a.ts", "src/domain/b.ts", "lib/c.ts"]) {
  console.log(`${file}: layer=${layerOf(lock, file)} inScope=${inScope(lock, file)}`);
}

const rooted = detectExclusions({ ...facts, layerGlobs: ["src/domain/**"] });
console.log("rooted layer glob:", JSON.stringify(rooted));

const bare = detectExclusions({ ...facts, layerGlobs: ["**"] });
console.log("bare ** layer glob:", JSON.stringify(bare));
