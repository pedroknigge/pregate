// Blind comparison of two engine builds over the same hook payloads in a registered, gated repo.
// Usage: bun bench/blind-compare.ts <baseline-binary> <candidate-binary>
// Each build gets its own isolated home, data, state and repo copy (the e2e fixture recipe):
// the same preset (backend-clean-ddd), compiled and enabled by that build, then the same
// payload set. Verdict, exit code and the first compact line must match; the deny and briefing
// tails differ where the reduction moved the report and Codex procedure out of repeated text.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { policyFixture } from "../test/policy-fixtures.ts";
import { enable } from "../src/consent.ts";

const baseline = process.argv[2]!;
const candidate = process.argv[3]!;
if (!baseline || !candidate) throw new Error("usage: bun bench/blind-compare.ts <baseline> <candidate>");

const REPO = join(import.meta.dir, "..");
const DEMO = join(REPO, "test/demo-repo");
const INVOICE = readFileSync(join(DEMO, "src/domain/invoice.ts"), "utf8");
const PRESET = readFileSync(join(REPO, "catalog/presets/backend-clean-ddd.json"), "utf8");

const before = (needle: string, insert: string): string => {
  const at = INVOICE.indexOf(needle);
  if (at < 0) throw new Error(`fixture anchor not found: ${needle}`);
  return INVOICE.slice(0, at) + insert + INVOICE.slice(at);
};
// A public mutator on an entity: the denial the ddd/DDD-ENT-001 rule exists for.
const SETTER = before("  billedTo(): string {", "  rename(customer: string): void {\n    this.customer = customer;\n  }\n\n");

