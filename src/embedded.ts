import { builtinContentHash as hashBuiltin, installEvaluator, libraryPackHashes, readAssets, readCatalog, readDemo, readLibrary } from "./disk.ts" with { type: "macro" };
import type { Files } from "./types.ts";

// Bun 1.4 leaves a macro call unreplaced when one static import graph reaches its module twice, so
// consumers `require` this module during evaluation. Keep the literals inside factories: Bun hoists module
// constants out of lazy require initializers, and a hook that never queries a library must not construct one.
// The macro functions resolve the repository from their own file, so a test can chdir first.
export function builtinCatalog(): Files {
  return readCatalog();
}

// Inlined at bundle time so a hook can name the catalog bytes without parsing them.
export function builtinContentHash(): string {
  return hashBuiltin();
}

// The rules of the bundled packs, without fixtures (see library-assets.ts).
export function libraryPolicy(): Files {
  return readLibrary(false);
}

// One content hash per bundled pack, inlined so admission can skip reconstructing the packs.
export function libraryContentHashes(): Record<string, string> {
  return libraryPackHashes();
}
export function installAssets(): Files {
  return readAssets();
}
export function demoFiles(): Files {
  return readDemo();
}
export function evaluator(): string {
  return installEvaluator();
}
