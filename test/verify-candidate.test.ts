import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

// The record starts a Bun process; the check is the file path, not the process startup budget.
setDefaultTimeout(20_000);

// The release checklist ran this on a fresh clone and failed at the final write: evidence/ is
// gitignored, so the version directory did not exist. The record must create its own path.
test("verify-candidate creates the evidence directory before it writes", () => {
  const dir = mkdtempSync(join(tmpdir(), "pregate-candidate-"));
  const out = join(dir, "evidence", "0.0.0", "candidate.json");
  const skip = [
    "typecheck", "suite", "build", "smoke", "latency",
    ...(process.platform === "darwin" ? ["latency-ref"] : []),
  ].join(",");
  const run = Bun.spawnSync([process.execPath, "scripts/verify-candidate.ts", out, "--skip", skip], {
    cwd: ROOT, stdout: "pipe", stderr: "pipe",
  });
  try {
    expect(run.exitCode, run.stderr.toString()).toBe(1);
    const record = JSON.parse(readFileSync(out, "utf8")) as { verdict: string; steps: { exit: number | null }[] };
    expect(record.verdict).toBe("incomplete");
    expect(record.steps.every((step) => step.exit === null)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
