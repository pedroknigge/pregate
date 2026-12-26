import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engineAt } from "./compiled-engine.ts";
import { enable } from "../src/consent.ts";
import { hookJsonObject } from "../src/harness/wire.ts";
import { pathWithoutHarnesses } from "./host-path.ts";
import { policyFixture } from "./policy-fixtures.ts";
import { removeTree } from "./remove-tree.ts";

// Claude Code 2.1.339 payloads through the installed launcher. The fixtures are the captured
// shapes (Write, Edit, Bash, Agent) plus the synthetic REPL object from the Code Mode docs.
// The launcher is the process Claude execs. The hook does not write the file.

setDefaultTimeout(180_000);

const DEMO = join(import.meta.dir, "demo-repo");
const PRESET = join(import.meta.dir, "../catalog/presets/backend-clean-ddd.json");
const PAYLOADS = join(import.meta.dir, "payloads");
const TMP = realpathSync(mkdtempSync(join(tmpdir(), "pregate-claude-21339-")));
const BIN = join(TMP, "bin/pregate");
const HOME = join(TMP, "home");
const DATA = join(TMP, "data");
const WINDOWS = process.platform === "win32";

type Env = Record<string, string>;
interface Out { code: number; stdout: string; stderr: string }

beforeAll(() => {
  mkdirSync(HOME, { recursive: true });
  mkdirSync(join(HOME, ".claude"), { recursive: true });
  mkdirSync(join(TMP, "tmp"), { recursive: true });
  engineAt(BIN, true);
  ok(run([BIN, "setup"], HOME, envOf()), "setup");
  project = buildProject();
});

afterAll(() => removeTree(TMP));

let project = "";

function envOf(): Env {
  return {
    CI: "1", PREGATE_UNATTENDED_APPROVAL: "1",
    PATH: pathWithoutHarnesses([join(HOME, ".local/bin"), join(DATA, "pregate", "bin")]),
    HOME, TMPDIR: join(TMP, "tmp"),
    XDG_DATA_HOME: DATA, XDG_STATE_HOME: join(TMP, "state"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@example.com",
    GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@example.com",
    ...(WINDOWS ? { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" } : {}),
  };
}

function run(cmd: string[], cwd: string, env: Env, stdin = ""): Out {
  const r = Bun.spawnSync(cmd, { cwd, env, stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  return { code: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

function ok(o: Out, what: string): Out {
  if (o.code !== 0) throw new Error(`${what} exited ${o.code}\n${o.stdout}\n${o.stderr}`);
  return o;
}

function buildProject(): string {
  const dir = join(TMP, "repo");
  const env = envOf();
  cpSync(DEMO, dir, { recursive: true });
  const git = (...args: string[]) => ok(run(["git", ...args], dir, env), args.join(" "));
  git("init", "-q");
  git("config", "maintenance.auto", "false");
  git("config", "gc.auto", "0");
  const preset = JSON.parse(policyFixture(readFileSync(PRESET, "utf8"))) as { overrides?: Record<string, unknown> };
  preset.overrides = { ...preset.overrides, "clean-code/CC-ER-002": "deny" };
  mkdirSync(join(dir, ".pregate"), { recursive: true });
  writeFileSync(join(dir, ".pregate/preset.json"), JSON.stringify(preset));
  ok(run([BIN, "preset", "compile", "--yes"], dir, env), "preset compile");
  git("add", "-A");
  git("commit", "-q", "-m", "demo");
  enable(dir, join(DATA, "pregate"));
  return dir;
}

function launcher(): string[] {
  if (!WINDOWS) return [join(DATA, "pregate/bin/pregate")];
  const ps = join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  return [ps, "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(DATA, "pregate/bin/launcher.ps1")];
}

function captured(name: string, file?: string, content?: string): string {
  const body = JSON.parse(readFileSync(join(PAYLOADS, name), "utf8")) as {
    cwd?: string; transcript_path?: string; tool_input?: { file_path?: string; content?: string };
  };
  body.cwd = project;
  body.transcript_path = join(HOME, "transcript.jsonl");
  if (body.tool_input?.file_path !== undefined) {
    body.tool_input.file_path = file === undefined ? join(project, "a.ts") : join(project, file);
  }
  if (content !== undefined && body.tool_input) body.tool_input.content = content;
  return JSON.stringify(body);
}

function hook(stdin: string): Out {
  const env = { ...envOf(), CLAUDE_PROJECT_DIR: project };
  return run([...launcher(), "hook", "pre", "--harness", "claude-code"], project, env, stdin);
}

function said(o: Out): string {
  return o.stdout + o.stderr;
}

function quiet(o: Out): void {
  expect({ code: o.code, stdout: o.stdout, stderr: o.stderr }, said(o)).toEqual({ code: 0, stdout: "", stderr: "" });
  expect(hookJsonObject(o.stdout)).toBe(true);
}

test("2.1.339 Write, Edit, and Bash fixtures keep their decisions, and exit 0 stdout stays valid JSON", () => {
  const note = "Passing.\n";
  const allowed = hook(captured("pre-write.json", "notes/pass.txt", note));
  expect(allowed.code, said(allowed)).toBe(0);
  expect(hookJsonObject(allowed.stdout)).toBe(true);
  expect(said(allowed)).not.toContain("PREGATE DENY");

  const edited = hook(captured("pre-edit.json", "src/domain/invoice.ts"));
  expect([0, 2], said(edited)).toContain(edited.code);
  expect(hookJsonObject(edited.stdout)).toBe(true);
  expect(said(edited)).not.toContain("payload-unrecognized");

  const bash = hook(captured("pre-bash-description.json"));
  expect(bash.code, said(bash)).toBe(0);
  expect(hookJsonObject(bash.stdout)).toBe(true);
  expect(said(bash)).not.toContain("payload-unrecognized");
});

test("a protected-path write and an empty catch are denied through the launcher", () => {
  const probe = hook(captured("pre-write.json", ".pregate/probe.txt", "probe\n"));
  expect(probe.code, said(probe)).toBe(2);
  expect(said(probe)).toContain("protected-path");
  expect(hookJsonObject(probe.stdout)).toBe(true);

  const swallowed = "export function pay(): string {\n  try {\n    return \"a\";\n  } catch {}\n  return \"b\";\n}\n";
  const empty = hook(captured("pre-write.json", "src/domain/swallowed.ts", swallowed));
  expect(empty.code, said(empty)).toBe(2);
  expect(said(empty)).toContain("clean-code/CC-ER-002");
  expect(hookJsonObject(empty.stdout)).toBe(true);
});

test("a write into an enabled project is judged when the session runs in a folder with no consent", () => {
  const outside = join(TMP, "outside");
  mkdirSync(outside, { recursive: true });
  const body = JSON.parse(captured("pre-write.json", ".pregate/new/probe.txt", "probe\n")) as { cwd: string };
  body.cwd = outside;
  const probe = run([...launcher(), "hook", "pre", "--harness", "claude-code"], outside, envOf(), JSON.stringify(body));
  expect(probe.code, said(probe)).toBe(2);
  expect(said(probe)).toContain("protected-path");
});

test("Agent and REPL fixtures are silent: the child write is a separate PreToolUse", () => {
  quiet(hook(captured("pre-agent.json")));
  quiet(hook(captured("pre-repl.json")));
});
