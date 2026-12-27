import { compareVersions, ENGINE_VERSION } from "./product.ts";
import type { Files, LibrarySource } from "./types.ts";

let full: Files | undefined;
let data: Files | undefined;
const packs = new Map<string, Files | null>();
let versions: LibrarySource[] | undefined;

function flat(fixtures: boolean): Files {
  const cached = fixtures ? full : data;
  if (cached) return cached;
  const files = fixtures ? (require("./fixture-replay.ts") as typeof import("./fixture-replay.ts")).libraryFixtures()
    : (require("./library-assets.ts") as typeof import("./library-assets.ts")).libraryPolicy();
  if (fixtures) full = files; else data = files;
  return files;
}

export function librarySource(ns: string, fixtures = false): Files | null {
  const key = `${fixtures ? "f" : "p"}:${ns}`;
  if (packs.has(key)) return packs.get(key)!;
  const files = flat(fixtures), prefix = `${ns}/`, pack: Files = {};
  for (const [path, text] of Object.entries(files)) if (path.startsWith(prefix)) pack[path.slice(prefix.length)] = text;
  const result = pack["source.json"] === undefined ? null : pack;
  packs.set(key, result);
  return result;
}

export function librarySources(): LibrarySource[] {
  if (versions) return versions;
  const files = flat(false), list: LibrarySource[] = [];
  for (const [path, text] of Object.entries(files)) {
    if (!path.endsWith("/source.json") || path.indexOf("/") !== path.length - "source.json".length - 1) continue;
    list.push({ ns: path.slice(0, path.indexOf("/")), kind: "library", version: (JSON.parse(text) as { version: string }).version });
  }
  versions = list.sort((a, b) => a.ns.localeCompare(b.ns));
  return versions;
}

// A project pin newer than the bundled pack this engine carries is never proposed as a downgrade:
// the line to print instead, or null when the bundled version is not older.
export function newerPin(ns: string, pinned: string, bundled: string): string | null {
  return ENGINE_VERSION.test(pinned) && compareVersions(pinned, bundled) > 0 ? `${ns} ${pinned} is newer than this engine's ${bundled}; update the engine (pregate update) or approve with the engine that prepared it` : null;
}
