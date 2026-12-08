// Splits `bun test` into the fast half and the compiled-binary half. A shell glob of
// `test/*.test.ts` misses `test/harness/` and drops `test/e2e.test.ts` from both halves:
// `grep -v e2e` excludes it, and `*.e2e.test.ts` does not name it. `e2e-real-evidence.test.ts`
// is a unit file whose name contains "e2e"; it stays in the fast half.
import { availableParallelism } from "node:os";
import { Glob } from "bun";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

// Files are independent processes under --parallel. Six workers is the measured stable point
// on an 18-core machine: 47 s for the fast profile instead of 354-540 s, with zero failures.
// Twelve workers contend on shared git and cache state; a two-core runner gets two workers.
// PREGATE_TEST_WORKERS overrides the count.
// The compiled and end-to-end profiles stay sequential: they assert real git deadlines and
// build times, and worker contention makes those assertions fail.
export function workers(): number {
  const requested = Number(process.env.PREGATE_TEST_WORKERS);
  if (Number.isInteger(requested) && requested > 0) return requested;
  return Math.max(2, Math.min(6, Math.floor(availableParallelism() / 2)));
}

// Compiled-engine and process-heavy unit files. They are not e2e by name, but a local loop that
// builds or drives the engine is not a fast loop. The fast profile state is explicit and tested.
// The list also holds the files that assert real deadlines or scan the whole repository (git,
// approve-commit, dependency-cache, ratchet, english-only); under parallel workers those exceed
// their internal budgets. They stay in the sequential release loop.
const SLOW = new Set([
  "demo", "gate", "packs", "guided", "guided-update", "onboard", "fitness", "approval", "audit",
  "audit-incremental", "rules-draft", "pack-adoption", "agent-proposals", "import-type-parser", "issue-transport",
  "git", "approve-commit", "dependency-cache", "ratchet", "english-only",
]);

export function isE2eTest(rel: string): boolean {
  const base = rel.split(/[/\\]/).pop() ?? rel;
  return base === "e2e.test.ts" || base.endsWith(".e2e.test.ts");
}

export function partition(root = ROOT): { all: string[]; unit: string[]; e2e: string[]; fast: string[]; slow: string[] } {
  const all = [...new Glob("**/*.test.ts").scanSync({ cwd: join(root, "test") })].map((file) => file.split("\\").join("/")).sort();
  const unit = all.filter((file) => !isE2eTest(file));
  const e2e = all.filter(isE2eTest);
  const missing = [...SLOW].filter((name) => !all.includes(`${name}.test.ts`));
  if (missing.length > 0) throw new Error(`test-split: missing slow file ${missing.join(", ")}`);
  const name = (file: string) => file.replace(/\.test\.ts$/, "");
  const slow = unit.filter((file) => SLOW.has(name(file)));
  const fast = unit.filter((file) => !SLOW.has(name(file)));
  return { all, unit, e2e, fast, slow };
}

if (import.meta.main) {
  const which = process.argv[2];
  const { all, unit, e2e, fast } = partition();
  const files = which === "unit" ? unit : which === "e2e" ? e2e : which === "fast" ? fast : which === "all" ? all : null;
  if (files === null || files.length === 0) {
    console.error("usage: bun scripts/test-split.ts all|unit|e2e|fast");
    process.exit(2);
  }
  if (which === "fast") {
    console.error(`FAST PROFILE: ${fast.length}/${all.length} test files. It does not build a binary, run an end-to-end hook, or measure latency. Use bun run test:release before release.`);
  }
  // Only the fast profile runs files in parallel. The compiled and end-to-end profiles assert
  // real deadlines, so a loaded machine turns them into false failures.
  const parallel = which === "fast" ? workers() : null;
  console.error(parallel === null ? `${(which ?? "all").toUpperCase()}: ${files.length} test files, sequential.` : `${(which ?? "all").toUpperCase()}: ${files.length} test files, ${parallel} workers.`);
  const result = spawnSync(process.execPath, ["test", ...(parallel === null ? [] : [`--parallel=${parallel}`, "--timeout=20000"]), ...files.map((file) => join("test", file))], { cwd: ROOT, stdio: "inherit" });
  process.exit(result.status ?? 1);
}
