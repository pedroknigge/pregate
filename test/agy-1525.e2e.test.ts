import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enable } from "../src/consent.ts";
import { hookCommand } from "../src/register.ts";
import { ENGINE_FILE, WINDOWS } from "../src/platform.ts";
import { engineAt } from "./compiled-engine.ts";
import { pathWithoutHarnesses } from "./host-path.ts";
import { policyFixture } from "./policy-fixtures.ts";
import { removeTree } from "./remove-tree.ts";

// Real launcher, real engine, agy 1.5.25 payload shapes. The hook command is the one
// pregate setup registers, run from a directory that is not the repository, the way the
// global plugin runs from its own folder.

setDefaultTimeout(180_000);

const area = realpathSync(mkdtempSync(join(tmpdir(), "pregate-agy-1525-")));
const home = join(area, "home");
const data = join(area, "data");
const engineData = join(data, "pregate");
const binary = join(engineData, "0.0.25", ENGINE_FILE);
const repo = join(area, "repo");
const pluginDir = join(area, "plugin");
const PRESET = join(import.meta.dir, "../catalog/presets/legacy-safe.json");

const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  XDG_DATA_HOME: data,
  XDG_STATE_HOME: join(area, "state"),
  XDG_CONFIG_HOME: join(area, "config"),
  TMPDIR: join(area, "tmp"),
  CI: "1",
  PREGATE_UNATTENDED_APPROVAL: "1",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "e2e",
  GIT_AUTHOR_EMAIL: "e2e@example.com",
  GIT_COMMITTER_NAME: "e2e",
  GIT_COMMITTER_EMAIL: "e2e@example.com",
  PATH: pathWithoutHarnesses(),
};

