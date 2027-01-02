import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installSkill, skillFiles, skillProblems, skillProblemSummary } from "../../src/skill.ts";
import { propertyOptions } from "./generators.ts";

// Doctor names one cause, not one line per leftover path: setup and doctor --fix rewrite the
// canonical copy, so the exact paths add noise without a different action. The property seeds N
// leftover owned copies and asserts one summary line with that count and no path.
const HOMES = ["HOME", "USERPROFILE", "CODEX_HOME", "GROK_HOME", "OPENCODE_CONFIG_DIR"] as const;
const LEFTOVERS = [".codex/skills", ".cursor/skills", ".grok/skills", ".gemini/antigravity-cli/skills", ".config/opencode/skills"] as const;

test("N leftover skill copies produce one summary line", () => {
  const area = mkdtempSync(join(tmpdir(), "pregate-property-skills-"));
  const saved = new Map<string, string | undefined>();
  for (const name of HOMES) saved.set(name, process.env[name]);
  const home = join(area, "home");
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CODEX_HOME = join(home, ".codex");
  process.env.GROK_HOME = join(home, ".grok");
  process.env.OPENCODE_CONFIG_DIR = join(home, ".config/opencode");
  mkdirSync(join(home, ".claude"), { recursive: true });
  try {
    fc.assert(fc.property(
      fc.uniqueArray(fc.integer({ min: 0, max: 4 }), { minLength: 1, maxLength: 5 }),
      (broken) => {
        rmSync(home, { recursive: true, force: true });
        mkdirSync(join(home, ".claude"), { recursive: true });
        installSkill();
        const files = skillFiles();
        expect(files).toHaveLength(2);
        for (const index of broken) {
          const dir = join(home, LEFTOVERS[index]!, "pregate");
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, "SKILL.md"), "---\nname: pregate\ndescription: old\n---\n");
        }
        expect(skillProblems()).toHaveLength(broken.length);
        const summary = skillProblemSummary();
        if (summary === null) throw new Error("a leftover skill copy produced no summary");
        expect(summary).toBe(`The /pregate skill has leftover copies in ${broken.length} folder${broken.length === 1 ? "" : "s"}.`);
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

test("a missing canonical skill is one summary line", () => {
  const area = mkdtempSync(join(tmpdir(), "pregate-property-skills-missing-"));
  const saved = new Map<string, string | undefined>();
  for (const name of HOMES) saved.set(name, process.env[name]);
  const home = join(area, "home");
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  mkdirSync(join(home, ".claude"), { recursive: true });
  try {
    installSkill();
    rmSync(join(home, ".agents/skills/pregate"), { recursive: true, force: true });
    const summary = skillProblemSummary();
    expect(summary).toBe("The /pregate skill is missing or stale in 2 harness folders.");
  } finally {
    for (const name of HOMES) {
      const value = saved.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(area, { recursive: true, force: true });
  }
});
