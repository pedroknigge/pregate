import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ESTIMATED, OTHER_SHARD_OVERHEAD_SECONDS, SHARD_ONE_OVERHEAD_SECONDS, WINDOWS_IGNORED, WINDOWS_SHARDS,
  readWindowsDurations, windowsCandidates, windowsShardPlan,
} from "../scripts/windows-shards.ts";

const ROOT = join(import.meta.dir, "..");

test("Windows shards cover every hosted file once and stay under the 30-minute job", () => {
  const plan = windowsShardPlan(ROOT);
  const files = windowsCandidates(ROOT);
  expect(plan.shards).toHaveLength(WINDOWS_SHARDS);
  expect(plan.shards.flat().sort()).toEqual(files);
  expect(new Set(plan.shards.flat()).size).toBe(files.length);
  for (const shard of plan.shards) expect(shard.length).toBeGreaterThan(0);
  for (const ignored of WINDOWS_IGNORED) expect(files).not.toContain(ignored);

  const durations = readWindowsDurations(ROOT);
  for (const file of ESTIMATED) expect(durations[file]).toBeGreaterThan(0);
  // The file that filled shard 2. A zero here would pack a different suite than the one that timed out.
  expect(durations["test/property/atomic-write.test.ts"]).toBeGreaterThan(700);

  // 22 minutes leaves variance inside the 30-minute limit without raising it.
  for (const job of plan.jobSeconds) expect(job).toBeLessThan(22 * 60);
  const overhead = plan.jobSeconds.map((job, index) => job - (plan.testSeconds[index] ?? 0));
  expect(overhead[0]).toBe(SHARD_ONE_OVERHEAD_SECONDS);
  expect(overhead.slice(1).every((seconds) => seconds === OTHER_SHARD_OVERHEAD_SECONDS)).toBe(true);

  const workflow = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  const job = workflow.slice(workflow.indexOf("  windows-suite:"), workflow.indexOf("  windows:\n"));
  expect(job).toContain("name: windows (${{ matrix.shard }}/5)");
  expect(job).toContain("shard: [1, 2, 3, 4, 5]");
  expect(job).toContain("timeout-minutes: 30");
  expect(job).toContain("bun scripts/windows-shards.ts files ${{ matrix.shard }}");
  expect(job).toContain("bun test --isolate --timeout 20000 @files");
  expect(job).not.toContain("--shard=");
  expect(workflow).toContain("name: Every Windows shard passed");
});
