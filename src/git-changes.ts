import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { GitChanges } from "./shell.ts";

// The files a git command that moves history or the worktree would change, found with read-only
// git queries before it runs. `worktree`: files it writes or deletes; `index`: entries it stages.
// The shell denies a protected path on either list. Other paths are not a cause. A plain checkout
// or switch of an existing branch on a clean worktree reports the differing files on the index
// only: they arrive with that branch. null: a form not read here (an in-progress sequence, a
// `--stdin` list, a prefix), which the guard does not judge. The shell layer runs
// git; the core only judges the paths.
const MAX_PATHS = 50_000;

// True when this checkout's git hook is the one `pregate enable` installed.
export function pregateGitHook(cwd: string): boolean {
  const top = git(cwd, ["rev-parse", "--show-toplevel"])?.trim();
  const root = top !== undefined && top !== "" ? top : cwd;
  const hooksPath = git(root, ["config", "--get", "core.hooksPath"])?.trim() ?? "";
  if (hooksPath.includes(".pregate")) return true;
  const installed = git(root, ["rev-parse", "--git-path", "hooks/pre-commit"])?.trim();
  if (installed !== undefined && installed !== "" && hookMentionsPregate(root, installed)) return true;
  return [".husky/pre-commit", ".githooks/pre-commit"].some((rel) => hookMentionsPregate(root, rel));
}

function hookMentionsPregate(root: string, rel: string): boolean {
  // Git answers an absolute path for a linked worktree and for an absolute core.hooksPath.
  try { return readFileSync(resolve(root, rel), "utf8").includes("pregate"); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR") return false;
    throw error;
  }
}

export function gitChanges(cwd: string, args: string[]): GitChanges | null {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top === null) return { worktree: [], index: [] };
  const repo = new Repo(top.trim(), cwd);
  try {
    const sub = args[0]!, rest = args.slice(1);
    const change = sub === "reset" ? reset(repo, rest)
      : sub === "checkout" ? checkout(repo, rest)
      : sub === "restore" ? restore(repo, rest)
      : sub === "switch" ? switchTo(repo, rest)
      : sub === "stash" ? stash(repo, rest)
      : sub === "clean" ? clean(repo, rest)
      : sub === "cherry-pick" || sub === "revert" ? pick(repo, rest)
      : sub === "read-tree" ? readTree(repo, rest)
      : sub === "checkout-index" ? checkoutIndex(repo, rest)
      : null;
    if (change === null || change.worktree.length + change.index.length > MAX_PATHS) return null;
    return { worktree: [...new Set(change.worktree)], index: [...new Set(change.index)] };
  } catch {
    return null;
  }
}

