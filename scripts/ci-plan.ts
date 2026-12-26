// What a CI run has to do. Three modes:
//   reuse   — a complete run already passed on exactly this Git tree. Nothing is tested again.
//   partial — the change holds only documentation, site or test files. The changed tests and the
//             tests that read the repository's own text run.
//   full    — anything else, and every doubt.
// The engine under test embeds src/, packs/, catalog/ and assets/, and the tests that take 80% of
// the time drive that engine. So a change there is a full run: a narrower choice would save about a
// tenth and could miss a test.
// Only a full run leaves a record (the job named by `recordName`), so a partial run never lets main
// or a release skip its tests.
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { spawnSync } from "node:child_process";

const ROOT = join(import.meta.dir, "..");
export const UNIT_SHARDS = 6;
export const WINDOWS_SHARDS = 9;
// Suites that ci.yml runs in a job of their own, or that have a native equivalent on Windows.
const OWN_JOB = ["test/default-contract-budget.e2e.test.ts"];
const NOT_ON_WINDOWS = [...OWN_JOB, ...["e2e", "launcher.e2e", "machine.e2e", "dist.e2e", "repo-hygiene.e2e", "bench-latency.e2e"].map((name) => `test/${name}.test.ts`)];

export type Mode = "reuse" | "partial" | "full";
export interface Plan { mode: Mode; reason: string; linux: string[]; windows: string[]; macosLatency: boolean }

export function recordName(tree: string): string { return `full run ${tree}`; }

// Documentation of the repository. Markdown inside packs, skills, assets and tests is data that the
// engine embeds or a test compares, and docs/examples holds programs that tests run.
function isDocs(path: string): boolean {
  return /^docs\/(?!examples\/).*\.md$/.test(path) || path.startsWith("site/") || /^[^/]+\.md$/.test(path);
}
function isTest(path: string): boolean { return /^test\/(?!fixtures\/|payloads\/|presets\/|demo-repo\/|false-positive-corpus\/).*\.test\.ts$/.test(path); }

// What the hook latency depends on: the engine, everything embedded in it, how it is built, and the
// measurement. Tests, documentation, workflows and the other scripts do not change it.
export function affectsLatency(path: string): boolean {
  return !isDocs(path) && !path.startsWith("test/") && !path.startsWith(".github/")
    && !(path.startsWith("scripts/") && !/^scripts\/(bench|build|compiled-engine)/.test(path));
}

// Tests that read this repository's documentation or site, or walk its whole tree. Measured on
// 2026-12-26: a run with every documentation file empty failed exactly in the first group. The second
// group scans tracked files, so an edit can fail it where an empty file does not.
export const TREE_TESTS = [
  "dist.e2e", "docs-check", "docs-reference-determinism", "false-positives.e2e", "fitness", "generated-reference",
  "language-packs.e2e", "readme-catalog", "rule-precision-doc", "session-trial.e2e", "session-trial",
  "action-pin", "ci-plan", "corrections", "english-only", "feature-map", "maintainability-proxies", "repo-hygiene.e2e", "repository-core", "repository-policy",
].map((name) => `test/${name}.test.ts`);

export function plan(changed: string[] | null, tests: string[], reusable: boolean): Plan {
  if (reusable) return { mode: "reuse", reason: "a complete run already passed on this tree", linux: [], windows: [], macosLatency: false };
  const full = (reason: string): Plan => ({ mode: "full", reason, linux: [], windows: [], macosLatency: changed === null || changed.some(affectsLatency) });
  if (changed === null) return full("the change is not known");
  if (changed.length === 0) return full("no changed file");
  const other = changed.find((path) => !isDocs(path) && !isTest(path));
  if (other !== undefined) return full(`${other} can affect any test`);
  const present = new Set(tests);
  const edited = changed.filter((path) => isTest(path) && present.has(path));
  return { mode: "partial", reason: "only documentation and test files changed", macosLatency: false,
    linux: [...new Set([...edited, ...TREE_TESTS])].filter((path) => !OWN_JOB.includes(path)).sort(),
    windows: edited.filter((path) => !NOT_ON_WINDOWS.includes(path)).sort() };
}