function run(cmd: string[], cwd: string, stdin = ""): { code: number; stdout: string; stderr: string } {
  const r = Bun.spawnSync(cmd, { cwd, env, stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  return { code: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

const clean = "export const ready = 1;\n";
const swallowed = "export function read(): string {\n  try {\n    return \"a\";\n  } catch {\n  }\n  return \"b\";\n}\n";

function payload(body: Record<string, unknown>): string {
  return JSON.stringify({
    artifactDirectoryPath: "/tmp/brain",
    conversationId: "00000000-0000-4000-8000-000000000009",
    cwd: repo,
    hookEventName: "PreToolUse",
    lastUserInput: "edit",
    modelName: "gemini-4-argon-medium",
    rootConversationId: "00000000-0000-4000-8000-000000000009",
    stepIdx: 2,
    transcriptPath: "/tmp/brain/transcript.jsonl",
    workspacePaths: [repo],
    ...body,
  });
}

function writeCall(path: string, content: string): string {
  return payload({ toolCall: { id: "call_w", name: "write_file", args: { Path: path, Content: content, Overwrite: true } } });
}

function editsCall(path: string, edits: { Target: string; Replacement: string }[]): string {
  return payload({ toolCall: { id: "call_e", name: "edit_file", args: { Path: path, Edits: edits } } });
}

beforeAll(() => {
  mkdirSync(home, { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(area, "tmp"), { recursive: true });
  mkdirSync(pluginDir, { recursive: true });
  engineAt(binary);
  const setup = run([binary, "setup"], home);
  expect(setup.code, setup.stdout + setup.stderr).toBe(0);
  mkdirSync(join(repo, "src"), { recursive: true });
  expect(run(["git", "init", "-q", repo], area).code).toBe(0);
  const preset = JSON.parse(policyFixture(readFileSync(PRESET, "utf8"))) as { overrides?: Record<string, unknown>; enforcement?: string };
  preset.enforcement = "enforce";
  preset.overrides = { ...preset.overrides, "clean-code/CC-ER-002": "deny" };
  mkdirSync(join(repo, ".pregate"), { recursive: true });
  writeFileSync(join(repo, ".pregate/preset.json"), JSON.stringify(preset));
  writeFileSync(join(repo, "src/read.ts"), "export function read(): string {\n  try {\n    return \"a\";\n  } catch (error) {\n    return String(error);\n  }\n}\n");
  const compiled = run([binary, "preset", "compile"], repo);
  expect(compiled.code, compiled.stdout + compiled.stderr).toBe(0);
  expect(run(["git", "-C", repo, "add", "-A"], area).code).toBe(0);
  expect(run(["git", "-C", repo, "commit", "-q", "-m", "base"], area).code).toBe(0);
  enable(repo, engineData);
});

afterAll(() => removeTree(area));

function hook(stdin: string, cwd = pluginDir) {
  const command = hookCommand(engineData, "pre", "agy");
  const shell = WINDOWS ? ["cmd.exe", "/d", "/s", "/c", command] : ["sh", "-c", command];
  return run(shell, cwd, stdin);
}

function denied(out: { code: number; stdout: string; stderr: string }, needle: string) {
  expect(out.code, out.stdout + out.stderr).toBe(0);
  const body = JSON.parse(out.stdout) as { decision: string; reason: string };
  expect(body.decision).toBe("deny");
  expect(typeof body.reason).toBe("string");
  expect(body.reason).toContain(needle);
  expect(out.stdout).not.toContain('"allow"');
}

test("the registered launcher denies an empty-catch write_file from the plugin directory", () => {
  const out = hook(writeCall(join(repo, "src/read.ts"), swallowed));
  denied(out, "CC-ER-002");
});

test("the same launcher allows a write that does not introduce a violation", () => {
  const out = hook(writeCall(join(repo, "src/note.ts"), clean));
  expect(out.code, out.stdout + out.stderr).toBe(0);
  expect(out.stdout).toBe("");
  expect(out.stderr).toBe("");
});

test("edit_file Edits[] that introduces an empty catch is denied, including a pretty-printed payload", () => {
  const current = readFileSync(join(repo, "src/read.ts"), "utf8");
  const target = "    return String(error);";
  expect(current).toContain(target);
  const raw = editsCall(join(repo, "src/read.ts"), [
    { Target: target, Replacement: "" },
    { Target: "catch (error)", Replacement: "catch" },
  ]);
  denied(hook(raw), "CC-ER-002");
  denied(hook(JSON.stringify(JSON.parse(raw), null, 2)), "CC-ER-002");
});

test("edit_file Edits[] of .pregate/preset.json is protected-path even when a target does not match", () => {
  const preset = readFileSync(join(repo, ".pregate/preset.json"), "utf8");
  const out = hook(editsCall(join(repo, ".pregate/preset.json"), [{ Target: "this string is not in the preset", Replacement: "{}" }]));
  denied(out, "protected-path");
  expect(readFileSync(join(repo, ".pregate/preset.json"), "utf8")).toBe(preset);
});

test("an Edits[] target that is not in the file is a note, and an unknown write_file key is the same note", () => {
  const missed = hook(editsCall(join(repo, "src/read.ts"), [{ Target: "this string is not in the file", Replacement: "x" }]));
  expect(missed.code, missed.stdout + missed.stderr).toBe(0);
  expect(missed.stdout).toBe("");
  expect(missed.stderr).toContain("PREGATE NOTE cannot-reconstruct");
  expect(missed.stderr).toContain("Not blocked.");
  const unknown = hook(payload({
    toolCall: { id: "call_u", name: "write_file", args: { Path: join(repo, "src/note.ts"), Content: clean, Overwrite: true, Encoding: "utf16" } },
  }));
  expect(unknown.code).toBe(0);
  expect(unknown.stdout).toBe("");
  expect(unknown.stderr).toContain("PREGATE NOTE cannot-reconstruct");
});

test("run_workflow and invoke_subagent are allowed; the recorded 1.5.25 fixtures decode through the launcher", () => {
  const flow = hook(payload({ toolCall: { id: "call_f", name: "run_workflow", args: { Description: "fan out", Script: "return 1", WaitMsBeforeAsync: 1000 } } }));
  expect(flow).toMatchObject({ code: 0, stdout: "", stderr: "" });
  const sub = hook(payload({ toolCall: { id: "call_s", name: "invoke_subagent", args: { Prompt: "write a file", Role: "writer", TypeName: "self" } } }));
  expect(sub).toMatchObject({ code: 0, stdout: "", stderr: "" });
  const fixture = readFileSync(join(import.meta.dir, "payloads/agy/pre-run_workflow.json"), "utf8");
  const seen = hook(fixture);
  expect(seen.code, seen.stdout + seen.stderr).toBe(0);
  expect(seen.stdout).not.toContain('"deny"');
});