class Repo {
  constructor(readonly top: string, readonly cwd: string) {}
  // NUL-separated names relative to the top level, as absolute paths.
  names(args: string[], from = this.top): string[] {
    const out = git(from, [args[0]!, "-z", ...args.slice(1)]);
    if (out === null) throw new Error(`git ${args.join(" ")} failed`);
    return out.split("\0").filter((p) => p !== "").map((p) => join(this.top, p));
  }
  commit(rev: string): string | null {
    return git(this.top, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`])?.trim() || null;
  }
  // A local branch, `-` when the previous checkout was a local branch, or the single
  // remote-tracking branch `git switch` / `git checkout` would use for this name.
  // A commit, a tag, a path, or two remotes with the same name are not a branch.
  branchCommit(name: string): string | null {
    if (name === "-") {
      const previous = git(this.top, ["rev-parse", "--verify", "--symbolic-full-name", "--end-of-options", "@{-1}"])?.trim() ?? "";
      return previous.startsWith("refs/heads/") ? this.commit("@{-1}") : null;
    }
    const full = git(this.top, ["rev-parse", "--verify", "--symbolic-full-name", "--end-of-options", name])?.trim() ?? "";
    if (full.startsWith("refs/heads/")) return this.commit(full);
    if (full !== "" || !oneRemoteName(this.top, name)) return null;
    const listed = git(this.top, ["for-each-ref", "--format=%(refname)", "--", `refs/remotes/*/${name}`]);
    const refs = listed?.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("refs/remotes/")) ?? [];
    return refs.length === 1 ? this.commit(refs[0]!) : null;
  }
  // No staged, unstaged, or untracked file. A status Git cannot read is not clean.
  clean(): boolean {
    const status = git(this.top, ["status", "--porcelain=v1", "--untracked-files=all"]);
    if (status === null) throw new Error("git status failed");
    return status === "";
  }
  private object(rev: string): string | null {
    return git(this.top, ["rev-parse", "--verify", "--quiet", "--end-of-options", rev])?.trim() || null;
  }
  // `HEAD~1`, `HEAD~1^{tree}`, `HEAD~1:` and `HEAD~1:folder` name a tree.
  tree(rev: string): string | null {
    const found = this.object(`${rev}^{tree}`) ?? (rev.includes(":") ? this.object(rev) : null);
    return found === null ? null : this.object(`${found}^{tree}`);
  }
  // What checkout, restore and reset read files from: a commit, `-` for the previous one, `A...B`
  // for the merge base, or a tree.
  source(rev: string): string | null {
    const name = rev === "-" ? "@{-1}" : rev, sides = name.split("...");
    const base = sides.length === 2 ? git(this.top, ["merge-base", "--end-of-options", ...sides.map((side) => side || "HEAD")])?.trim() || null : null;
    return base ?? this.commit(name) ?? this.tree(name);
  }
  // Tracked files whose worktree or index content differs from HEAD.
  dirty(specs: string[] = []): string[] { return this.names(["diff", "--name-only", "--no-renames", "HEAD", "--", ...specs], this.cwd); }
  between(a: string, b: string): string[] { return this.names(["diff", "--name-only", "--no-renames", a, b, "--"]); }
  untracked(ignored: "no" | "also" | "only", specs: string[] = []): string[] {
    const filter = ignored === "also" ? [] : ignored === "only" ? ["--ignored", "--exclude-standard"] : ["--exclude-standard"];
    return this.names(["ls-files", "--others", "--full-name", ...filter, "--", ...specs], this.cwd);
  }
}

function git(cwd: string, args: string[]): string | null {
  const r = spawnSync("git", ["--no-optional-locks", "-c", "core.quotepath=off", ...args], {
    cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return r.status === 0 ? r.stdout : null;
}

type Change = { worktree: string[]; index: string[] };
const NONE: Change = { worktree: [], index: [] };

interface Parsed { flags: string[]; values: Map<string, string>; operands: string[]; paths: string[] | null }

// `values`: what an option that takes a value got (`-b new`, `-sHEAD~1`, `--source=HEAD~1`), the last
// one given last. A cluster (`-WSs HEAD~1`) is its letters.
function options(rest: string[], valued: string[] = []): Parsed {
  const flags: string[] = [], operands: string[] = [], values = new Map<string, string>();
  const take = (name: string, value: string): void => { values.delete(name); values.set(name, value); };
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i]!;
    if (w === "--") return { flags, values, operands, paths: rest.slice(i + 1) };
    if (!w.startsWith("-") || w === "-") {
      operands.push(w);
    } else if (w.startsWith("--")) {
      const name = w.includes("=") ? w.slice(0, w.indexOf("=")) : w;
      flags.push(name);
      if (valued.includes(name)) take(name, w.includes("=") ? w.slice(w.indexOf("=") + 1) : rest[++i] ?? "");
    } else {
      const at = [...w].findIndex((letter, k) => k > 0 && valued.includes(`-${letter}`));
      flags.push(...[...(at < 0 ? w : w.slice(0, at + 1))].slice(1).map((letter) => `-${letter}`));
      if (at >= 0) take(`-${w[at]}`, w.slice(at + 1) || (rest[++i] ?? ""));
    }
  }
  return { flags, values, operands, paths: null };
}

const has = (flags: string[], ...names: string[]) => flags.some((f) => names.includes(f));

// The options of the path commands that take a value in the next word.
const LIST = "--pathspec-from-file";
const PATH_VALUED = [LIST, "--conflict", "-U", "--unified", "--inter-hunk-context"];
const MAX_LIST_BYTES = 1024 * 1024;

// The paths a command is limited to: its operands, or the lines of its --pathspec-from-file. None is
// the whole tree, also for a list that is not known: stdin, no such file, a name in quotes.
function limits(repo: Repo, { flags, values, paths }: Parsed, operands: string[]): string[] {
  const list = values.get(LIST);
  if (list === undefined) return [...operands, ...paths ?? []];
  const text = list === "-" ? "" : listText(resolve(repo.cwd, list));
  const lines = text.split(flags.includes("--pathspec-file-nul") ? "\0" : /\r?\n/).filter((line) => line !== "");
  return lines.some((line) => line.startsWith('"')) ? [] : lines;
}

function listText(path: string): string {
  try { return statSync(path).size > MAX_LIST_BYTES ? "" : readFileSync(path, "utf8"); }
  catch (error) {
    if (typeof (error as NodeJS.ErrnoException).code === "string") return "";
    throw error;
  }
}

// `reset --hard|--merge|--keep <rev>` rewrites the worktree to rev; a mixed reset stages it.
function reset(repo: Repo, rest: string[]): Change | null {
  const parsed = options(rest, PATH_VALUED), { flags, operands } = parsed;
  if (has(flags, "--soft")) return NONE;
  const commit = repo.source(operands[0] ?? "HEAD");
  if (commit === null) return null;
  const specs = limits(repo, parsed, operands.slice(1));
  if (has(flags, "--hard", "--merge", "--keep")) return { worktree: repo.names(["diff", "--name-only", "--no-renames", commit, "--"]), index: [] };
  return { worktree: [], index: repo.names(["diff", "--name-only", "--no-renames", "--cached", commit, "--", ...specs]) };
}

// `checkout <rev>`, `checkout -b new <start>`, `checkout --detach <rev>`: the files that differ
// between HEAD and the target, plus local changes that -f discards. Paths are checked out from the
// revision before them, or from the index. `-p` can write each file that differs: the answers can
// come from a pipe. A plain checkout of an existing branch is an arrival (see plainBranch).
function checkout(repo: Repo, rest: string[]): Change | null {
  const parsed = options(rest, ["-b", "-B", "--orphan", ...PATH_VALUED]);
  const plain = plainBranch(repo, parsed, false);
  if (plain !== undefined) return plain;
  const { flags, values, operands, paths } = parsed;
  const creates = has(flags, "-b", "-B"), force = has(flags, "-f", "--force", "--discard-changes"), patch = has(flags, "-p", "--patch");
  const target = operands[0];
  const from = target === undefined ? null : repo.source(target);
  if (patch || values.has(LIST) || paths !== null || operands.length > 1 || (from === null && target !== undefined && target !== "-" && !creates)) {
    // A checkout writes the files that the revision has. It deletes one only by hunk or with --no-overlay.
    const written = patch || flags.includes("--no-overlay") ? [] : ["--diff-filter=a"];
    const specs = limits(repo, parsed, from === null ? operands : operands.slice(1));
    return { worktree: repo.names(["diff", "--name-only", "--no-renames", ...written, ...(from === null ? [] : [from]), "--", ...specs], repo.cwd), index: [] };
  }
  if (flags.includes("--orphan")) return NONE;
  if (target === undefined && !force) return creates || flags.includes("--detach") ? NONE : null;
  const commit = target === undefined ? repo.commit("HEAD") : from;
  return commit === null ? null : moved(repo, commit, force);
}

// `restore [--source <rev>] <paths>` rewrites or deletes the tracked files that differ. With
// `--staged` alone it only changes what is staged.
function restore(repo: Repo, rest: string[]): Change | null {
  const parsed = options(rest, ["-s", "--source", ...PATH_VALUED]), { flags, values, operands } = parsed;
  if (has(flags, "-S", "--staged") && !has(flags, "-W", "--worktree")) return NONE;
  const source = [...values].findLast(([name]) => name === "-s" || name === "--source")?.[1];
  const from = source === undefined ? null : repo.source(source);
  if (source !== undefined && from === null) return null;
  return { worktree: repo.names(["diff", "--name-only", "--no-renames", ...(from === null ? [] : [from]), "--", ...limits(repo, parsed, operands)], repo.cwd), index: [] };
}

// `switch <branch>`, `switch --detach <rev>`, `switch -c new <start>`, `switch --orphan new`.
// A plain switch of an existing branch is an arrival (see plainBranch).
function switchTo(repo: Repo, rest: string[]): Change | null {
  const parsed = options(rest, ["-c", "-C", "--create", "--force-create", "--orphan", "--conflict"]);
  const plain = plainBranch(repo, parsed, true);
  if (plain !== undefined) return plain;
  const { flags, operands, paths } = parsed;
  if (paths !== null) return null;
  const creates = flags.some((f) => ["-c", "-C", "--create", "--force-create"].includes(f));
  if (flags.includes("--orphan")) { const all = repo.names(["ls-files"]); return { worktree: all, index: all }; }
  const target = operands[0];
  if (target === undefined) return creates ? NONE : null;
  const commit = repo.source(target);
  if (commit === null) return null;
  return moved(repo, commit, has(flags, "-f", "--force", "--discard-changes"));
}

function moved(repo: Repo, commit: string, discard: boolean): Change {
  const all = [...differ(repo, commit), ...(discard ? repo.dirty() : [])];
  return { worktree: all, index: all };
}

// `checkout <branch>` / `switch <branch>` with no other option, including `switch -- <branch>`.
// undefined: not that form, so the caller keeps the revision or path rules. On a clean worktree
// the files that differ arrive with the branch: they are index entries, where a protected path
// still denies, and not worktree writes. A dirty tree still lists those files as writes.
function plainBranch(repo: Repo, parsed: { flags: string[]; operands: string[]; paths: string[] | null }, dashNamesBranch: boolean): Change | undefined {
  const { flags, operands, paths } = parsed;
  if (flags.length !== 0) return undefined;
  const name = paths === null ? (operands.length === 1 ? operands[0] : undefined)
    : dashNamesBranch && operands.length === 0 && paths.length === 1 ? paths[0] : undefined;
  if (name === undefined) return undefined;
  const commit = repo.branchCommit(name);
  if (commit === null) return undefined;
  if (!repo.clean()) return moved(repo, commit, false);
  return { worktree: [], index: differ(repo, commit) };
}

function differ(repo: Repo, commit: string): string[] {
  const head = repo.commit("HEAD");
  return head === null ? repo.names(["ls-tree", "-r", "--name-only", commit]) : repo.between(head, commit);
}

// A name Git can store as a branch, and not `HEAD`. Used only to find one remote-tracking ref.
function oneRemoteName(top: string, name: string): boolean {
  if (name === "" || name === "HEAD" || name.includes("\\") || name.startsWith("-")) return false;
  return git(top, ["check-ref-format", "--branch", name])?.trim() === name;
}

// `stash` / `stash push` / `stash save` reverts local changes (and untracked files with -u, ignored
// ones too with -a) below its paths; `stash pop|apply|branch` writes the stashed files back.
function stash(repo: Repo, rest: string[]): Change | null {
  const sub = rest[0] !== undefined && !rest[0].startsWith("-") ? rest[0] : "push";
  const args = sub === rest[0] ? rest.slice(1) : rest;
  if (["list", "show", "drop", "clear", "create", "store"].includes(sub)) return NONE;
  const parsed = options(args, ["-m", "--message", ...PATH_VALUED]), { flags, operands } = parsed;
  if (sub === "push" || sub === "save") {
    const specs = sub === "push" ? limits(repo, parsed, operands) : [];   // the operands of save are its message
    const staged = has(flags, "-S", "--staged") ? repo.names(["diff", "--name-only", "--no-renames", "--cached", "HEAD", "--", ...specs], repo.cwd) : repo.dirty(specs);
    const untracked = has(flags, "-a", "--all") ? repo.untracked("also", specs) : has(flags, "-u", "--include-untracked") ? repo.untracked("no", specs) : [];
    const all = [...staged, ...untracked];
    return { worktree: all, index: staged };
  }
  if (sub === "pop" || sub === "apply" || sub === "branch") {
    const ref = (sub === "branch" ? operands[1] : operands[0]) ?? "0";
    const commit = repo.commit(/^\d+$/.test(ref) ? `stash@{${ref}}` : ref);   // git reads a plain number as an entry
    if (commit === null) return null;
    const files = repo.between(`${commit}^1`, commit);
    const untracked = repo.commit(`${commit}^3`) === null ? [] : repo.names(["ls-tree", "-r", "--name-only", `${commit}^3`]);
    const base = sub === "branch" && repo.commit("HEAD") !== null ? repo.between("HEAD", `${commit}^1`) : [];
    const all = [...files, ...untracked, ...base];
    return { worktree: all, index: all };
  }
  return null;
}

// `clean -f` deletes untracked files below its pathspecs; -x ignored ones too, -X only those. The
// answers of -i can come from a pipe.
function clean(repo: Repo, rest: string[]): Change | null {
  const { flags, operands, paths } = options(rest, ["-e", "--exclude"]);
  if (has(flags, "-n", "--dry-run") || !has(flags, "-f", "--force", "-i", "--interactive")) return NONE;
  const specs = [...(paths ?? []), ...operands];
  return { worktree: repo.untracked(has(flags, "-X") ? "only" : has(flags, "-x") ? "also" : "no", specs), index: [] };
}

// Each picked or reverted commit's own changes are applied to the worktree and the index.
function pick(repo: Repo, rest: string[]): Change | null {
  // `-S` and `--gpg-sign` take their key attached, so the next word is a commit.
  const { flags, operands } = options(rest, ["-m", "--mainline", "-X", "--strategy-option", "--strategy", "--cleanup"]);
  if (flags.includes("--quit")) return NONE;
  if (flags.some((f) => ["--continue", "--skip", "--abort"].includes(f)) || operands.length === 0) return null;
  const listed = git(repo.top, ["rev-list", "--no-walk", "--end-of-options", ...operands]);
  if (listed === null) return null;
  const all = listed.split("\n").filter((c) => c !== "").flatMap((c) =>
    repo.names(["diff-tree", "-r", "--root", "--no-commit-id", "--name-only", "--no-renames", "-m", "--first-parent", c]));
  return { worktree: all, index: all };
}

// `read-tree <tree>` replaces the index; with -u it also updates the worktree.
function readTree(repo: Repo, rest: string[]): Change | null {
  const { flags, operands } = options(rest, ["--index-output"]);
  if (flags.some((f) => /^--(prefix|index-output|super-prefix)/.test(f))) return null;
  if (operands.length !== 1 && !flags.includes("--empty")) return null;
  const index = flags.includes("--empty") ? repo.names(["ls-files"]) : (() => {
    const tree = repo.tree(operands[0]!);
    if (tree === null) throw new Error("unknown tree");
    return repo.names(["diff-index", "--cached", "--name-only", "--no-renames", tree, "--"]);
  })();
  const updates = has(flags, "-u");
  const worktree = updates ? [...index, ...repo.names(["diff", "--name-only"])] : [];
  return { worktree, index };
}

// `checkout-index -a` writes every missing file, and with -f every changed one; listed paths alike.
function checkoutIndex(repo: Repo, rest: string[]): Change | null {
  const { flags, operands, paths } = options(rest);
  if (flags.some((f) => /^--(prefix|stdin|temp)/.test(f) || f === "-z")) return null;
  if (has(flags, "-n", "--no-create")) return NONE;
  const all = has(flags, "-a", "--all");
  const listed = [...(paths ?? []), ...operands].map((p) => join(repo.cwd, p));
  const force = has(flags, "-f", "--force");
  const files = all ? (force ? repo.names(["diff", "--name-only"]) : repo.names(["ls-files", "--deleted"])) : listed;
  return { worktree: files, index: [] };
}
