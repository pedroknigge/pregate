import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { canonical } from "../src/disk.ts";
import { packTemplate } from "../src/pack-template.ts";
import { removeReleased } from "./remove-tree.ts";

// A project wrote its own rules for an old engine. The new engine asks more of a rule than the old
// one did: more fixtures, and a regex without lookaround. `enable` asked for the update, and the
// update refused the rules, so the project had no way out. Real case: engine 0.0.17 to 0.0.33.
setDefaultTimeout(120_000);

const area = canonical(mkdtempSync(join(tmpdir(), "pregate-legacy-rules-")));
afterAll(() => removeReleased(area), 40_000);
const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const PRESET = ".pregate/preset.json", CHECKS = "rules/team/checks";
const TOO_MANY = "export function add(a: number, b: number, c: number) { return a + b + c; }\n";

function legacyProject(name: string) {
  const root = join(area, name, "repo"), machine = join(area, name, "machine");
  const env = { ...process.env, HOME: join(machine, "home"), USERPROFILE: join(machine, "home"), CLAUDE_CONFIG_DIR: join(machine, "claude"), CODEX_HOME: join(machine, "codex"),
    GROK_HOME: join(machine, "grok"), XDG_DATA_HOME: join(machine, "data"), XDG_STATE_HOME: join(machine, "state"), CI: "1", PREGATE_UNATTENDED_APPROVAL: "1" };
  const run = (command: string[], input?: string) => {
    const r = Bun.spawnSync(command, { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 60_000, ...(input === undefined ? {} : { stdin: Buffer.from(input) }) });
    return { code: r.exitCode, text: r.stdout.toString() + r.stderr.toString() };
  };
  const cli = (...args: string[]) => run([process.execPath, MAIN, ...args]);
  const put = (rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
  const preset = () => JSON.parse(readFileSync(join(root, PRESET), "utf8"));
  put("package.json", '{"name":"shop"}\n');
  put("src/a.ts", "export const a = 1;\n");
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"]]) run(["git", ...args]);
  expect(cli("init", "--yes").code).toBe(0);
  for (const [rel, text] of Object.entries(packTemplate("team"))) if (!rel.includes("fixtures/pass/none/")) put(`rules/team/${rel}`, text);
  const manifest = JSON.parse(readFileSync(join(root, "rules/team/methodologies/team.json"), "utf8"));
  manifest.invariants.push({ ...manifest.invariants[0], id: "TEAM-LOOK-001", check: "team/imports/no-features", defaults: {}, examples: { pass: "pass/one", fail: "fail/one" } });
  put("rules/team/methodologies/team.json", JSON.stringify(manifest, null, 2));
  put(`${CHECKS}/imports/no-features/check.json`, JSON.stringify({ id: "team/imports/no-features", version: "1.0.0", area: "imports", cardinality: "multi", dimension: "imports.no-features", minSeverity: null, params: {},
    impl: { kind: "pattern", patterns: { typescript: [{ id: "feature", rule: { kind: "string_fragment", regex: "^@/features/(?!_shared/)" } }] } },
    phase: ["pre", "stop", "commit", "ci"], feedback: { message: "Import of a feature." } }, null, 2));
  for (const [kind, from] of [["pass", "@/shared/x"], ["fail", "@/features/projects/x"]] as const) {
    put(`${CHECKS}/imports/no-features/fixtures/${kind}/one/files/src/a.ts`, `import { x } from "${from}";\nexport const y = x;\n`);
    put(`${CHECKS}/imports/no-features/fixtures/${kind}/one/fixture.json`, JSON.stringify({ language: "typescript", params: {}, target: "src/a.ts", before: null, expect: { verdict: kind, ...(kind === "fail" ? { violations: [{ line: 1 }] } : {}) } }));
  }
  const old = preset();
  old.engine = "0.0.17";
  old.enforcement = "enforce";
  old.sources.push({ ns: "team", kind: "path", path: "rules/team" });
  old.methodologies.push("team/team");
  old.resolve["fn.params"] = { use: "TEAM-PARAMS-001", note: "The team limit." };
  put(PRESET, JSON.stringify(old, null, 2) + "\n");
  run(["git", "add", "-A"]); run(["git", "commit", "-qm", "old contract"]);
  let calls = 0;
  const edit = (content: string) => run([process.execPath, MAIN, "hook", "pre"], JSON.stringify({ session_id: "s", transcript_path: "/t", cwd: root, hook_event_name: "PreToolUse", permission_mode: "acceptEdits",
    tool_name: "Write", tool_use_id: `u${++calls}`, tool_input: { file_path: join(root, "src/b.ts"), content } }));
  return { root, cli, put, run, preset, edit };
}

const LOOK = "team/TEAM-LOOK-001";
const digest = (text: string) => /Digest: ([0-9a-f]{64})/.exec(text)![1]!;

test("the way out: enable, keep the readable rules, review the update, approve it", () => {
  const p = legacyProject("way-out");
  p.put("gen/a.ts", "// @generated\nexport const g = 1;\n");
  const before = JSON.stringify(p.preset());

  // enable starts protection with the contract as it is, and names what it did not write.
  const enabled = p.cli("enable", "--yes");
  expect(enabled.code, enabled.text).toBe(0);
  expect(enabled.text).toContain("pregate update --project");
  expect(JSON.stringify(p.preset())).toBe(before);

  // One unreadable rule is a note; the readable rule of the same pack still blocks.
  const clean = p.edit("export const b = 1;\n");
  expect(clean.code, clean.text).toBe(0);
  expect(clean.text).toContain("PREGATE NOTE rule-unreadable");
  expect(clean.text).toContain(LOOK);
  expect(clean.text).not.toContain('"deny"');
  const bad = p.edit(TOO_MANY);
  expect(bad.text).toContain('"deny"');
  expect(bad.text).toContain("team/TEAM-");

  // check still fails, says so once, and also lists the findings of the other rules.
  p.put("src/bad.ts", TOO_MANY);
  const check = p.cli("check", "--all");
  expect(check.code).toBe(1);
  expect(check.text.split("PREGATE rule-unreadable").length).toBe(2);
  expect(check.text).toContain("src/bad.ts");

  const preview = p.cli("update", "--project", "--preview");
  expect(preview.code, preview.text).toBe(0);
  expect(preview.text).toContain("Engine: 0.0.17 -> ");
  expect(preview.text).toContain(`${LOOK}: turned off, because this engine cannot read its pattern`);
  expect(preview.text).toContain("WARNING: this may weaken protection.");
  expect(preview.text).toMatch(/fixture problems in this project's own rules do not block this review/);
  expect(JSON.stringify(p.preset())).toBe(before);

  const approved = p.cli("approve", "--yes", "--digest", digest(preview.text));
  expect(approved.code, approved.text).toBe(0);
  expect(p.preset().overrides[LOOK]).toBe("off");
  const after = p.edit(TOO_MANY.replace("add", "sum"));
  expect(after.text).toContain('"deny"');
  expect(after.text).not.toContain("rule-unreadable");
  expect(p.cli("update", "--project", "--preview").text).toContain("Project already current");

  // The accepted problems do not refuse the next change of the same project.
  const enabledAgain = p.cli("enable", "--yes");
  expect(enabledAgain.code, enabledAgain.text).toBe(0);
  const added = p.cli("pack", "add", "--library", "cyber-hardening", "--preview");
  expect(added.code, added.text).toBe(0);
});

test("the review accepts only the problems it names, and strict commands stay strict", () => {
  const p = legacyProject("strict");
  expect(p.cli("rules", "test", "rules/team").code).toBe(1);
  expect(p.cli("preset", "compile").code).toBe(1);
  const preview = p.cli("update", "--project", "--preview");
  expect(preview.code, preview.text).toBe(0);
  const before = JSON.stringify(p.preset());
  p.put(`${CHECKS}/imports/no-features/fixtures/pass/two/fixture.json`, "{");
  const approved = p.cli("approve", "--yes", "--digest", digest(preview.text));
  expect(approved.code).toBe(1);
  expect(approved.text).toContain("differ from the reviewed ones");
  expect(JSON.stringify(p.preset())).toBe(before);

  // A pack that is new to the project must pass its own fixtures.
  const fresh = p.preset();
  fresh.sources = fresh.sources.filter((s: { ns: string }) => s.ns !== "team");
  fresh.methodologies = fresh.methodologies.filter((m: string) => m !== "team/team");
  fresh.resolve["fn.params"] = { use: "CC-FN-002", note: "The catalog limit." };
  p.put(PRESET, JSON.stringify(fresh, null, 2) + "\n");
  expect(p.cli("update", "--project", "--yes").code).toBe(0);
  const add = p.cli("pack", "add", "--path", "rules/team", "--preview");
  expect(add.code).toBe(1);
  expect(add.text).toContain("needs at least");
});
