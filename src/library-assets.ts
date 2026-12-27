import { readLibrary } from "./disk.ts" with { type: "macro" };
import type { Files } from "./types.ts";

// The fixtures of the packs have a module of their own. A run from source expands every macro of a
// module it loads, and this one reads some 16,000 files that only a pack test asks for.
export function libraryFixtures(): Files {
  return readLibrary();
}
