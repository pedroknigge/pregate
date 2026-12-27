import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compileBinary, hostTarget } from "../scripts/build.ts";
import { COMPILED_ENGINE_ENV } from "../scripts/compiled-engine.ts";
import { ENGINE_FILE } from "../src/platform.ts";

function engineKey(flavour: string): string {
  return `PREGATE_TEST_ENGINE_${flavour.toUpperCase()}`;
}

// One engine build per flavour and test process. A suite that needs the engine at a path of its
// own (its location decides what it protects) gets a copy; the build is deterministic, so a copy
// is the binary a second build would give. The path is recorded in the environment because
// `bun test --isolate` gives each file a fresh module registry in the same process.
//
// An engine protects the folder two levels above its binary (the installed layout is
// <data>/engine/<version>/pregate), so the build sits that deep: directly under the temporary
// folder it would protect every test project there.
function built(testApproval: boolean): string {
  const flavour = testApproval ? "approval" : "release";
  const key = engineKey(flavour);
  const known = process.env[key];
  if (known !== undefined && existsSync(known)) return known;
  // One folder per checkout, rebuilt by each test process and never left to pile up: `bun test`
  // does not run an exit handler, so a folder per process would stay behind on every run.
  const checkout = createHash("sha256").update(join(import.meta.dir, "..")).digest("hex").slice(0, 12);
  const outfile = join(tmpdir(), `pregate-test-engine-${checkout}`, "engine", flavour, ENGINE_FILE);
  mkdirSync(dirname(outfile), { recursive: true });
  compileBinary(hostTarget(), outfile, testApproval);
  process.env[key] = outfile;
  return outfile;
}

// The engine at `outfile`, for a suite that used to compile its own. On Windows `bun build
// --compile` adds `.exe` to an output name that lacks it, and suites name the engine without it;
// the copy lands where that build would have put it.
export function engineAt(outfile: string, testApproval = false): void {
  const target = process.platform === "win32" && !outfile.toLowerCase().endsWith(".exe") ? `${outfile}.exe` : outfile;
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(built(testApproval), target);
  // macOS scans a new executable before its first run. On a loaded computer that takes longer than the
  // five seconds that some tests give the engine, so the first run is here and has no deadline.
  if (process.platform === "darwin") Bun.spawnSync([target, "--version"], { stdout: "ignore", stderr: "ignore" });
}

// The shared engine itself, for a suite that only runs it: no copy, and macOS scans it one time for
// all the suites. A suite that changes the engine or reads its location uses `engineAt`.
export function sharedEngine(testApproval = false): string {
  return built(testApproval);
}

// The engine CI names in its environment, or the shared test-approval engine.
export function testEngine(): string {
  const env = process.env[COMPILED_ENGINE_ENV];
  if (typeof env === "string" && env.length > 0 && existsSync(env)) return env;
  return built(true);
}

// CI runs the test files in parallel processes. Each process would build into the same path, and
// Windows refuses to replace an engine that another process runs. This builds both engines one
// time, before the tests, and records them for the next steps: bun test/compiled-engine.ts
if (import.meta.main) {
  for (const testApproval of [true, false]) {
    const line = `${engineKey(testApproval ? "approval" : "release")}=${built(testApproval)}`;
    console.log(line);
    if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `${line}\n`);
  }
}
