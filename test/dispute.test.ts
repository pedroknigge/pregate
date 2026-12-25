import { expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compile, fixtureLock } from "../src/compile.ts";
import { enable } from "../src/consent.ts";
import { canonical, readTree } from "../src/disk.ts";
import { dispute } from "../src/dispute-command.ts";
import { analyze } from "../src/evaluate.ts";
import { testCheck } from "../src/fixtures.ts";
import { disputes, records } from "../src/recorded.ts";
import { summarize } from "../src/report.ts";
import { prunePlan, storageInspection } from "../src/storage.ts";
import { clock, LOCK, onPreEdit, PRESET, sourcesOf, VERSIONS } from "../src/gate.ts";
import { eventName, history, H, key, record, sha256, stateDir } from "../src/state.ts";
import type { CallEvent, Check, Fixture, Session } from "../src/types.ts";
import { pathKey, slash } from "../src/paths.ts";
import { policyFixture } from "./policy-fixtures.ts";
import { removeTree } from "./remove-tree.ts";

async function withCleanupAsync<T>(work: () => Promise<T>, cleanup: () => void | Promise<void>): Promise<T> {
  try { return await work(); } finally { await cleanup(); }
}

// Cases spawn git or the engine; on Windows each spawn costs 0.3-1 s.
setDefaultTimeout(60_000);

const session: Session = { id: "dispute-test", harness: "codex", agentId: null, turnId: "t", interactive: false };
const path = "src/domain/total.ts";
const was = "export function total(a: number, b: number, c: number, d: number): number {\n  return a + b + c + d;\n}\n";
const denied = was.replace("d: number", "d: number, e: number").replace(" + d;", " + d + e;");

async function inRepo(run: (root: string) => Promise<void>): Promise<void> {
  await inProject({}, async (root) => {
    const decision = await edit(root, "denied", denied);
    expect(decision.verdict).toBe("deny");
    expect(decision.full).toContain("ask the user to run `pregate dispute --last`");
    process.chdir(root);
    await run(root);
  });
}

function edit(root: string, callId: string, content: string, target = path) {
  return onPreEdit([{ session, callId, tool: "apply_patch", path: join(root, target), edit: { form: "full", content }, from: null }]);
}

const only = <T>(items: T[]): T => { expect(items).toHaveLength(1); return items[0]!; };
const events = (root: string, target = path) => history(key(session), "-", H(pathKey(join(root, target))));
const blobs = () => { const dir = join(stateDir(), "sessions", readdirSync(join(stateDir(), "sessions"))[0]!, "blobs"); return existsSync(dir) ? readdirSync(dir).sort() : []; };

async function inProject(preset: { enforcement?: string; overrides?: Record<string, unknown> }, run: (root: string) => Promise<void>): Promise<void> {
  const area = realpathSync(mkdtempSync(join(tmpdir(), "pregate-dispute-"))), root = canonical(join(area, "repo"));
  const cwd = process.cwd(), vars = ["HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "TMPDIR", "CODEX_HOME", "GROK_HOME"] as const;
  const saved = vars.map((v) => process.env[v]);
  vars.forEach((v) => { process.env[v] = join(area, v.toLowerCase()); mkdirSync(process.env[v]!, { recursive: true }); });
  await withCleanupAsync(async () => {
    cpSync(join(cwd, "test/demo-repo"), root, { recursive: true });
    mkdirSync(join(root, ".pregate"));
    const base = JSON.parse(policyFixture(readFileSync(join(cwd, "catalog/presets/backend-clean-ddd.json"), "utf8"))) as { overrides?: Record<string, unknown> };
    writeFileSync(join(root, PRESET), JSON.stringify({ ...base, ...preset, overrides: { ...base.overrides, "clean-code/CC-FN-002": "deny", ...preset.overrides } }));
    const compiled = compile(readFileSync(join(root, PRESET), "utf8"), sourcesOf(root), VERSIONS);
    if ("errors" in compiled) throw new Error(compiled.errors.join("\n"));
    writeFileSync(join(root, LOCK), compiled.text);
    writeFileSync(join(root, path), was);
    for (const args of [["init", "-q"], ["add", "-A"], ["commit", "-qm", "debt"]]) {
      const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: root });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    }
    enable(root);
    await run(root);
  }, () => {
    process.chdir(cwd);
    vars.forEach((v, i) => saved[i] === undefined ? delete process.env[v] : process.env[v] = saved[i]);
    removeTree(area);
  });
}

