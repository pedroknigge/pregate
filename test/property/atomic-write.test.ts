import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeAtomic } from "../../src/disk.ts";
import { propertyOptions } from "./generators.ts";

// `writeAtomic` writes beside the destination and renames. When the destination is a directory,
// the rename fails after the temporary file exists; the failure path must remove that file.
test("a failed atomic write leaves no temporary file", () => {
  fc.assert(fc.property(
    fc.string({ maxLength: 300 }),
    fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/),
    (text, name) => {
      const root = mkdtempSync(join(tmpdir(), "pregate-property-atomic-"));
      try {
        const destination = join(root, name);
        mkdirSync(destination);
        expect(() => writeAtomic(destination, text)).toThrow();
        expect(readdirSync(root).filter((entry) => entry.includes(".tmp"))).toEqual([]);
        expect(statSync(destination).isDirectory()).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  ), propertyOptions);
});
