import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engineAt } from "./compiled-engine.ts";
import { removeTree } from "./remove-tree.ts";

// Skill install contract v1: one real copy in .agents/skills, a Claude adapter symlink, no copies
// in other harness folders, doctor lists leftovers, doctor --fix moves them to trash.

setDefaultTimeout(120_000);

const TMP = realpathSync(mkdtempSync(join(tmpdir(), "pregate-skill-place-")));
const BIN = join(TMP, "engine", "pregate");
const SKILL = "---\nname: pregate\ndescription: fixture\n---\n# pregate\n";
const FOREIGN = "---\nname: not-pregate\ndescription: foreign\n---\n";
const UNRELATED = "---\nname: unrelated\ndescription: other\n---\n";
const LEGACY_GLOBAL = [".claude/skills", ".codex/skills", ".cursor/skills", ".grok/skills", ".gemini/antigravity-cli/skills", ".config/opencode/skills"];
const FAKE_HARNESS = [".claude", ".codex", ".grok", ".gemini/config", ".gemini/antigravity-cli", ".cursor", ".config/opencode", ".fx", ".qwen", ".orca"];
const OTHER_ROOTS = [".codex/skills", ".grok/skills", ".cursor/skills", ".fx/skills", ".opencode/skills", ".config/opencode/skills", ".qwen/skills", ".orca/skills", ".gemini/skills", ".gemini/config/skills", ".gemini/antigravity-cli/skills", ".gemini/antigravity/skills"];

beforeAll(() => engineAt(BIN));
afterAll(() => removeTree(TMP));

