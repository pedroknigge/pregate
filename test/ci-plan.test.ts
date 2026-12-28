import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { affectsLatency, type Fetch, outputs, passedBefore, plan, recordName, TREE_TESTS, UNIT_SHARDS, WINDOWS_SHARDS } from "../scripts/ci-plan.ts";

const TESTS = ["test/state.test.ts", "test/launcher.e2e.test.ts", "test/default-contract-budget.e2e.test.ts"];
const of = (...changed: string[]) => plan(changed, TESTS, false);

test("a change that is not only documentation or tests is a full run, and so is every doubt", () => {
  for (const path of ["src/gate.ts", "packs/node/source.json", "packs/node/README.md", "assets/launcher.sh", "catalog/source.json", "skills/pregate/SKILL.md",
    "package.json", "bun.lock", "scripts/build.ts", "test/compiled-engine.ts", "test/fixtures/a.test.ts", "test/demo-repo/src/a.test.ts", ".github/workflows/ci.yml",
    ".pregate/preset.json", "docs/examples/dcouplr-logging/quality/verify.cjs.fixture", "docs/examples/a.md", "new-folder/file"]) {
    expect(of("docs/guide.md", path).mode, path).toBe("full");
  }
  expect(plan(null, TESTS, false)).toMatchObject({ mode: "full", macosLatency: true });
  expect(plan([], TESTS, false).mode).toBe("full");
});

test("documentation runs the tests that read it, on Linux only", () => {
  expect(of("docs/guides/a.md", "README.md", "site/index.html")).toMatchObject({ mode: "partial", linux: [...TREE_TESTS].sort(), windows: [], macosLatency: false });
});