let states = 0;
function prepare(bin: string): { repo: string; launcher: string; env: Record<string, string> } {
  const area = realpathSync(mkdtempSync(join(tmpdir(), "pregate-blind-")));
  const home = join(area, "home"), data = join(area, "data"), tmp = join(area, "tmp"), binDir = join(area, "bin");
  for (const d of [home, data, tmp, binDir]) mkdirSync(d);
  // The installed layout: the binary copies itself into <data>/pregate/<version>/pregate and the
  // launcher at <data>/pregate/bin/pregate, which is the path every hook and text cites.
  const copy = join(binDir, "pregate");
  cpSync(bin, copy);
  const repo = join(area, "repo");
  cpSync(DEMO, repo, { recursive: true });
  const env = (): Record<string, string> => ({
    CI: "1", PREGATE_UNATTENDED_APPROVAL: "1", PATH: `${home}/.local/bin:/usr/bin:/bin`, HOME: home, TMPDIR: tmp,
    CODEX_HOME: join(home, ".codex"), GROK_HOME: join(home, ".grok"),
    XDG_DATA_HOME: data, XDG_STATE_HOME: join(tmp, `state-${++states}`),
    GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "blind", GIT_AUTHOR_EMAIL: "blind@example.com",
    GIT_COMMITTER_NAME: "blind", GIT_COMMITTER_EMAIL: "blind@example.com",
  });
  const e = env();
  const run = (args: string[]): void => {
    const p = Bun.spawnSync([copy, ...args], { cwd: repo, env: e, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    if (p.exitCode !== 0) throw new Error(`${args.join(" ")} exited ${p.exitCode}: ${p.stderr.toString()}`);
  };
  const git = (...args: string[]): void => {
    const p = Bun.spawnSync(["git", ...args], { cwd: repo, env: e, stdout: "pipe", stderr: "pipe" });
    if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")} exited ${p.exitCode}: ${p.stderr.toString()}`);
  };
  git("init", "-q");
  git("config", "commit.gpgsign", "false");
  git("add", "-A");
  git("commit", "-qm", "demo");
  mkdirSync(join(repo, ".pregate"), { recursive: true });
  writeFileSync(join(repo, ".pregate/preset.json"), policyFixture(PRESET));
  run(["preset", "compile"]);
  // setup wires the isolated home and installs the engine + launcher under <data>/pregate. An
  // isolated PATH finds no harness binary, so setup exits 1 with its nothing-wired warning after
  // installing the engine and launcher; both exits are fine when the launcher landed.
  Bun.spawnSync([copy, "setup"], { cwd: home, env: e, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  enable(repo, join(data, "pregate"));
  run(["install"]);
  const launcher = join(data, "pregate", "bin", "pregate");
  if (!existsSync(launcher)) throw new Error(`setup did not produce the launcher at ${launcher}`);
  return { repo, launcher, env: e };
}

const payload = (file: string, dir: string, patch: (p: Record<string, unknown>) => void): string => {
  const p = JSON.parse(readFileSync(join(REPO, "test/payloads", file), "utf8")
    .replaceAll("/home/user/project", dir)) as Record<string, unknown>;
  patch(p);
  return JSON.stringify(p);
};

type Case = { name: string; argv: string[]; stdin?: string };
const casesFor = (repo: string): Case[] => {
  const hook = (name: string, file: string, patch: (p: Record<string, unknown>) => void): Case =>
    ({ name, argv: ["hook", file === "session-start.json" ? "session-start" : file === "stop.json" ? "stop" : "pre", "--harness", "claude-code"], stdin: payload(file, repo, patch) });
  return [
    // A public mutator on an entity: the denial the ddd/DDD-ENT-001 rule exists for.
    hook("write deny (ddd)", "pre-write.json", (p) => { p.tool_input = { file_path: join(repo, "src/domain/canary.ts"), content: SETTER }; }),
    hook("write allow (clean)", "pre-write.json", (p) => { p.tool_input = { file_path: join(repo, "src/domain/clean.ts"), content: "export const fresh = 1;\n" }; }),
    hook("write deny (protected path)", "pre-write.json", (p) => { p.tool_input = { file_path: join(repo, ".pregate/preset.json"), content: "{}\n" }; }),
    hook("bash allow", "pre-bash.json", (p) => { p.tool_input = { command: "echo hello" }; }),
    hook("bash deny (hook switch)", "pre-bash.json", (p) => { p.tool_input = { command: "pregate disable" }; }),
    hook("SessionStart (briefing)", "session-start.json", () => {}),
    hook("Stop", "stop.json", () => {}),
    { name: "check (CLI)", argv: ["check"] },
    { name: "explain ddd/DDD-ENT-001 (CLI)", argv: ["explain", "ddd/DDD-ENT-001"] },
  ];
};

type Out = { ms: number; code: number; out: string };
const run = (bin: string, c: Case, repo: string, env: Record<string, string>): Out => {
  const t0 = performance.now();
  const p = Bun.spawnSync([bin, ...c.argv], {
    // The registered hook names the project directory, and the payload crosses as bytes.
    cwd: repo, env: { ...env, CLAUDE_PROJECT_DIR: repo },
    stdin: c.stdin === undefined ? "ignore" : new TextEncoder().encode(c.stdin), stdout: "pipe", stderr: "pipe",
  });
  return { ms: performance.now() - t0, code: p.exitCode ?? -1, out: p.stdout.toString() };
};

const verdict = (r: Out): string => {
  if (r.out.trim() === "") return r.code === 0 ? "allow" : `exit ${r.code}`;
  try {
    const j = JSON.parse(r.out) as { permission?: string; hookSpecificOutput?: { permissionDecision?: string; additionalContext?: string } };
    return j.permission ?? j.hookSpecificOutput?.permissionDecision ?? (j.hookSpecificOutput?.additionalContext !== undefined ? "context" : `exit ${r.code}`);
  } catch { return `exit ${r.code}`; }
};

const reason = (r: Out): string => {
  try {
    const j = JSON.parse(r.out) as { hookSpecificOutput?: { permissionDecisionReason?: string; additionalContext?: string } };
    return j.hookSpecificOutput?.permissionDecisionReason ?? j.hookSpecificOutput?.additionalContext ?? "";
  } catch { return r.out; }
};

const a = prepare(baseline), b = prepare(candidate);
const rows: string[] = [];
let verdicts = 0, verdictsMatch = 0, firsts = 0, firstsMatch = 0;
const casesA = casesFor(a.repo), casesB = casesFor(b.repo);
for (let k = 0; k < casesA.length; k++) {
  const c = casesA[k]!;
  const ra = run(a.launcher, c, a.repo, a.env), rb = run(b.launcher, casesB[k]!, b.repo, b.env);
  const va = verdict(ra), vb = verdict(rb);
  verdicts++; if (va === vb) verdictsMatch++;
  const fa = reason(ra).split("\n")[0] ?? "", fb = reason(rb).split("\n")[0] ?? "";
  if (fa !== "" && fb !== "") { firsts++; if (fa === fb) firstsMatch++; }
  rows.push([
    c.name.padEnd(34), va.padEnd(10), vb === va ? "SAME" : `DIFF(${vb})`,
    `${ra.code}/${rb.code}`.padEnd(8),
    `${ra.ms.toFixed(0).padStart(5)}ms`, `${rb.ms.toFixed(0).padStart(5)}ms`,
    `text ${reason(ra).length}b -> ${reason(rb).length}b`,
    fa === fb ? "same first line" : "first line differs",
  ].join("  "));
}
console.log([
  "case".padEnd(34), "verdict", "match", "exits", "base", "cand", "text size", "first line",
].join("  ") + "\n" + rows.join("\n"));
console.log(`\nverdicts: ${verdictsMatch}/${verdicts} identical; first lines: ${firstsMatch}/${firsts} identical`);
