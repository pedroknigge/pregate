import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { audit } from "../src/audit-command.ts";
import { compile } from "../src/compile.ts";
import { LOCK, PRESET, sourcesOf, VERSIONS } from "../src/gate.ts";
import { repoFiles } from "../src/init.ts";
import { scopeCoverage } from "../src/onboard.ts";
import { projectFolders, workspacePaths, workspaceRegularFile } from "../src/workspace.ts";
import { policyFixture } from "./policy-fixtures.ts";
import { removeTree } from "./remove-tree.ts";

test("tracked authored build sources enter onboarding and cold/warm audit without ignored outputs", async () => {
  const root = mkdtempSync(join(tmpdir(), "pregate-tracked-build-"));
  const put = (rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  await removing(root, async () => {
    git("init", "-q");
    put(".gitignore", "build/\ndist/\nnode_modules/\n");
    const tracked = ["build/build.js", "build/validator.js", "test/build/entry.js", "test/build/check.js", "test/build/source with spaces.js"];
    for (const rel of tracked) put(rel, "export const value = 1;\n");
    put("src/main.js", "export const main = 1;\n");
    put("build/generated/ignored.js", "invalid source ignored\n");
    put("test/build/untracked.js", "invalid source untracked\n");
    put("dist/generated.js", "invalid source generated\n");
    put("node_modules/tracked.js", "invalid source dependency\n");
    git("add", "src/main.js", ".gitignore"); git("add", "-f", ...tracked, "node_modules/tracked.js");
    expect(workspacePaths(root)).toEqual([...tracked, "src/main.js"].sort());
    const files = repoFiles(root);
    expect(Object.keys(files).filter(path => path.endsWith(".js")).sort()).toEqual([...tracked, "src/main.js"].sort());
    const coverage = scopeCoverage(files, { include: ["**"], exclude: [] });
    expect(coverage.inventoried).toBe(6); expect(coverage.inScope).toBe(6);
    expect(coverage.roles.find(role => role.role === "tests")?.parserSupported).toBe(3);
    const preset = JSON.parse(policyFixture(readFileSync("catalog/presets/backend-clean-ddd.json", "utf8")));
    preset.scope = { include: ["**"], exclude: [] };
    const text = JSON.stringify(preset); put(PRESET, text);
    const compiled = compile(text, sourcesOf(root), VERSIONS);
    if ("errors" in compiled) throw new Error(compiled.errors.join("\n"));
    put(LOCK, compiled.text);
    let previous: string | null = null;
    for (const flags of [[], ["--incremental"], ["--incremental"], ["--fresh"]]) {
      const result = await audit(["--repo", root, "--json", ...flags]), report = JSON.parse(result.text);
      expect(report.filesScanned).toBe(6); expect(report.errors).toEqual([]);
      expect(report.fileCoverage.map((file: { path: string }) => file.path).sort()).toEqual([...tracked, "src/main.js"].sort());
      const evidence = JSON.stringify({ code: result.code, fileHashes: report.fileHashes, findings: report.findings, errors: report.errors, fileCoverage: report.fileCoverage });
      if (previous !== null) expect(evidence).toEqual(previous);
      previous = evidence;
    }
    rmSync(join(root, "test/build"), { recursive: true });
    symlinkSync(join(root, "build"), join(root, "test/build"));
    expect(workspacePaths(root)).not.toContain("test/build/entry.js");
    expect(repoFiles(root)).not.toHaveProperty("test/build/entry.js");
  });
});

test("standalone build outputs remain excluded and broken Git never falls back to a partial inventory", () => {
  const root = mkdtempSync(join(tmpdir(), "pregate-build-standalone-")), saved = process.env.GIT_CONFIG_COUNT;
  restoringGitConfig(root, saved, () => {
    mkdirSync(join(root, "build")); writeFileSync(join(root, "build/generated.js"), "export const value = 1;");
    writeFileSync(join(root, "main.js"), "export const value = 1;");
    expect(workspacePaths(root)).toEqual(["main.js"]);
    Bun.spawnSync(["git", "init", "-q", root]);
    process.env.GIT_CONFIG_COUNT = "invalid";
    expect(() => workspacePaths(root)).toThrow("Git could not inventory");
  });
});

test("a listing proves a file absent only where every file system agrees", async () => {
  const root = mkdtempSync(join(tmpdir(), "pregate-folders-"));
  const put = (rel: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), ""); };
  await removing(root, async () => {
    put("src/a.ts"); put("src/lib/index.ts"); put("odd/caf\u00e9.ts");
    symlinkSync(join(root, "src"), join(root, "linked"), "junction");
    const folders = projectFolders(root);
    expect(folders.absent("src/missing.ts")).toBe(false);   // nothing is listed yet
    workspacePaths(root, () => true, undefined, folders);
    for (const absent of ["missing.ts", "missing/x.ts", "src/missing.ts", "src/lib", "src/lib/a.ts", "src/a.ts/index.ts"]) expect([absent, folders.absent(absent)]).toEqual([absent, true]);
    for (const unknown of ["src/a.ts", "src/A.ts", "SRC/a.ts", "linked/a.ts", "linked/missing.ts", "src/a~1.ts", "src/\u00e9.ts", "odd/missing.ts", "src/a.ts.", "src/../missing.ts", "src//a.ts"]) {
      expect([unknown, folders.absent(unknown)]).toEqual([unknown, false]);
    }
    expect(folders.same()).toBe(true);
    put("src/lib/new.ts");
    expect(folders.same()).toBe(false);
  });
});

test("a regular file is one with no link on its path, also when its folder was seen before", async () => {
  const root = mkdtempSync(join(tmpdir(), "pregate-regular-")), real = new Set<string>();
  await removing(root, async () => {
    mkdirSync(join(root, "src/lib"), { recursive: true }); writeFileSync(join(root, "src/lib/a.ts"), "");
    symlinkSync(join(root, "src/lib"), join(root, "src/linked"), "junction");
    for (const seen of [undefined, real, real]) {
      const answers = ["src/lib/a.ts", "src/linked/a.ts", "src/lib", "src/lib/missing.ts", "src/lib/a.ts/x.ts"].map((rel) => workspaceRegularFile(root, rel, seen));
      expect(answers).toEqual([true, false, false, false, false]);
    }
    expect([...real]).toEqual(["src", "src/lib"]);
  });
});

test("an inventory reads a file only when its text is asked for", async () => {
  const root = mkdtempSync(join(tmpdir(), "pregate-lazy-"));
  await removing(root, async () => {
    writeFileSync(join(root, "a.ts"), "export const a = 1;"); writeFileSync(join(root, "b.ts"), "export const b = 1;"); writeFileSync(join(root, "c.rb"), "puts 1");
    const files = repoFiles(root);
    writeFileSync(join(root, "a.ts"), "export const a = 2;");
    expect(files["a.ts"]).toBe("export const a = 2;");
    writeFileSync(join(root, "a.ts"), "export const a = 3;");
    expect(files["a.ts"]).toBe("export const a = 2;");   // one text for the whole command
    expect({ ...files }).toEqual({ "a.ts": "export const a = 2;", "b.ts": "export const b = 1;", "c.rb": "" });
    expect(files["missing.ts"]).toBeUndefined();
  });
});

async function removing(root: string, run: () => Promise<void>): Promise<void> {
  try { await run(); } finally { removeTree(root); }
}

function restoringGitConfig(root: string, saved: string | undefined, run: () => void): void {
  try { run(); } finally {
    if (saved === undefined) delete process.env.GIT_CONFIG_COUNT; else process.env.GIT_CONFIG_COUNT = saved;
    removeTree(root);
  }
}