test("dispute --last and event ID draft recorded code and baseline without changing the contract", () => inRepo(async (root) => {
  const preset = readFileSync(join(root, PRESET), "utf8"), lock = readFileSync(join(root, LOCK), "utf8");
  const sid = key(session), event = history(sid, "-", H(pathKey(join(root, path))))[0]!;
  const folder = readdirSync(join(stateDir(), "sessions"))[0]!;
  const id = sha256(`${folder}\0${eventName(event)}`).slice(0, 24);
  const other: CallEvent = { ...event, root: "/another/repo", at: event.at + 1, callId: "other" };
  record(sid, other, denied, was);
  const result = dispute(["--last"]);
  expect(result.code).toBe(0);
  expect(result.text).toContain(`Event ID: ${id}`);
  expect(result.text).toContain("pregate rules test .");
  expect(result.text).toContain("D27 one-click human approval");
  const dir = result.text.split("\n")[0]!.slice("Fixture candidates: ".length);
  expect(dir.startsWith(slash(join(root, "pregate-drafts/")))).toBe(true);
  const tree = readTree(dir, true);
  const fixturePath = Object.keys(tree).find((f) => f.endsWith("/fixture.json"))!;
  const fixture = JSON.parse(tree[fixturePath]!);
  expect(fixture.expect).toEqual({ verdict: "pass" });
  expect(fixture.params.max).toBe(3);
  expect(fixture.before).toBe("before/");
  expect(tree[fixturePath.replace("fixture.json", `files/${path}.fixture`)]).toBe(denied);
  expect(tree[fixturePath.replace("fixture.json", `before/${path}.fixture`)]).toBe(was);
  expect(tree[fixturePath.replace("fixture.json", "NOTE.md")]).toContain("clean-code/CC-FN-002");
  const catalog = readTree(join(import.meta.dir, "../packs/clean-code"), true);
  const candidate = Object.fromEntries(Object.entries(tree).map(([p, text]) => [p.slice("clean-code/".length), text]));
  const tested = testCheck({ ...catalog, ...candidate }, "clean-code/complexity/fn-max-params", clock);
  expect(tested.ok).toBe(false);
  expect(tested.lines.some((l) => l.startsWith("FAIL") && l.includes(`pass/dispute-${id}`) && l.includes("fail [1(5)]"))).toBe(true);
  expect(dispute([id]).code).toBe(0);
  expect(dispute([]).code).toBe(0);
  expect(readFileSync(join(root, PRESET), "utf8")).toBe(preset);
  expect(readFileSync(join(root, LOCK), "utf8")).toBe(lock);
  expect(readFileSync(join(root, path), "utf8")).toBe(was);
}));

test("dispute rejects unknown IDs, unavailable replay metadata and corrupted blobs", () => inRepo(async (root) => {
  expect(dispute(["../event"]).code).toBe(1);
  expect(dispute(["--last", "extra"]).code).toBe(1);
  expect(dispute(["0".repeat(24)]).text).toContain("No matching finding recorded");
  const sid = key(session), event = history(sid, "-", H(pathKey(join(root, path))))[0]!;
  const blob = join(stateDir(), "sessions", readdirSync(join(stateDir(), "sessions"))[0]!, "blobs", event.afterSha!);
  writeFileSync(blob, "corrupted");
  expect(dispute(["--last"]).text).toContain("does not match its recorded hash");
  expect(existsSync(join(root, "pregate-drafts"))).toBe(false);
  record(sid, { ...event, dispute: undefined, beforeSha: null, afterSha: null, callId: "legacy", at: event.at + 1 }, null);
  expect(dispute(["--last"]).text).toContain("Reproduce it with the current engine");
}));