function git(...args: string[]): string | null {
  const out = spawnSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return out.status === 0 ? out.stdout : null;
}

// Files that differ between the base and the tested commit, deletions and both sides of a rename
// included. Null when the base is missing.
function changedFiles(base: string): string[] | null {
  if (base === "") return null;
  return git("diff", "--name-only", "--no-renames", "-z", base, "HEAD")?.split("\0").filter(Boolean) ?? null;
}

interface Run { id: number; head_repository: { full_name: string } | null }
interface Job { name: string; conclusion: string | null }
export type Fetch = (path: string) => Promise<unknown>;

// Whether a recent green CI run of this repository, not of a fork, recorded a full pass on `tree`.
// Any error means no: the tests run.
export async function passedBefore(tree: string, repo: string, get: Fetch): Promise<boolean> {
  try {
    const { workflow_runs: runs } = await get(`repos/${repo}/actions/workflows/ci.yml/runs?status=success&per_page=40`) as { workflow_runs: Run[] };
    const own = runs.filter((run) => run.head_repository?.full_name === repo);
    const found = await Promise.all(own.map(async (run) => {
      for (let page = 1; page <= 2; page++) {
        const { jobs } = await get(`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100&page=${page}`) as { jobs: Job[] };
        if (jobs.some((job) => job.name === recordName(tree) && job.conclusion === "success")) return true;
        if (jobs.length < 100) return false;
      }
      return false;
    }));
    return found.includes(true);
  } catch (error) {
    console.error(`No earlier result could be read: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function github(path: string): Promise<unknown> {
  const response = await fetch(`https://api.github.com/${path}`, { signal: AbortSignal.timeout(15_000),
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${process.env.GITHUB_TOKEN ?? ""}` } });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}`);
  return response.json();
}

const shards = (n: number): string[] => Array.from({ length: n }, (_, i) => `${i + 1}/${n}`);

export function outputs(p: Plan, tree: string): Record<string, string> {
  const full = p.mode === "full";
  const latency = [
    { os: "ubuntu-latest", check: "bench", routes: "all" },
    { os: "windows-latest", check: "latency (windows-latest, 200 lines)", routes: "200" },
    { os: "windows-latest", check: "latency (windows-latest, 2,000 lines)", routes: "2000" },
    ...(p.macosLatency ? [{ os: "macos-latest", check: "latency (macos-latest)", routes: "all" }] : []),
  ];
  return {
    mode: p.mode, tree, record: recordName(tree),
    linux_tests: p.linux.join(" "), windows_tests: p.windows.join(" "),
    unit_shards: JSON.stringify(shards(full ? UNIT_SHARDS : 1)),
    windows_shards: JSON.stringify(shards(full ? WINDOWS_SHARDS : 1)),
    windows: String(full || p.windows.length > 0),
    latency: JSON.stringify(latency),
  };
}

if (import.meta.main) {
  const tree = git("rev-parse", "HEAD^{tree}")?.trim();
  if (!tree) throw new Error("ci-plan: this is not a Git checkout.");
  const tests = [...new Glob("test/**/*.test.ts").scanSync({ cwd: ROOT })].map((path) => path.replaceAll("\\", "/"));
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const reusable = repo !== "" && process.env.PREGATE_CI_FULL !== "1" && await passedBefore(tree, repo, github);
  // Only a pull request may run less than everything. Main is where the whole suite closes the gap.
  const changed = process.env.GITHUB_EVENT_NAME === "pull_request" ? changedFiles(process.env.BASE ?? "") : null;
  const result = plan(changed, tests, reusable);
  const out = outputs(result, tree);
  console.log(`${result.mode}: ${result.reason}.`);
  for (const [name, value] of Object.entries(out)) console.log(`${name}=${value}`);
  const file = process.env.GITHUB_OUTPUT;
  if (file && existsSync(file)) appendFileSync(file, Object.entries(out).map(([name, value]) => `${name}=${value}\n`).join(""));
}
