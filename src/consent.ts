import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonical, findRoot, samePlace, writeAtomic } from "./disk.ts";
import { git } from "./git.ts";
import { pathKey } from "./paths.ts";
import { homeDir, storageDir } from "./platform.ts";

// Consent belongs to this machine, never to committed repo files. Enabling a worktree also consents
// for its repository: every other worktree of it (a branch checked out beside it, an agent's isolated
// worktree) is protected without another approval, unless a human disabled that worktree or the project.
export function dataHome(): string {
  return storageDir("data");
}

// Written the first time a session reaches a consented root. The launcher skips the engine when no
// consent record exists; this marker keeps Stop reaching it after a script deletes the last record,
// so Stop can warn that consent disappeared mid-session.
export function markReached(data = dataHome()): void {
  const path = join(data, "reached");
  if (existsSync(path)) return;
  mkdirSync(data, { recursive: true });
  writeAtomic(path, "");
}

function file(root: string, data: string): string {
  const key = new Bun.CryptoHasher("sha256").update(canonical(root)).digest("hex");
  return join(data, "consent", `${key}.json`);
}

function repoFile(common: string, data: string): string {
  const key = new Bun.CryptoHasher("sha256").update(`repo:${common}`).digest("hex");
  return join(data, "consent", `${key}.json`);
}

function commonDir(root: string): string {
  // Git's on-disk worktree identity is stable and cheap to inspect on every hook. Respect explicit
  // Git overrides when present; GIT_INDEX_FILE does not change the repository's identity.
  if (process.env.GIT_DIR || process.env.GIT_COMMON_DIR || process.env.GIT_WORK_TREE) {
    const dir = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"])?.trim();
    if (!dir) throw new Error("Cannot verify consent: explicit Git repository is unavailable.");
    return canonical(dir);
  }
  for (let dir = root; ; dir = dirname(dir)) {
    const marker = join(dir, ".git");
    if (existsSync(marker)) {
      const pointed = statSync(marker).isDirectory() ? marker : gitDirectory(marker, dir);
      const common = join(pointed, "commondir");
      return canonical(existsSync(common) ? resolve(pointed, readFileSync(common, "utf8").trim()) : pointed);
    }
    if (dirname(dir) === dir) return canonical(root);
  }
}

// One name for every worktree of a repository. Only for caches: consent must fail when Git does not answer.
const repositoryKeys = new Map<string, string>();
export function repositoryKey(root: string): string {
  let key = repositoryKeys.get(root);
  if (key === undefined) {
    let common: string;
    try { common = commonDir(root); } catch { common = root; /* fail-closed: an unreadable repository shares nothing */ }
    repositoryKeys.set(root, key = new Bun.CryptoHasher("sha256").update(`repo:${common}`).digest("hex"));
  }
  return key;
}

function gitDirectory(marker: string, root: string): string {
  const path = /^gitdir: (.+)\r?\n?$/.exec(readFileSync(marker, "utf8"))?.[1];
  if (!path) throw new Error("Cannot verify consent: invalid .git pointer.");
  return resolve(root, path.trim());
}

type ConsentFlags = { worktree: boolean; project: boolean; enabled: boolean; named: boolean };

// One hook reads the same consent directory many times. The directory mtime changes when a record
// is added, replaced, or removed, and enable/disable drop the cache even when a filesystem clock
// would not. A read in another process has its own cache.
const flagCache = new Map<string, ConsentFlags>();
let flagStamp = "";
const hereCache = new Map<string, boolean>();
let hereStamp = "";
// Bumped when this process writes a record, so a same-millisecond replace cannot reuse the old flags.
let consentGeneration = 0;

function forgetConsent(data: string): void {
  // A record is about to change. The gathered file goes first, so that the change also counts when the
  // clock went back and the folder gets an earlier time.
  rmSync(join(data, "consent.list"), { force: true });
  consentGeneration += 1;
  flagStamp = "";
  flagCache.clear();
  hereStamp = "";
  hereCache.clear();
}

function consentStamp(data: string): string {
  const stat = statSync(join(data, "consent"), { throwIfNoEntry: false });
  return `${consentGeneration}\0${data}\0${stat === undefined ? "" : stat.mtimeMs}`;
}

