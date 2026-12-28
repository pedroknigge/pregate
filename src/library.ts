import { unpack } from "./disk.ts";
import { compareVersions, ENGINE_VERSION } from "./product.ts";
import type { Files, LibrarySource } from "./types.ts";

const packs = new Map<string, Files | null>();
let versions: LibrarySource[] | undefined;

export function librarySource(ns: string, fixtures = false): Files | null {
  const key = `${fixtures ? "f" : "p"}:${ns}`;
  const known = packs.get(key);
  if (known !== undefined) return known;
  const files = fixtures ? withFixtures(ns) : bundled<string>(policyPacks().libraryPolicy(), ns);
  packs.set(key, files);
  return files;
}

function policyPacks(): typeof import("./library-assets.ts") {
  return require("./library-assets.ts") as typeof import("./library-assets.ts");
}

function bundled<T extends string | null>(all: Record<string, string>, ns: string): Record<string, T> | null {
  return Object.hasOwn(all, ns) ? unpack<T>(all[ns]!) : null;
}

// A fixture pack names each policy file as null; its text is in the policy pack.
function withFixtures(ns: string): Files | null {
  const { libraryFixtures } = require("./fixture-replay.ts") as typeof import("./fixture-replay.ts");
  const files = bundled<string | null>(libraryFixtures(), ns), policy = librarySource(ns);
  return files && policy && Object.fromEntries(Object.entries(files).map(([path, text]) => [path, text ?? policy[path]!]));
}

export function librarySources(): LibrarySource[] {
  return versions ??= policyPacks().libraryVersions().sort((a, b) => a.ns.localeCompare(b.ns));
}

// A project pin newer than the bundled pack this engine carries is never proposed as a downgrade:
// the line to print instead, or null when the bundled version is not older.
export function newerPin(ns: string, pinned: string, bundled: string): string | null {
  return ENGINE_VERSION.test(pinned) && compareVersions(pinned, bundled) > 0 ? `${ns} ${pinned} is newer than this engine's ${bundled}; update the engine (pregate update) or approve with the engine that prepared it` : null;
}