test("a recorded scoped pattern yields a candidate compatible with its original files restriction", () => inRepo(async (root) => {
  const source = readTree(join(import.meta.dir, "../packs/typescript"), true);
  const checkPath = "checks/exports/require-default-export", checkId = "typescript/exports/require-default-export";
  const definition = JSON.parse(source[`${checkPath}/check.json`]!) as Check;
  const fixturePath = Object.keys(source).find((p) => p.startsWith(`${checkPath}/fixtures/fail/`) && p.endsWith("/fixture.json"))!;
  const fixture = JSON.parse(source[fixturePath]!) as Fixture;
  const text = source[fixturePath.replace("fixture.json", `files/${fixture.target}.fixture`)]!;
  const lock = fixtureLock(definition, fixture.params, fixture.context);
  const analyzed = analyze(lock, "pre", fixture.target, text, { read: () => null, now: clock });
  if ("cause" in analyzed) throw new Error(analyzed.cause);
  expect(analyzed.violations.length).toBeGreaterThan(0);
  const sid = key(session), old = history(sid, "-", H(pathKey(join(root, path))))[0]!;
  const event: CallEvent = { ...old, at: old.at + 1, callId: "scoped", path: join(root, fixture.target),
    violations: analyzed.violations, told: lock.rules.map((r) => r.id), beforeSha: null, afterSha: sha256(text),
    dispute: { rules: lock.rules, checks: { [checkId]: definition }, context: fixture.context } };
  record(sid, event, text);
  const result = dispute(["--last"]);
  expect(result.code).toBe(0);
  const dir = result.text.split("\n")[0]!.slice("Fixture candidates: ".length);
  const tree = readTree(dir, true), candidate = Object.fromEntries(Object.entries(tree).map(([p, code]) => [p.slice("typescript/".length), code]));
  const draftFixture = JSON.parse(Object.entries(candidate).find(([p]) => p.endsWith("fixture.json"))![1]);
  expect(draftFixture.params.paths).toBeUndefined();
  const tested = testCheck({ ...source, ...candidate }, checkId, clock);
  expect(tested.ok).toBe(false);
  expect(tested.lines.filter((l) => l.startsWith("FAIL"))).toHaveLength(1);
  expect(tested.lines.find((l) => l.startsWith("FAIL"))).toContain("(expected pass [])");
}));

test("dispute replays an advisor finding, and only the call that told it keeps source", () => inProject({ enforcement: "advisor" }, async (root) => {
  const told = await edit(root, "first", denied);
  expect([told.verdict, told.full.includes("clean-code/CC-FN-002")]).toEqual(["none", true]);
  const first = only(events(root));
  expect(first.told).toEqual(["clean-code/CC-FN-002"]);
  expect(first.afterSha).toBe(sha256(denied));
  expect(first.dispute?.rules.map((r) => r.id)).toEqual(["clean-code/CC-FN-002"]);
  const stored = blobs();
  expect(stored).toEqual([sha256(was), sha256(denied)].sort());
  // The finding is still there, but the agent already knows it: nothing is told and nothing is copied.
  expect((await edit(root, "second", `${denied}export const other = 1;\n`)).full).toBe("");
  const second = events(root).find((e) => e.callId === "second")!;
  expect(second.violations.map((v) => v.rule)).toEqual(["clean-code/CC-FN-002"]);
  expect([second.told, second.afterSha, second.dispute]).toEqual([[], null, undefined]);
  expect(blobs()).toEqual(stored);

  process.chdir(root);
  expect(dispute(["--last", "--rule", "clean-code/CC-FN-001"]).text).toContain("clean-code/CC-FN-001 is not in one");
  expect(disputes(root)).toEqual([]);
  const result = dispute(["--last", "--rule", "CC-FN-002"]);
  expect(result.code).toBe(0);
  const id = sha256(`${readdirSync(join(stateDir(), "sessions"))[0]!}\0${eventName(first)}`).slice(0, 24);
  expect(result.text).toContain(`Event ID: ${id}`);
  const tree = readTree(result.text.split("\n")[0]!.slice("Fixture candidates: ".length), true);
  const fixture = only(Object.keys(tree).filter((f) => f.endsWith("/fixture.json")));
  expect(tree[fixture.replace("fixture.json", `files/${path}.fixture`)]).toBe(denied);
  expect(tree[fixture.replace("fixture.json", `before/${path}.fixture`)]).toBe(was);
  // Disputing the same finding again is still one dispute.
  expect(dispute([id]).code).toBe(0);
  expect(disputes(root).map((mark) => [mark.event, mark.rule, mark.root])).toEqual([[id, "clean-code/CC-FN-002", root]]);
  expect(disputes("/another/repo")).toEqual([]);
  expect(disputes(root, Date.now() + 1000)).toEqual([]);
  // The copy is ordinary historical source: inspection counts it and retention can remove it.
  expect(storageInspection(root).sessions[0]!.blobBytes).toBe(was.length + denied.length);
  const plan = prunePlan(root, Date.now() + 1000);
  expect(only(plan.sessions).files.map((f) => f.path).sort()).toEqual(stored.map((sha) => `blobs/${sha}`));
}));

