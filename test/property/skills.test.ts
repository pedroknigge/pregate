import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installSkill, skillFiles, skillProblems, skillProblemSummary } from "../../src/skill.ts";
import { propertyOptions } from "./generators.ts";

// Doctor names one cause, not one line per harness home: setup rewrites every copy, so the exact
// paths add noise without a different action. The property breaks N of the seven homes (missing or
// stale) and asserts one summary line with that count and no path.
const HOMES = ["HOME", "USERPROFILE", "CODEX_HOME", "GROK_HOME", "OPENCODE_CONFIG_DIR"] as const;

test("N missing or stale skill homes produce one summary line", () => {
  const area = mkdtempSync(join(tmpdir(), "pregate-property-skills-"));
  const saved = new Map<string, string | undefined>();
  for (const name of HOMES) saved.set(name, process.env[name]);
  const home = join(area, "home");
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CODEX_HOME = join(area, "codex");
  process.env.GROK_HOME = join(area, "grok");
  process.env.OPENCODE_CONFIG_DIR = join(area, "opencode");
  try {
    fc.assert(fc.property(
      fc.uniqueArray(fc.integer({ min: 0, max: 6 }), { minLength: 1, maxLength: 7 }),
      fc.array(fc.boolean(), { minLength: 7, maxLength: 7 }),
      (broken, stale) => {
        installSkill();
        const files = skillFiles();
        expect(files).toHaveLength(7);
        for (const index of broken) {
          const file = files[index]!;
          if (stale[index] === true) writeFileSync(file, "---\nname: pregate\ndescription: old\n---\n");
          else rmSync(file, { force: true });
        }
        expect(skillProblems()).toHaveLength(broken.length);
        const summary = skillProblemSummary();
        if (summary === null) throw new Error("a broken skill home produced no summary");
        expect(summary).toBe(`The /pregate skill is missing or stale in ${broken.length} harness folder${broken.length === 1 ? "" : "s"}.`);
        expect(summary.split("\n")).toHaveLength(1);
        for (const file of files) expect(summary).not.toContain(file);
      },
    ), propertyOptions);
  } finally {
    for (const name of HOMES) {
      const value = saved.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(area, { recursive: true, force: true });
  }
});