function put(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

function homeEnv(home: string): Record<string, string> {
  return {
    HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? "",
    XDG_DATA_HOME: join(home, ".local/share"), XDG_STATE_HOME: join(home, ".local/state"),
    XDG_CONFIG_HOME: join(home, ".config"), TMPDIR: join(home, "tmp"),
    CODEX_HOME: join(home, ".codex"), GROK_HOME: join(home, ".grok"),
    CI: "1",
  };
}

function run(args: string[], env: Record<string, string>, cwd = env.HOME!): { code: number | null; stdout: string; stderr: string } {
  const r = Bun.spawnSync([BIN, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

function freshHome(): string {
  const home = join(TMP, `h${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(home, "tmp"), { recursive: true });
  for (const dir of FAKE_HARNESS) mkdirSync(join(home, dir), { recursive: true });
  return home;
}

function seedLegacy(base: string, roots: string[]): void {
  for (const root of [".agents/skills", ...roots]) {
    put(join(base, root, "pregate/SKILL.md"), SKILL);
  }
}

function assertOneCopy(base: string, others: string[]): void {
  const canonical = join(base, ".agents/skills/pregate");
  const adapter = join(base, ".claude/skills/pregate");
  expect(lstatSync(canonical).isDirectory()).toBe(true);
  expect(lstatSync(canonical).isSymbolicLink()).toBe(false);
  expect(readFileSync(join(canonical, "SKILL.md"), "utf8")).toContain("name: pregate");
  const adapterStat = lstatSync(adapter);
  expect(adapterStat.isSymbolicLink() || adapterStat.isDirectory()).toBe(true);
  expect(realpathSync(adapter)).toBe(realpathSync(canonical));
  if (process.platform !== "win32") expect(readlinkSync(adapter)).toBe("../../.agents/skills/pregate");
  for (const root of others) expect(existsSync(join(base, root, "pregate")), root).toBe(false);
  expect(existsSync(join(base, ".fx/skills/pregate"))).toBe(false);
}

function trashHas(base: string, roots: string[]): void {
  const trash = join(base, ".agents/.skill-trash");
  expect(existsSync(trash)).toBe(true);
  const stamps = readdirSync(trash);
  expect(stamps.length).toBeGreaterThan(0);
  const stamp = stamps[0]!;
  for (const root of roots) {
    expect(lstatSync(join(trash, stamp, root, "pregate")).isDirectory() || lstatSync(join(trash, stamp, root, "pregate")).isSymbolicLink(), `${root} in trash`).toBe(true);
  }
}

test("clean global install writes one real copy and a Claude adapter", () => {
  const home = freshHome();
  const env = homeEnv(home);
  const out = run(["skills", "install"], env);
  expect(out.code, out.stdout + out.stderr).toBe(0);
  assertOneCopy(home, OTHER_ROOTS);
});

test("upgrade from legacy copies moves owned leftovers and leaves foreign and unrelated skills", () => {
  const home = freshHome();
  seedLegacy(home, LEGACY_GLOBAL);
  put(join(home, ".codex/skills/pregate/SKILL.md"), FOREIGN);
  put(join(home, ".agents/skills/unrelated/SKILL.md"), UNRELATED);
  const env = homeEnv(home);
  const out = run(["skills", "install"], env);
  expect(out.code, out.stdout + out.stderr).toBe(0);
  expect(readFileSync(join(home, ".codex/skills/pregate/SKILL.md"), "utf8")).toBe(FOREIGN);
  expect(readFileSync(join(home, ".agents/skills/unrelated/SKILL.md"), "utf8")).toBe(UNRELATED);
  expect(lstatSync(join(home, ".agents/skills/pregate")).isSymbolicLink()).toBe(false);
  expect(lstatSync(join(home, ".claude/skills/pregate")).isSymbolicLink()).toBe(true);
  for (const root of LEGACY_GLOBAL.filter((root) => root !== ".claude/skills" && root !== ".codex/skills")) {
    expect(existsSync(join(home, root, "pregate")), root).toBe(false);
  }
  trashHas(home, LEGACY_GLOBAL.filter((root) => root !== ".codex/skills"));
});

test("doctor lists legacy copies, --fix moves them, and a second --fix moves nothing", () => {
  const home = freshHome();
  seedLegacy(home, LEGACY_GLOBAL);
  const env = homeEnv(home);
  const beforeTree = snapshot(home);
  const listed = run(["skills", "doctor"], env);
  expect(listed.code).toBe(1);
  for (const root of LEGACY_GLOBAL) expect(listed.stdout).toContain(join(home, root, "pregate"));
  expect(snapshot(home)).toEqual(beforeTree);
  const fixed = run(["skills", "doctor", "--fix"], env);
  expect(fixed.code, fixed.stdout + fixed.stderr).toBe(0);
  trashHas(home, LEGACY_GLOBAL);
  assertOneCopy(home, OTHER_ROOTS);
  const clean = run(["skills", "doctor"], env);
  expect(clean.code, clean.stdout).toBe(0);
  const again = run(["skills", "doctor", "--fix"], env);
  expect(again.code, again.stdout).toBe(0);
  expect(again.stdout).not.toContain("moved ");
});

test("doctor reports a broken Claude adapter and --fix moves it to trash", () => {
  const home = freshHome();
  mkdirSync(join(home, ".claude/skills"), { recursive: true });
  symlinkSync("../../.agents/skills/pregate", join(home, ".claude/skills/pregate"));
  const env = homeEnv(home);
  const listed = run(["skills", "doctor"], env);
  expect(listed.code).toBe(1);
  expect(listed.stdout).toContain("broken-link");
  expect(listed.stdout).toContain(join(home, ".claude/skills/pregate"));
  const fixed = run(["skills", "doctor", "--fix"], env);
  const trash = join(home, ".agents/.skill-trash");
  expect(existsSync(trash)).toBe(true);
  const stamp = readdirSync(trash)[0]!;
  expect(lstatSync(join(trash, stamp, ".claude/skills/pregate")).isSymbolicLink()).toBe(true);
  expect(fixed.stdout).toContain("moved ");
});

test("install twice leaves an identical tree", () => {
  const home = freshHome();
  const env = homeEnv(home);
  expect(run(["skills", "install"], env).code).toBe(0);
  const first = snapshot(home);
  expect(run(["skills", "install"], env).code).toBe(0);
  expect(snapshot(home)).toEqual(first);
});

test("project scope clean install and doctor --fix", () => {
  const project = join(TMP, `p${Math.random().toString(16).slice(2)}`);
  mkdirSync(project, { recursive: true });
  for (const dir of [".claude", ".codex", ".grok", ".cursor", ".fx", ".opencode", ".qwen", ".gemini"]) mkdirSync(join(project, dir), { recursive: true });
  const home = freshHome();
  const env = homeEnv(home);
  const installed = run(["skills", "install", "--project"], env, project);
  expect(installed.code, installed.stdout + installed.stderr).toBe(0);
  assertOneCopy(project, [".codex/skills", ".grok/skills", ".cursor/skills", ".fx/skills", ".opencode/skills", ".qwen/skills", ".gemini/skills"]);

  rmSync(join(project, ".agents/skills/pregate"), { recursive: true, force: true });
  rmSync(join(project, ".claude/skills/pregate"), { force: true });
  seedLegacy(project, [".claude/skills", ".codex/skills", ".cursor/skills", ".grok/skills"]);
  const listed = run(["skills", "doctor", "--project"], env, project);
  expect(listed.code).toBe(1);
  for (const root of [".claude/skills", ".codex/skills", ".cursor/skills", ".grok/skills"]) {
    expect(listed.stdout).toContain(join(project, root, "pregate"));
  }
  const fixed = run(["skills", "doctor", "--project", "--fix"], env, project);
  expect(fixed.code, fixed.stdout + fixed.stderr).toBe(0);
  assertOneCopy(project, [".codex/skills", ".cursor/skills", ".grok/skills", ".fx/skills"]);
  expect(run(["skills", "doctor", "--project"], env, project).code).toBe(0);
  const again = run(["skills", "doctor", "--project", "--fix"], env, project);
  expect(again.code).toBe(0);
  expect(again.stdout).not.toContain("moved ");
});

test("skills doctor usage errors exit 2", () => {
  const home = freshHome();
  const out = run(["skills", "doctor", "--nope"], homeEnv(home));
  expect(out.code).toBe(2);
});

function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const st = lstatSync(path);
      const rel = path.slice(root.length);
      if (st.isSymbolicLink()) out[rel] = `link:${readlinkSync(path)}`;
      else if (st.isDirectory()) { out[rel] = "dir"; walk(path); }
      else out[rel] = readFileSync(path, "utf8");
    }
  };
  walk(root);
  return out;
}