test("a warning is disputable, and a shadow observation neither tells nor keeps a definition", async () => {
  await inProject({ enforcement: "enforce", overrides: { "clean-code/CC-FN-002": "warn" } }, async (root) => {
    expect((await edit(root, "warned", denied)).full).toContain("PREGATE WARN clean-code/CC-FN-002");
    process.chdir(root);
    expect(dispute(["--last"]).text).toContain("Disputed: clean-code/CC-FN-002");
  });
  await inProject({ enforcement: "shadow" }, async (root) => {
    expect((await edit(root, "muted", denied)).full).toBe("");
    const muted = only(events(root));
    expect([muted.told, muted.dispute]).toEqual([[], undefined]);
    process.chdir(root);
    expect(dispute(["--last"]).text).toContain("No matching finding recorded");
  });
});

test("a call that told several rules asks which one was wrong and records no dispute", () => inProject({ enforcement: "advisor" }, async (root) => {
  const long = denied.replace("{\n", `{\n${"  a += 1;\n".repeat(60)}`);
  await edit(root, "several", long);
  const told = only(events(root)).told!;
  expect(told.length).toBeGreaterThan(1);
  process.chdir(root);
  const asked = dispute(["--last"]);
  expect(asked.code).toBe(1);
  for (const rule of told) expect(asked.text).toContain(`--rule ${rule}`);
  expect([disputes(root), existsSync(join(root, "pregate-drafts"))]).toEqual([[], false]);
  expect(dispute(["--last", "--rule", "clean-code/CC-FN-002"]).code).toBe(0);
  expect(only(disputes(root)).rule).toBe("clean-code/CC-FN-002");
}));

test("a denial recorded before the told list stays disputable, and an old advisory does not", () => inRepo(async (root) => {
  const sid = key(session), current = only(events(root));
  record(sid, { ...current, told: undefined, callId: "old-denial", at: current.at + 1 }, denied, was);
  record(sid, { ...current, told: undefined, dispute: undefined, verdict: "none", afterSha: null, beforeSha: null, callId: "old-advisory", at: current.at + 2 }, null);
  const result = dispute(["--last"]);
  expect(result.code).toBe(0);
  const name = eventName({ ...current, callId: "old-denial" });
  expect(result.text).toContain(`Event ID: ${sha256(`${readdirSync(join(stateDir(), "sessions"))[0]!}\0${name}`).slice(0, 24)}`);
}));

