import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { recordEvidence } from "../scripts/verify-candidate.ts";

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

// A failed step writes its log before the record. The output folder must already exist, or that
// write throws ENOENT and candidate.json is never created.
test("a failed step writes its log and a fail record into a directory that does not exist yet", () => {
  const dir = mkdtempSync(join(tmpdir(), "pregate-candidate-fail-"));
  const out = join(dir, "evidence", "0.0.0", "candidate.json");
  const log = `${out}.probe.log`;
  expect(existsSync(dirname(out))).toBe(false);
  try {
    const code = recordEvidence(out, { probe: ["-e", "process.exit(1)"] });
    expect(code).toBe(1);
    expect(existsSync(log)).toBe(true);
    expect(readFileSync(log, "utf8")).not.toContain("ENOENT");
    const record = JSON.parse(readFileSync(out, "utf8")) as { verdict: string; steps: { name: string; exit: number | null }[] };
    expect(record.verdict).toBe("fail");
    expect(record.steps.map((step) => [step.name, step.exit])).toEqual([["probe", 1]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
