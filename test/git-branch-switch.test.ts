import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitChanges, pregateGitHook } from "../src/git-changes.ts";
import { inScope, pathKey, protectedGlobs, protects, scopeUnder, slash } from "../src/paths.ts";
import { guard } from "../src/shell.ts";
import type { Cause, Lock } from "../src/types.ts";
import { removeTree } from "./remove-tree.ts";

// Issue 98: a plain checkout or switch of a branch that already exists is not a worktree write
// when the worktree is clean. Dirty trees, force, detach, new branches, commits, tags, and
// path checkouts stay writes. A protected path on the branch still denies.

const area = realpathSync(mkdtempSync(join(tmpdir(), "pregate-branch-switch-")));
const dir = join(area, "repo");
const scope = { include: ["src/**", "test/**"], exclude: [] } as Lock["scope"];

function runGit(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed\n${result.stderr.toString()}`);
  return result.stdout.toString();
}

function init(cwd: string): void {
  mkdirSync(cwd, { recursive: true });
  runGit(cwd, "init", "-q", "-b", "main");
  runGit(cwd, "config", "user.email", "t@example.com");
  runGit(cwd, "config", "user.name", "Test");
  runGit(cwd, "config", "commit.gpgsign", "false");
  runGit(cwd, "config", "core.autocrlf", "false");
}

function put(cwd: string, rel: string, text: string): void {
  mkdirSync(dirname(join(cwd, rel)), { recursive: true });
  writeFileSync(join(cwd, rel), text);
}

function commitAll(cwd: string, message: string): void {
  runGit(cwd, "add", "-A");
  runGit(cwd, "commit", "-qm", message);
}

function context(root: string) {
  const globs = protectedGlobs(root, [], { home: join(area, "home"), data: join(area, "data"), engine: join(area, "engine") });
  const relOf = (abs: string): string | null => {
    const path = slash(abs);
    const base = slash(root).replace(/\/+$/, "");
    const key = pathKey(path);
    const rootKey = pathKey(base);
    if (key === rootKey) return "";
    if (!key.startsWith(`${rootKey}/`)) return null;
    return path.slice(base.length + 1);
  };
  return {
    machineOnly: false, harness: "agy" as const, touched: () => true, launcher: null, gitChanges,
    isProtected: (abs: string) => protects(abs, globs),
    inScope: (abs: string) => {
      const rel = relOf(abs);
      return rel !== null && inScope({ scope } as Lock, rel);
    },
    under: (abs: string) => {
      const rel = relOf(abs);
      return rel !== null && scopeUnder({ scope } as Lock, rel);
    },
  };
}

function judge(root: string, command: string): Cause | null {
  return guard(command, root, context(root));
}

function cleanAt(branch = "main"): void {
  runGit(dir, "checkout", "-qf", branch);
  runGit(dir, "clean", "-qfd");
}

beforeAll(() => {
  init(dir);
  put(dir, "src/a.ts", "export const a = 1;\n");
  put(dir, "README.md", "base\n");
  put(dir, ".pregate/preset.json", "{\"name\":\"base\"}\n");
  commitAll(dir, "init");
  runGit(dir, "checkout", "-q", "-b", "tutorial");
  put(dir, "src/a.ts", "export const a = 2;\n");
  commitAll(dir, "tutorial");
  runGit(dir, "checkout", "-q", "main");
  runGit(dir, "checkout", "-q", "-b", "docs");
  put(dir, "README.md", "docs\n");
  commitAll(dir, "docs");
  runGit(dir, "checkout", "-q", "main");
  runGit(dir, "checkout", "-q", "-b", "contract");
  put(dir, ".pregate/preset.json", "{\"name\":\"other\"}\n");
  commitAll(dir, "contract");
  runGit(dir, "checkout", "-q", "main");
  runGit(dir, "tag", "v1", "tutorial");
});

afterEach(() => cleanAt());
afterAll(() => removeTree(area));

test("a clean switch or checkout of an existing local branch is not a write", () => {
  const arrived = gitChanges(dir, ["switch", "tutorial"]);
  expect(arrived?.worktree).toEqual([]);
  expect(arrived?.index.some((path) => slash(path).endsWith("src/a.ts"))).toBe(true);
  for (const command of ["git switch tutorial", "git checkout tutorial", "git switch -- tutorial", "git switch docs", "git checkout docs", "git switch main", "git checkout -b side"]) {
    expect(judge(dir, command), command).toBeNull();
  }
});

test("git commit --no-verify is denied only when the installed hook is pregate's", () => {
  expect(pregateGitHook(dir)).toBe(false);
  expect(judge(dir, "git commit --no-verify -m x")).toBeNull();
  runGit(dir, "config", "core.hooksPath", ".pregate/git-hooks");
  expect(pregateGitHook(dir)).toBe(true);
  expect(guard("git commit --no-verify -m x", dir, { ...context(dir), pregateGitHook })).toBe("shell-admin");
  runGit(dir, "config", "--unset", "core.hooksPath");
});

test("a linked worktree finds pregate's hook in the shared repository", () => {
  const linked = join(area, "linked worktree"), hook = join(dir, ".git/hooks/pre-commit");
  runGit(dir, "worktree", "add", "-q", "--detach", linked);
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, "#!/bin/sh\nexec pregate check --staged\n");
  expect(pregateGitHook(dir)).toBe(true);
  expect(pregateGitHook(linked)).toBe(true);
  rmSync(hook);
  runGit(dir, "worktree", "remove", "--force", linked);
});

test("a clean checkout of a branch that changes .pregate is protected-path", () => {
  expect(judge(dir, "git switch contract")).toBe("protected-path");
  expect(judge(dir, "git checkout contract")).toBe("protected-path");
});

test("detach, force, a new branch, a commit, and a tag stay writes", () => {
  const sha = runGit(dir, "rev-parse", "tutorial").trim();
  for (const command of [
    "git switch --detach tutorial", "git checkout --detach tutorial", `git checkout ${sha}`, `git switch --detach ${sha}`,
    "git checkout v1", "git switch -f tutorial", "git checkout -f tutorial", "git switch --discard-changes tutorial",
    "git switch -c other tutorial", "git checkout -b other tutorial", "git switch -q tutorial", "git reset --hard tutorial",
  ]) expect(judge(dir, command), command).toBeNull();
});

test("a path checkout stays a write on a clean tree", () => {
  for (const command of ["git checkout -- src/a.ts", "git checkout src/a.ts", "git checkout tutorial -- src/a.ts", "git checkout -- .", "git restore src/a.ts"]) {
    expect(judge(dir, command), command).toBeNull();
  }
});

test("a checkout or restore of a whole folder that rewrites the contract is protected-path", () => {
  const rewrites = ["git checkout contract -- .", "git checkout contract .", "git restore --source=contract .", "git restore -s contract -- .",
    "git restore --source contract --staged --worktree .", "git checkout contract -- ':(glob).pre*/**'", "git -C src checkout contract -- .."];
  expect(rewrites.filter((command) => judge(dir, command) !== "protected-path")).toEqual([]);
  // The same forms are quiet when the contract does not change, or was not in that revision.
  runGit(dir, "checkout", "-q", "--orphan", "empty");
  runGit(dir, "rm", "-rqf", "--cached", ".pregate");
  runGit(dir, "commit", "-qm", "without a contract");
  runGit(dir, "checkout", "-qf", "main");
  const quiet = ["git checkout tutorial -- .", "git checkout .", "git restore .", "git restore --source=tutorial .", "git checkout contract -- src", "git restore --staged .",
    "git restore --source=contract --staged .", "git checkout contract -- . ':!.pregate'", "git checkout empty -- .", "git checkout -p contract -- src"];
  expect(quiet.filter((command) => judge(dir, command) !== null)).toEqual([]);
  // An approved contract that is not committed yet would be lost.
  put(dir, ".pregate/preset.json", "{\"name\":\"approved\"}\n");
  expect(["git checkout -- .", "git restore ."].map((command) => judge(dir, command))).toEqual(["protected-path", "protected-path"]);
});

test("each spelling that Git accepts for a revision, an option or a list of paths is judged", () => {
  const verdicts = (commands: string[], expected: Cause | null) => expect(commands.filter((command) => judge(dir, command) !== expected)).toEqual([]);
  verdicts([
    // An attached value, a cluster, a unique prefix, and the last of two sources.
    "git restore -scontract .", "git restore -WSscontract .", "git restore -WSs contract .", "git restore --sour=contract .", "git restore --sour contract .",
    "git restore --source=HEAD -s contract .", "git checkout --conflict merge contract -- .", "git -C src restore -scontract ..",
    // Another name of the same files.
    "git restore --source='contract^{tree}' .", "git checkout contract^{tree} -- .", "git checkout contract: -- .", "git restore --source=contract...contract .", "git reset contract^{tree} -- .",
    // The answers of an interactive patch can come from a pipe.
    "yes | git checkout -p contract", "yes | git checkout -p contract -- .", "yes | git checkout --pat contract .", "yes | git restore -p -s contract", "yes | git restore --patch --source=contract .",
    // A list that is not known: not there, from stdin, or written by the same line.
    "git restore --source=contract --pathspec-from-file=missing", "git checkout contract --pathspec-from-file=-",
    "printf . > src/list && git restore --source=contract --pathspec-from-file=src/list", "printf . > src/list && git restore --source=contract --pathspec-fr src/list",
  ], "protected-path");
  put(dir, "src/list", "src\n");
  put(dir, "src/all", ".\n");
  put(dir, "src/quoted", "\"src/\\303\\261\"\n");
  verdicts(["git restore --source=contract --pathspec-from-file=src/list", "git restore --source=contract --pathspec-from-file src/list", "git checkout contract --pathspec-from-file=src/list",
    "git reset contract --pathspec-from-file=src/list", "git -C src checkout -p contract .", "git restore -p -s contract src"], null);
  verdicts(["src/all", "src/quoted"].map((list) => `git restore --source=contract --pathspec-from-file=${list}`), "protected-path");
  for (const list of ["src/list", "src/all", "src/quoted"]) rmSync(join(dir, list));
}, 60_000);

test("a command that discards local changes is judged by the paths it names", () => {
  const verdicts = (commands: string[], expected: Cause | null) => expect(commands.filter((command) => judge(dir, command) !== expected)).toEqual([]);
  const discards = ["git checkout -f", "git checkout --forc", "yes | git checkout -p", "yes | git restore -p", "git stash", "git stash push -- .", "git stash push --pathspec-from-file=-"];
  verdicts(discards, null);
  put(dir, ".pregate/preset.json", "{\"name\":\"approved\"}\n");
  verdicts(discards, "protected-path");
  verdicts(["git stash push -- src", "yes | git restore -p src"], null);
  verdicts(["git stash save src"], "protected-path");   // here the word is a message
  runGit(dir, "stash");
  verdicts(["git stash pop stash@{0}", "git stash apply 'stash@{0}'"], "protected-path");
  runGit(dir, "stash", "drop");
  put(dir, ".pregate/local.json", "{}\n");
  verdicts(["echo c | git clean -i", "git clean -id", "git clean --forc -d", "git clean -fden", "git clean -f -e n -d"], "protected-path");
  verdicts(["git clean -n -i", "git clean -fdn", "git clean --dry -fd", "git clean -fd src"], null);
  rmSync(join(dir, ".pregate/local.json"));
}, 60_000);

test("a dirty worktree keeps the branch switch a write", () => {
  put(dir, "src/a.ts", "export const a = 3;\n");
  expect(judge(dir, "git switch tutorial")).toBeNull();
  expect(judge(dir, "git checkout tutorial")).toBeNull();
  // The dirty file is not part of the docs diff, so that switch does not rewrite it.
  expect(judge(dir, "git switch docs")).toBeNull();
  cleanAt();
  put(dir, "src/extra.ts", "export const extra = 1;\n");
  expect(judge(dir, "git switch tutorial")).toBeNull();
  cleanAt();
  put(dir, "src/a.ts", "export const a = 3;\n");
  runGit(dir, "add", "src/a.ts");
  expect(judge(dir, "git checkout tutorial")).toBeNull();
  expect(judge(dir, "git reset --hard")).toBeNull();
  expect(judge(dir, "git stash")).toBeNull();
});

test("switching back to the previous local branch is an arrival", () => {
  cleanAt("tutorial");
  expect(judge(dir, "git switch -")).toBeNull();
  expect(judge(dir, "git checkout -")).toBeNull();
});

test("the single remote-tracking branch of that name is an existing branch", () => {
  const origin = join(area, "origin");
  const other = join(area, "other");
  const work = join(area, "work");
  init(origin);
  put(origin, "src/a.ts", "export const a = 1;\n");
  put(origin, "README.md", "base\n");
  put(origin, ".pregate/preset.json", "{\"name\":\"base\"}\n");
  commitAll(origin, "init");
  runGit(origin, "checkout", "-q", "-b", "tutorial");
  put(origin, "src/a.ts", "export const a = 2;\n");
  commitAll(origin, "tutorial");
  runGit(origin, "checkout", "-q", "main");
  runGit(origin, "checkout", "-q", "-b", "feature/tutorial");
  put(origin, "src/a.ts", "export const a = 4;\n");
  commitAll(origin, "feature");
  runGit(origin, "checkout", "-q", "main");
  runGit(area, "clone", "-q", origin, work);
  runGit(work, "config", "user.email", "t@example.com");
  runGit(work, "config", "user.name", "Test");
  expect(judge(work, "git switch tutorial")).toBeNull();
  expect(judge(work, "git checkout tutorial")).toBeNull();
  expect(judge(work, "git switch feature/tutorial")).toBeNull();
  put(work, "src/a.ts", "export const a = 9;\n");
  expect(judge(work, "git switch tutorial")).toBeNull();
  runGit(work, "checkout", "-qf", "main");
  runGit(work, "clean", "-qfd");
  init(other);
  put(other, "src/a.ts", "export const a = 1;\n");
  commitAll(other, "init");
  runGit(other, "checkout", "-q", "-b", "tutorial");
  put(other, "src/a.ts", "export const a = 5;\n");
  commitAll(other, "tutorial");
  runGit(work, "remote", "add", "other", other);
  runGit(work, "fetch", "-q", "other");
  // Two remotes: not one branch. `switch` cannot name a path, so it stays unknown.
  // `checkout` falls through to a path checkout of `tutorial`, which is outside src/.
  expect(gitChanges(work, ["switch", "tutorial"])).toBeNull();
  expect(judge(work, "git switch tutorial")).toBeNull();
  const ambiguous = gitChanges(work, ["checkout", "tutorial"]);
  expect(ambiguous?.index ?? []).toEqual([]);
  expect((ambiguous?.worktree ?? []).some((path) => slash(path).endsWith("src/a.ts"))).toBe(false);
});

test("a signed pick, a stash by number and a staged rename name every file they change", () => {
  const repo = join(area, "change-forms"), preset = join(repo, ".pregate/preset.json"), moved = join(repo, "moved.json");
  init(repo);
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join("");
  put(repo, ".pregate/preset.json", lines);
  put(repo, "a.txt", "a\n");
  commitAll(repo, "one");
  runGit(repo, "checkout", "-qb", "weak");
  put(repo, ".pregate/preset.json", `${lines}weak\n`);
  commitAll(repo, "weak");
  runGit(repo, "checkout", "-q", "main");
  for (const args of [["cherry-pick", "weak"], ["cherry-pick", "-S", "weak"], ["cherry-pick", "--gpg-sign", "weak"], ["revert", "-S", "weak"]]) {
    expect(gitChanges(repo, args), args.join(" ")).toEqual({ worktree: [preset], index: [preset] });
  }
  put(repo, ".pregate/preset.json", `${lines}stashed\n`);
  runGit(repo, "stash");
  put(repo, "a.txt", "b\n");
  runGit(repo, "stash");
  for (const args of [["stash", "pop", "1"], ["stash", "apply", "--index", "1"], ["stash", "apply", "stash@{1}"], ["stash", "branch", "again", "1"]]) {
    expect(gitChanges(repo, args), args.join(" ")).toEqual({ worktree: [preset], index: [preset] });
  }
  runGit(repo, "mv", ".pregate/preset.json", "moved.json");
  for (const args of [["stash"], ["stash", "push", "--staged"], ["checkout", "-f", "main"], ["switch", "-f", "main"]]) {
    expect(gitChanges(repo, args)?.worktree.sort(), args.join(" ")).toEqual([preset, moved]);
  }
}, 60_000);
