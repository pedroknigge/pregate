import { libraryPackHashes, libraryPins, packedLibrary } from "./disk.ts" with { type: "macro" };
import type { LibrarySource } from "./types.ts";

// Keep the literal inside a factory: Bun hoists module constants out of lazy require
// initializers. A hook that never queries a library must not construct it. The fixtures are in
// fixture-replay.ts.
export function libraryPolicy(): Record<string, string> {
  return packedLibrary();
}

// One content hash per bundled pack, inlined so admission can skip reconstructing the packs.
export function libraryContentHashes(): Record<string, string> {
  return libraryPackHashes();
}

// Inlined too: a list of the packs and their versions unpacks nothing.
export function libraryVersions(): LibrarySource[] {
  return libraryPins();
}
