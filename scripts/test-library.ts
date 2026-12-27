// Every fixture of every bundled pack, as `rules test --library` runs them, before a release build.
// One process reads the 17,000 pack files one time; a process per pack read all of them fifty times.
// An approval trusts this run: it does not run these fixtures again on the user's machine (src/contract.ts).
import { clock, grammars } from "../src/gate.ts";
import { librarySource, librarySources } from "../src/library.ts";
import { testPack } from "../src/packs.ts";

await grammars();
const sources = librarySources();
const failed = sources.flatMap(({ ns }) => testPack(librarySource(ns, true)!, clock));
if (failed.length > 0) throw new Error(`bundled packs failed their fixtures:\n${failed.join("\n")}`);
console.log(`ok: every fixture of ${sources.length} bundled packs`);
