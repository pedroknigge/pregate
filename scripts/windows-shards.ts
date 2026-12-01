// Hosted Windows runners start a compiled engine several times slower than Linux, and
// `bun test --shard` splits files by count. On run 46663307964 that put the slow files in
// shard 2/3, which was still passing tests when the 30-minute job cancelled it.
//
// Durations in windows-shard-durations.json are per-file wall times from that run's logs
// (the gap between bun's `##[group]` lines). Seven files had not finished: shard 2 was
// cancelled during supervisor.e2e, and the six files after it never started. Those, and
// this planner's own test, use the allowances named in ESTIMATED. atomic-write is recorded
// as 5s: on that run it spent 761s retrying a rename onto a directory, which is not a
// sharing lock. Shard 1 also type-checks, checks the docs, builds the Windows archive and
// dogfoods, so the packer treats that setup as time already used.
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

export const WINDOWS_SHARDS = 5;

// Same files the Windows job used to pass to `--path-ignore-patterns`. POSIX shell
// fixtures stay on Linux; their Windows counterparts live in other files.
export const WINDOWS_IGNORED = [
  "test/launcher.e2e.test.ts",
  "test/machine.e2e.test.ts",
  "test/dist.e2e.test.ts",
  "test/default-contract-budget.e2e.test.ts",
  "test/e2e.test.ts",
  "test/repo-hygiene.e2e.test.ts",
  "test/bench-latency.e2e.test.ts",
] as const;

// Run 46663307964 attempt 1: shard 1's job was 1614s and its test runner 1383s.
export const SHARD_ONE_OVERHEAD_SECONDS = 230;
// Shard 3's job was 812s and its test runner 727s. 100s covers a slower Defender pass.
export const OTHER_SHARD_OVERHEAD_SECONDS = 100;
// Archive, typecheck, doc checks, the rules catalog and dogfooding run only on shard 1.
export const SHARD_ONE_SETUP_SECONDS = SHARD_ONE_OVERHEAD_SECONDS - OTHER_SHARD_OVERHEAD_SECONDS;

export const ESTIMATED = [
  "test/supervisor.e2e.test.ts",
  "test/windows-distribution.e2e.test.ts",
  "test/unenforced-deny.e2e.test.ts",
  "test/tanstack-query.e2e.test.ts",
  "test/windows.test.ts",
  "test/ts.test.ts",
  "test/vendor.test.ts",
  "test/windows-shards.test.ts",
] as const;

export interface WindowsShardPlan {
  shards: string[][];
  testSeconds: number[];
  jobSeconds: number[];
}

export function windowsCandidates(root = ROOT): string[] {
  const ignored = new Set<string>(WINDOWS_IGNORED);
  return [...new Glob("**/*.test.ts").scanSync({ cwd: join(root, "test") })]
    .map((file) => `test/${file.split("\\").join("/")}`)
    .filter((file) => !ignored.has(file))
    .sort();
}

function at(loads: number[], index: number): number {
  const value = loads[index];
  if (value === undefined) throw new Error(`missing shard ${index + 1}`);
  return value;
}

export function readWindowsDurations(root = ROOT): Record<string, number> {
  const parsed: unknown = JSON.parse(readFileSync(join(root, "scripts/windows-shard-durations.json"), "utf8"));
  if (typeof parsed !== "object" || parsed === null || !("files" in parsed)) throw new Error("windows shard durations are missing files");
  const files = parsed.files;
  if (typeof files !== "object" || files === null) throw new Error("windows shard durations are missing files");
  const durations: Record<string, number> = {};
  for (const [file, seconds] of Object.entries(files)) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) throw new Error(`windows shard duration for ${file} is not a number of seconds`);
    durations[file] = seconds;
  }
  return durations;
}

export function windowsShardPlan(root = ROOT): WindowsShardPlan {
  const durations = readWindowsDurations(root);
  const files = windowsCandidates(root);
  const known = new Set(files);
  const missing = files.filter((file) => durations[file] === undefined);
  const orphan = Object.keys(durations).filter((file) => !known.has(file)).sort();
  if (missing.length > 0 || orphan.length > 0) {
    throw new Error(`windows shard durations do not match the suite:\n${[
      ...missing.map((file) => `  missing ${file}`),
      ...orphan.map((file) => `  orphan ${file}`),
    ].join("\n")}`);
  }
  const loads = Array.from({ length: WINDOWS_SHARDS }, (_, index) => index === 0 ? SHARD_ONE_SETUP_SECONDS : 0);
  const shards: string[][] = Array.from({ length: WINDOWS_SHARDS }, () => []);
  const ranked = [...files].sort((a, b) => atSeconds(durations, b) - atSeconds(durations, a) || (a < b ? -1 : a > b ? 1 : 0));
  for (const file of ranked) {
    let best = 0;
    for (let index = 1; index < WINDOWS_SHARDS; index++) if (at(loads, index) < at(loads, best)) best = index;
    loads[best] = at(loads, best) + atSeconds(durations, file);
    shards[best]?.push(file);
  }
  for (const shard of shards) shard.sort();
  const testSeconds = shards.map((shard) => shard.reduce((sum, file) => sum + atSeconds(durations, file), 0));
  const jobSeconds = testSeconds.map((seconds, index) => seconds + (index === 0 ? SHARD_ONE_OVERHEAD_SECONDS : OTHER_SHARD_OVERHEAD_SECONDS));
  return { shards, testSeconds, jobSeconds };
}

function atSeconds(durations: Record<string, number>, file: string): number {
  const seconds = durations[file];
  if (seconds === undefined) throw new Error(`windows shard durations missing ${file}`);
  return seconds;
}

function shardList(plan: WindowsShardPlan, number: number): string[] {
  if (!Number.isInteger(number) || number < 1 || number > WINDOWS_SHARDS) {
    throw new Error(`usage: bun scripts/windows-shards.ts files <1-${WINDOWS_SHARDS}>`);
  }
  const files = plan.shards[number - 1];
  if (files === undefined || files.length === 0) throw new Error(`Windows shard ${number} has no test files`);
  return files;
}

if (import.meta.main) {
  const command = process.argv[2];
  try {
    const plan = windowsShardPlan();
    if (command === "files") {
      process.stdout.write(`${shardList(plan, Number(process.argv[3])).join("\n")}\n`);
    } else if (command === "plan") {
      plan.jobSeconds.forEach((job, index) => {
        const tests = plan.testSeconds[index];
        console.log(`shard ${index + 1}: ${plan.shards[index]?.length ?? 0} files, tests ${tests?.toFixed(0)}s, estimated job ${job?.toFixed(0)}s`);
      });
    } else {
      throw new Error("usage: bun scripts/windows-shards.ts files <n> | plan");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