// A path that is a file has no `.git` child. `stat` throws ENOTDIR there; that is a missing marker,
// the same as a directory that was never initialized.
function gitMarker(path: string): string {
  try {
    const stat = statSync(join(path, ".git"), { throwIfNoEntry: false });
    return stat === undefined ? "" : String(stat.mtimeMs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ENAMETOOLONG") return "";
    throw error;
  }
}

// One pass over the consent directory. A worktree record names `root`. A project record names `repo`.
// `named` is a non-disabled worktree record, even when `git init` moved the common dir and `enabled`
// no longer matches it.
function consentFlags(root: string, data: string): ConsentFlags {
  const stamp = consentStamp(data);
  if (stamp !== flagStamp) { flagCache.clear(); flagStamp = stamp; }
  const here = canonical(root);
  // `git init` changes the common dir without touching the consent directory. The marker's mtime
  // is part of the key, so that read is not served from the pre-init flags.
  const key = `${pathKey(here)}\0${gitMarker(here)}`;
  const cached = flagCache.get(key);
  if (cached !== undefined) return cached;
  const common = commonDir(root);
  const flags = { worktree: false, project: false, enabled: false, named: false };
  for (const record of records(data)) {
    if (record === null) continue;
    if (typeof record.root === "string" && samePlace(record.root, here)) {
      if (record.disabled === true) flags.worktree = true;
      else {
        flags.named = true;
        if ((typeof record.common === "string" && samePlace(record.common, common)) || !existsSync(join(here, ".git"))) flags.enabled = true;
      }
    }
    if (typeof record.repo === "string" && samePlace(record.repo, common)) {
      if (record.disabled === true) flags.project = true;
      else flags.enabled = flags.enabled || (existsSync(join(here, ".git")) && !samePlace(common, here));
    }
  }
  flagCache.set(key, flags);
  return flags;
}

// A human ran `pregate disable` for this worktree, or `pregate disable --project` for its repository.
// A project that was never enabled has no record. Neither one is enforced.
export function explicitlyDisabled(root: string, data = dataHome()): boolean {
  const flags = consentFlags(root, data);
  return flags.worktree || flags.project;
}

// Which recorded disable applies here. `both` means the project and this worktree are each disabled.
export function disableScope(root: string, data = dataHome()): "project" | "worktree" | "both" | null {
  const flags = consentFlags(root, data);
  if (flags.project && flags.worktree) return "both";
  if (flags.project) return "project";
  if (flags.worktree) return "worktree";
  return null;
}

// The branch checked out in this worktree, when HEAD names one. Detached HEAD has no branch.
function branchOf(root: string): string | null {
  const marker = join(root, ".git");
  if (!existsSync(marker)) return null;
  const gitDir = statSync(marker).isDirectory() ? marker : pointerDir(marker, root);
  if (gitDir === null || !existsSync(join(gitDir, "HEAD"))) return null;
  const ref = /^ref: refs\/heads\/(.+)$/.exec(readFileSync(join(gitDir, "HEAD"), "utf8").trim());
  return ref?.[1] ?? null;
}

function pointerDir(marker: string, root: string): string | null {
  const path = /^gitdir: (.+)\r?\n?$/.exec(readFileSync(marker, "utf8"))?.[1];
  return path === undefined ? null : resolve(root, path.trim());
}

// Status names the scope. A worktree disable also names the branch checked out there.
export function disabledLabel(root: string, data = dataHome()): string {
  const scope = disableScope(root, data);
  if (scope === "both") return "this project and this worktree";
  if (scope === "project") return "this project";
  const branch = branchOf(root);
  return branch === null ? "this worktree" : `this worktree (branch ${branch})`;
}

// One informational line a hook may print. It is not a denial.
export function disabledNotice(root: string, data = dataHome()): string {
  const scope = disableScope(root, data);
  const where = scope === "both" ? "this project and this worktree" : scope === "project" ? "this project" : "this worktree";
  return `PREGATE is disabled for ${where}. Pre-command and pre-edit do not block it.`;
}

export function enabled(root: string, data = dataHome()): boolean {
  const flags = consentFlags(root, data);
  // A disable of this worktree or of the whole project wins over an older enable record.
  if (flags.worktree || flags.project) return false;
  return flags.enabled;
}

// The one check for "enforced here": this directory's own project, the nearest
// .pregate/preset.json that `pregate enable` activated, not past a .git boundary.
// Home, a parent past that boundary, a pending review, and a session that reached
// some other root do not enforce here. `enabled` is false after `pregate disable`,
// so a disabled worktree is the same answer.
export function enforcedHere(dir: string): boolean {
  const stamp = consentStamp(dataHome());
  if (stamp !== hereStamp) { hereCache.clear(); hereStamp = stamp; }
  // A new `.git` in this directory is a new checkout boundary. It changes the answer without
  // rewriting the consent record, so it cannot share the previous result. A file path has none.
  const memo = `${dir}\0${gitMarker(dir)}`;
  const cached = hereCache.get(memo);
  if (cached !== undefined) return cached;
  const value = enforcedAt(dir);
  hereCache.set(memo, value);
  return value;
}

function enforcedAt(dir: string): boolean {
  let path: string;
  try { path = canonical(dir); }
  catch (error) {
    if (error instanceof Error && error.message.endsWith(": no existing ancestor")) return false;
    throw error;
  }
  let home: string | null = null;
  try { home = canonical(homeDir()); }
  catch (error) {
    if (!(error instanceof Error && error.message.endsWith(": no existing ancestor"))) throw error;
  }
  const own = (root: string) => home === null || pathKey(root) !== pathKey(home);
  // `git init` after enable changes the common dir, so `enabled` can miss a record that
  // still names this root. `named` keeps that record. A project disable wins over it.
  const accepts = (root: string) => {
    const flags = consentFlags(root, dataHome());
    return !flags.worktree && !flags.project && (flags.enabled || flags.named);
  };
  const root = findRoot(path, accepts);
  if (root !== null && own(root)) return true;
  // `pregate enable` was run for this checkout even when the preset file is gone.
  const checkout = checkoutOf(path);
  return checkout !== null && accepts(checkout) && own(checkout);
}

function checkoutOf(dir: string): string | null {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at;
    if (dirname(at) === at) return null;
  }
}