test("a disputed fixture names the language of its file and runs in its pack", () => inRepo(async (root) => {
  const current = only(events(root));
  for (const [pack, language] of [["python", "python"], ["go", "go"], ["rust", "rust"]] as const) {
    const source = readTree(join(import.meta.dir, "../packs", pack), true);
    const { checkId, definition, fixture, text, lock, violations } = Object.keys(source).flatMap((p) => {
      const at = /^(checks\/[^/]+\/[^/]+)\/fixtures\/fail\/[^/]+\/fixture\.json$/.exec(p);
      if (at === null) return [];
      const definition = JSON.parse(source[`${at[1]}/check.json`]!) as Check, fixture = JSON.parse(source[p]!) as Fixture;
      const text = source[p.replace("fixture.json", `files/${fixture.target}.fixture`)];
      if (fixture.before !== null || text === undefined) return [];
      const lock = fixtureLock(definition, fixture.params, fixture.context);
      const analyzed = analyze(lock, "pre", fixture.target, text, { read: () => null, now: clock });
      return "cause" in analyzed || analyzed.violations.length === 0 ? []
        : [{ checkId: at[1]!.replace("checks", pack), definition, fixture, text, lock, violations: analyzed.violations }];
    })[0]!;
    record(key(session), { ...current, at: Date.now() + 1, callId: pack, path: join(root, fixture.target), violations,
      told: [lock.rules[0]!.id], beforeSha: null, afterSha: sha256(text), dispute: { rules: lock.rules, checks: { [checkId]: definition }, context: fixture.context } }, text);
    const result = dispute(["--last", "--rule", lock.rules[0]!.id]);
    expect(result.text).toContain("Fixture candidates:");
    const tree = readTree(result.text.split("\n")[0]!.slice("Fixture candidates: ".length), true);
    expect((JSON.parse(Object.entries(tree).find(([p]) => p.endsWith("/fixture.json"))![1]) as Fixture).language).toBe(language);
    const candidate = Object.fromEntries(Object.entries(tree).map(([p, code]) => [p.slice(pack.length + 1), code]));
    const tested = testCheck({ ...source, ...candidate }, checkId, clock);
    expect(only(tested.lines.filter((l) => l.startsWith("FAIL")))).toContain("(expected pass [])");
  }
}));

test("a legacy denial offers only the rules that blocked it", () => inRepo(async (root) => {
  const current = only(events(root)), blocked = only(current.violations);
  record(key(session), { ...current, told: undefined, callId: "old-mixed", at: current.at + 1,
    violations: [blocked, { ...blocked, rule: "clean-code/CC-FN-001" }], enforcement: { ...current.enforcement, "clean-code/CC-FN-001": "advisor" } }, denied, was);
  const result = dispute(["--last"]);
  expect([result.code, result.text]).toEqual([0, expect.stringContaining("Disputed: clean-code/CC-FN-002")]);
}));

const editAll = (root: string, callId: string, files: Record<string, string>) => onPreEdit(Object.entries(files).map(([target, content]) =>
  ({ session, callId, tool: "apply_patch", path: join(root, target), edit: { form: "full" as const, content }, from: null })));
const outcomes = (root: string) => Object.fromEntries(summarize(records(root), root, 0).outcomes.map((o) => [o.rule, o.told]));
const long = denied.replace("{\n", `{\n${"  a += 1;\n".repeat(60)}`);

test("an advisory on another file of a blocked call was not told", () => inProject({
  enforcement: "advisor", overrides: { "clean-code/CC-FN-001": { severity: "deny", enforcement: "enforce" } },
}, async (root) => {
  // a.ts is blocked by CC-FN-001. The answer does not mention b.ts, whose only finding is an advisory.
  const answer = await editAll(root, "patch", { "src/domain/a.ts": long.replace(", e: number", "").replace(" + e", ""), "src/domain/b.ts": denied });
  expect([answer.verdict, answer.full.includes("clean-code/CC-FN-001"), answer.full.includes("b.ts")]).toEqual(["deny", true, false]);
  expect(outcomes(root)["clean-code/CC-FN-001"]).toBe(1);
  expect(outcomes(root)["clean-code/CC-FN-002"]).toBeUndefined();
  process.chdir(root);
  expect(dispute(["--last", "--rule", "CC-FN-002"]).code).toBe(1);
}));

test("a second advised file of one call was told only the rule its line names", () => inProject({ enforcement: "advisor" }, async (root) => {
  const answer = await editAll(root, "patch", { "src/domain/a.ts": denied, "src/domain/b.ts": long });
  const [a] = events(root, "src/domain/a.ts"), [b] = events(root, "src/domain/b.ts");
  expect(a!.told).toEqual(["clean-code/CC-FN-002"]);
  const line = answer.full.split("Also in this call:")[1]!;
  expect(line).toContain("b.ts");
  expect([line.includes("clean-code/CC-FN-002"), line.includes("clean-code/CC-FN-001")]).toEqual([true, false]);
  expect(b!.warnings!.map((v) => v.rule)).toEqual(["clean-code/CC-FN-001"]);
  expect(b!.told).toEqual(["clean-code/CC-FN-002"]);
}));