test("every test that reads a documentation page of this repository is in the list for documentation changes", () => {
  const root = join(import.meta.dir, "..");
  const files = [...new Bun.Glob("test/**/*.test.ts").scanSync({ cwd: root })].map((path) => path.replaceAll("\\", "/"));
  expect(TREE_TESTS.filter((path) => !files.includes(path))).toEqual([]);
  // A read by a literal path from the repository root. docs/examples is not documentation here: a change there is a full run.
  const reads = /(?:readFileSync|Bun\.file)\([^\n]*(?:import\.meta\.dir|\b(?:ROOT|repo)\b)[^\n]*["'`/](?:docs\/(?!examples)[\w./-]*\.md|site\/|README\.md|CHANGELOG\.md)/;
  expect(files.filter((path) => reads.test(readFileSync(join(root, path), "utf8")) && !TREE_TESTS.includes(path))).toEqual([]);
});

test("a changed test runs on both systems, and a deleted one or one with no Windows form is left out", () => {
  expect(of("test/state.test.ts", "test/launcher.e2e.test.ts", "test/gone.test.ts")).toMatchObject({ mode: "partial",
    linux: [...TREE_TESTS, "test/launcher.e2e.test.ts", "test/state.test.ts"].sort(), windows: ["test/state.test.ts"] });
});

test("macOS measures latency only when the engine, the launcher or the measurement changes", () => {
  for (const path of ["src/gate.ts", "assets/launcher.sh", "packs/node/source.json", "catalog/source.json", "package.json", "scripts/bench.ts", "bench/latency-baseline.json"]) expect(affectsLatency(path), path).toBe(true);
  for (const path of ["test/compiled-engine.ts", ".github/workflows/ci.yml", "scripts/site-check.ts", "docs/a.md"]) expect(affectsLatency(path), path).toBe(false);
  const names = (macosLatency: boolean) => (JSON.parse(outputs({ mode: "full", reason: "", linux: [], windows: [], macosLatency }, "t").latency!) as { os: string }[]).map(({ os }) => os);
  expect(names(true)).toEqual(["windows-latest", "windows-latest", "macos-latest"]);
  expect(names(false)).toEqual(["windows-latest", "windows-latest"]);
});

test("a reused result runs nothing, and a full one runs every shard", () => {
  expect(plan(["src/gate.ts"], TESTS, true)).toMatchObject({ mode: "reuse", linux: [], windows: [] });
  expect(outputs(plan(null, TESTS, true), "t")).toMatchObject({ mode: "reuse", windows: "false" });
  const full = outputs(plan(null, TESTS, false), "t");
  expect(JSON.parse(full.unit_shards!)).toHaveLength(UNIT_SHARDS);
  expect(JSON.parse(full.windows_shards!)).toHaveLength(WINDOWS_SHARDS);
  expect(full).toMatchObject({ windows: "true", record: "full run t" });
  expect(outputs(of("test/state.test.ts"), "t")).toMatchObject({ windows: "true", unit_shards: '["1/1"]', windows_shards: '["1/1"]' });
});

const api = (runs: { id: number; repo: string | null }[], jobs: Record<number, { name: string; conclusion: string }[]>): Fetch => async (path) => {
  const id = /runs\/(\d+)\/jobs/.exec(path)?.[1];
  return id === undefined ? { workflow_runs: runs.map(({ id, repo }) => ({ id, head_repository: repo === null ? null : { full_name: repo } })) } : { jobs: jobs[Number(id)] ?? [] };
};

test("only a complete run of this repository on the same tree counts as an earlier pass", async () => {
  const ok = [{ name: recordName("aaa"), conclusion: "success" }];
  expect(await passedBefore("aaa", "me/repo", api([{ id: 1, repo: "me/repo" }, { id: 2, repo: "me/repo" }], { 2: ok }))).toBe(true);
  expect(await passedBefore("bbb", "me/repo", api([{ id: 1, repo: "me/repo" }], { 1: ok }))).toBe(false);
  expect(await passedBefore("aaa", "me/repo", api([{ id: 1, repo: "fork/repo" }, { id: 2, repo: null }], { 1: ok, 2: ok }))).toBe(false);
  expect(await passedBefore("aaa", "me/repo", api([{ id: 1, repo: "me/repo" }], { 1: [{ name: recordName("aaa"), conclusion: "skipped" }] }))).toBe(false);
  expect(await passedBefore("aaa", "me/repo", async () => { throw new Error("offline"); })).toBe(false);
});

interface Job { needs?: string | string[]; if?: string; name?: string; outputs?: Record<string, string>; steps?: { name?: string; if?: string; run?: string; env?: Record<string, string> }[] }
const workflow = (name: string) => (Bun.YAML.parse(readFileSync(join(import.meta.dir, "../.github/workflows", name), "utf8")) as { jobs: Record<string, Job> }).jobs;
const needs = (job: Job): string[] => [job.needs ?? []].flat();

test("the record of a complete run depends on every job of the workflow", () => {
  const jobs = workflow("ci.yml"), reached = new Set<string>(), queue = needs(jobs.record!);
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    if (reached.has(next)) continue;
    reached.add(next);
    queue.push(...needs(jobs[next]!));
  }
  // hygiene never runs on a pull request, so a record cannot wait for it: it runs on every push to main.
  expect(Object.keys(jobs).filter((name) => !reached.has(name)).sort()).toEqual(["hygiene", "record"]);
  expect(jobs.record!.if).toBe("needs.plan.outputs.mode == 'full'");
  expect(jobs.hygiene!.if).toBe("github.event_name != 'pull_request'");
});

// The ruleset of main requires `test` and `windows` alone, so what must block a merge has to reach them.
test("the required checks always answer, and cover every job that blocks a merge", () => {
  const jobs = workflow("ci.yml");
  for (const name of ["test", "windows"]) {
    expect(jobs[name]!.if, name).toBe("${{ always() }}");
    expect(jobs[name]!.name, name).toBeUndefined();
  }
  const covered = [...needs(jobs.test!), ...needs(jobs.windows!)];
  const free = Object.keys(jobs).filter((name) => !covered.includes(name)).sort();
  expect(free).toEqual(["hygiene", "latency", "record", "test", "windows", "windows-bootstrap"]);
  // Each needed job is judged, not only waited for.
  const judged = Object.values(jobs.test!.steps![0]!.env!).join(" ");
  for (const name of needs(jobs.test!)) expect(judged).toContain(`needs.${name}.result`);
});

// The step runs on Linux only.
test.skipIf(process.platform === "win32")("the required check passes only when each job has the result that the plan needs", () => {
  const { env, run } = workflow("ci.yml").test!.steps![0]!;
  const results = Object.keys(env!).filter((key) => key !== "MODE" && key !== "PLAN" && key !== "UNIT");
  expect(results).toHaveLength(7);
  const passes = (mode: string, unit: string, rest: string, change: Record<string, string> = {}): boolean =>
    // GitHub runs a step without a named shell as `bash -e`.
    Bun.spawnSync(["bash", "-e", "-c", run!], { stdout: "ignore", stderr: "ignore",
      env: { PATH: process.env.PATH, MODE: mode, PLAN: "success", UNIT: unit, ...Object.fromEntries(results.map((key) => [key, rest])), ...change } }).exitCode === 0;
  expect(passes("full", "success", "success")).toBe(true);
  expect(passes("partial", "success", "skipped")).toBe(true);
  expect(passes("reuse", "skipped", "skipped")).toBe(true);
  for (const result of ["failure", "cancelled", "skipped", ""]) {
    for (const key of ["PLAN", "UNIT", ...results]) expect(passes("full", "success", "success", { [key]: result }), `full ${key} ${result}`).toBe(false);
  }
  for (const key of ["PLAN", "UNIT", ...results]) expect(passes("partial", "success", "skipped", { [key]: "failure" }), `partial ${key}`).toBe(false);
  for (const mode of ["", "other", "none"]) for (const result of ["success", "skipped", ""]) expect(passes(mode, result, result), `${mode} ${result}`).toBe(false);
});

test("a release skips its tests only for a reused result, and always builds, checks and installs its own files", () => {
  const jobs = workflow("release.yml");
  const step = jobs.test!.steps!.find(({ name }) => name === "Tests")!;
  expect(step).toMatchObject({ if: "steps.plan.outputs.mode != 'reuse'", run: "bun test" });
  expect(needs(jobs.publish!)).toEqual(["test", "build", "native"]);
  for (const name of ["engines", "build", "native", "bootstrap", "windows-bootstrap"]) expect(jobs[name]!.if, name).toBeUndefined();
  // A run by hand on a branch builds and checks; the two bootstraps need publish, so they stop with it.
  expect(jobs.publish!.if).toBe("github.ref_type == 'tag'");
  for (const name of ["bootstrap", "windows-bootstrap"]) expect(needs(jobs[name]!)).toEqual(["publish"]);
});

test("a file that the parallel shards leave out runs in a step of its own", () => {
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  const parallel = workflow.split("\n").filter((line) => line.includes("bun test --parallel"));
  expect(parallel).toHaveLength(2);
  const alone = workflow.split("\n").filter((line) => /bun test (?!--parallel)/.test(line)).join("\n");
  const [linux] = parallel.map((line) => /test\/\{([^}]+)\}/.exec(line)![1]!.split(","));
  for (const name of linux!) expect(alone).toContain(`test/${name}.test.ts`);
  for (const line of parallel) for (const name of ["bench-latency.e2e", "launcher.e2e", "lock-cache.e2e", "event-cap.e2e", "git"]) expect(line).toContain(name);
});