export function enable(root: string, data = dataHome()): void {
  forgetConsent(data);
  const common = commonDir(root);
  const path = file(root, data);
  mkdirSync(dirname(path), { recursive: true });
  writeAtomic(path, JSON.stringify({ root: canonical(root), common }) + "\n");
  if (existsSync(join(root, ".git")) && common !== canonical(root)) writeAtomic(repoFile(common, data), JSON.stringify({ repo: common }) + "\n");
}

// This checkout, and the repository consent other worktrees were inheriting. A worktree enabled by
// name keeps its own record. A project-level disable record is left in place.
export function disable(root: string, data = dataHome()): void {
  forgetConsent(data);
  const common = commonDir(root);
  const repo = repoFile(common, data);
  const record = existsSync(repo) ? recordFile(repo) : null;
  if (record === null || record.disabled !== true) rmSync(repo, { force: true });
  const path = file(root, data);
  mkdirSync(dirname(path), { recursive: true });
  writeAtomic(path, JSON.stringify({ root: canonical(root), common, disabled: true, scope: "worktree" }) + "\n");
}

// The whole repository. Every worktree stops, including one that was enabled by name.
export function disableProject(root: string, data = dataHome()): void {
  forgetConsent(data);
  const common = commonDir(root);
  const path = repoFile(common, data);
  mkdirSync(dirname(path), { recursive: true });
  writeAtomic(path, JSON.stringify({ repo: common, disabled: true, scope: "project" }) + "\n");
}

// This machine's registry of projects a human enabled or disabled by name, from their consent
// records. Repository-wide records name no root; a record whose project lost its preset is skipped.
export function consentedRoots(data = dataHome()): { root: string; enabled: boolean }[] {
  const found = new Map<string, boolean>();
  for (const record of records(data)) {
    if (record === null || typeof record.root !== "string" || !existsSync(join(record.root, ".pregate/preset.json"))) continue;
    found.set(canonical(record.root), record.disabled !== true);
  }
  return [...found].sort(([a], [b]) => a.localeCompare(b)).map(([root, on]) => ({ root, enabled: on }));
}

// Every existing root and repository (Git common dir) a consent record names, with or without a
// preset: whatever a hook may still gate through a record, including worktrees that only inherit
// repository consent. Engine pruning keeps what any of them pins.
export function consentedPlaces(data = dataHome()): { roots: string[]; repos: string[] } {
  const roots = new Set<string>(), repos = new Set<string>();
  const present = (value: unknown): string[] => (typeof value === "string" && existsSync(value) ? [canonical(value)] : []);
  for (const record of records(data)) {
    present(record?.root).forEach((root) => roots.add(root));
    [record?.repo, record?.common].flatMap(present).forEach((repo) => repos.add(repo));
  }
  return { roots: [...roots].sort(), repos: [...repos].sort() };
}

interface ConsentRecord { root?: unknown; disabled?: unknown; repo?: unknown; common?: unknown }

function consentRecord(text: () => string): ConsentRecord | null {
  try {
    const value: unknown = JSON.parse(text());
    return typeof value === "object" && value !== null ? value : null;
  } catch {
    return null;   // a damaged record is not a registered project; its consent is checked on use
  }
}

