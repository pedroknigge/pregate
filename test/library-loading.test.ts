import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Lang, parse } from "@ast-grep/napi";
import { packedLibrary, readTree } from "../src/disk.ts";
import { librarySource, librarySources } from "../src/library.ts";
import { removeTree } from "./remove-tree.ts";

test.each(["readable", "minified"])("bundled library constructs policy and fixtures only at first lookup (%s)", async variant => {
  const area = mkdtempSync(join(tmpdir(), "pregate-library-loading-"));
  await inScratch(area, async () => {
    const entry = join(area, "entry.ts");
    writeFileSync(entry, `import { librarySource, librarySources } from ${JSON.stringify(join(import.meta.dir, "../src/library.ts"))};
const counts = () => [globalThis.policyConstructions ?? 0, globalThis.fixtureConstructions ?? 0];
const observed = [counts()];
const sources = librarySources(); observed.push(counts());
librarySource("typescript"); observed.push(counts());
const fixtures = librarySource("typescript", true); observed.push(counts());
librarySources(); librarySource("typescript", true); observed.push(counts());
console.log(JSON.stringify({ observed, sources: sources.length, fixtures: Object.keys(fixtures).some(path => path.includes("/fixtures/")),
  each: sources.filter(({ ns }) => Object.keys(librarySource(ns, true)).some(path => path.includes("/fixtures/"))).length }));
`);
    const built = await Bun.build({ entrypoints: [entry], target: "bun", minify: variant === "minified" });
    expect(built.success, JSON.stringify(built.logs)).toBe(true);
    const code = await built.outputs[0]!.text();
    const root = parse(Lang.JavaScript, code).root();
    // Observe the actual emitted literals after bundling, so instrumentation cannot
    // change Bun's decision to hoist their initializers out of a lazy module.
    // The pack maps are the literals whose angular entry is compressed text; the hash map has 64 characters.
    const literals = root.findAll({ rule: { kind: "pair", has: { field: "key", regex: '^"?angular"?$' } } })
      .map(pair => ({ map: pair.parent()!, size: pair.text().length })).filter(({ size }) => size > 200);
    expect(literals).toHaveLength(2);
    const policySize = packedLibrary().angular!.length;
    const edits = literals.map(({ map, size }) => {
      const counter = Math.abs(size - policySize) < 20 ? "policyConstructions" : "fixtureConstructions";
      return map.replace(`(globalThis.${counter} = (globalThis.${counter} ?? 0) + 1, ${map.text()})`);
    });
    const executable = join(area, "observed.js");
    writeFileSync(executable, root.commitEdits(edits));
    const run = Bun.spawnSync([process.execPath, executable], { stdout: "pipe", stderr: "pipe" });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    expect(JSON.parse(run.stdout.toString())).toEqual({
      observed: [[0, 0], [0, 0], [1, 0], [1, 1], [1, 1]], sources: 50, fixtures: true, each: 50,
    });
  });
}, 60_000); // Bun.build of the whole library alone takes ~5 s on a Windows runner.

test("a bundled pack is unpacked to exactly the files of its folder, in the same order", () => {
  const shipped = (ns: string, fixtures: boolean) => Object.entries(readTree(join(import.meta.dir, "../packs", ns), fixtures))
    .filter(([path]) => /^(source\.json$|checks\/|methodologies\/)/.test(path));
  const same = (ns: string, fixtures: boolean) => JSON.stringify(Object.entries(librarySource(ns, fixtures)!)) === JSON.stringify(shipped(ns, fixtures));
  expect(librarySources().filter(({ ns }) => !same(ns, false))).toEqual([]);
  expect(["typescript", "nextjs", "go", "rust"].filter((ns) => !same(ns, true))).toEqual([]);
  expect(librarySource("no-such-pack")).toBeNull();
  expect(librarySource("constructor", true)).toBeNull();
});

async function inScratch(dir: string, use: () => Promise<void>): Promise<void> {
  try { await use(); } finally { removeTree(dir); }
}