const recordFile = (path: string): ConsentRecord | null => consentRecord(() => readFileSync(path, "utf8"));
const recordLine = (line: string): ConsentRecord | null => consentRecord(() => line);

// ── All records in one file ──────────────────────────────────────────────────────────
// A hook asks whether anybody enabled this directory, and opening one file per project of the machine
// costs more than the rest of the hook. <DATA>/consent.list holds every record, one per line. Its
// time is the time of the consent directory plus one second, and it counts only while that is so:
// a record that is added, replaced or removed gives the directory another time. It is written only
// when the directory has been quiet for longer, so that a shell that compares whole seconds sees
// the change too. A shell can only ask which file is newer, so <DATA>/consent.since has the time of the
// directory minus one second: a directory that a backup or a corrected clock made older is not between.
const QUIET_MS = 3_000;
const mtime = (path: string): number | null => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? null;

// A backup that is copied back over newer records brings the three times back together, so the number of
// records, which <DATA>/consent.since holds, must agree too.
function gathered(data: string): boolean {
  const [since, directory, list] = ["consent.since", "consent", "consent.list"].map((name) => mtime(join(data, name)));
  return [[since, directory], [directory, list]].every(([a, b]) => a != null && b != null && Math.abs(b - a - 1_000) < 1)
    && textOf(join(data, "consent.since")) === `${recordFiles(data).length}\n`;
}

function textOf(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    // fail-closed: a gathered file that is absent, or that another user wrote, does not count. The records are read.
    return null;
  }
}

function recordFiles(data: string): string[] {
  const directory = join(data, "consent");
  return existsSync(directory) ? readdirSync(directory).filter((name) => name.endsWith(".json")).map((name) => join(directory, name)) : [];
}

function records(data: string): (ConsentRecord | null)[] {
  const text = gathered(data) ? textOf(join(data, "consent.list")) : null;
  return text === null ? recordFiles(data).map(recordFile) : text.split("\n").filter((line) => line !== "").map(recordLine);
}

// The files of a call whose launcher was killed: they can hold source text. No call lasts an hour.
export function pruneCalls(data = dataHome()): void {
  const run = join(data, "run");
  for (const name of existsSync(run) ? readdirSync(run) : []) {
    const path = join(run, name), stat = statSync(path, { throwIfNoEntry: false });
    if (stat?.isFile() && Date.now() - stat.mtimeMs > 3_600_000) rmSync(path, { force: true });
  }
}

// Called when a session starts and when a turn ends. It reads each record, so a list that differs from
// them for any reason, such as a record that a person wrote in place, does not outlive the turn.
export function gatherRecords(data = dataHome()): void {
  const list = join(data, "consent.list"), directory = join(data, "consent"), at = mtime(directory);
  const text = at === null || Date.now() - at < QUIET_MS ? null : joinedRecords(recordFiles(data));
  if (text !== null && gathered(data) && textOf(list) === text) return;
  // First, so that no old list counts with the new number when a write below fails.
  rmSync(list, { force: true });
  if (at === null || text === null) return;
  const ready = `${list}.${crypto.randomUUID()}.tmp`;
  try {
    for (const [name, content, time] of [["consent.since", `${text.split("\n").length - 1}\n`, at - 1_000], ["consent.list", text, at + 1_000]] as const) {
      writeFileSync(ready, content);
      utimesSync(ready, time / 1_000, time / 1_000);
      if (mtime(directory) === at) renameSync(ready, join(data, name));
    }
  } finally {
    rmSync(ready, { force: true });
  }
}

// Null for a few records, which are as fast in their own files, and when one cannot be read by this
// engine or spans lines: it stays where a launcher finds it.
function joinedRecords(files: string[]): string | null {
  if (files.length <= 4) return null;
  const lines = files.map((file) => readFileSync(file, "utf8").trim());
  return lines.some((line) => line.includes("\n") || recordLine(line) === null) ? null : lines.join("\n") + "\n";
}

export function status(root: string | null): string {
  if (root === null) return "This directory has no preset. Run `pregate enable`.";
  if (explicitlyDisabled(root)) return `Local consent is inactive (disabled for ${disabledLabel(root)}) in ${canonical(root)}. ${disabledNotice(root)} The human runs \`pregate enable\`.`;
  return enabled(root)
    ? `Local consent is active in ${canonical(root)} for this worktree or its repository. Consent is not enforced coverage.`
    : `Local consent is inactive in ${canonical(root)}. Run \`pregate enable\`. A committed preset is not consent.`;
}
