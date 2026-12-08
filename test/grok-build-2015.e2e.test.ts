import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical } from "../src/disk.ts";
import { ENGINE_FILE, WINDOWS } from "../src/platform.ts";
import { engineAt } from "./compiled-engine.ts";
import { removeTree } from "./remove-tree.ts";

// Grok Build 2.0.15 shapes, through the compiled hook. The registration flag is claude-code,
// which is how live pregate 0.0.23 was installed. GROK_HOOK_EVENT selects the Grok adapter.
// A camelCase envelope selects it even when that variable is unset.

setDefaultTimeout(300_000);

const area = canonical(realpathSync(mkdtempSync(join(tmpdir(), "pregate-grok-2015-"))));
const home = join(area, "home");
const repo = join(area, "repo");
const binary = join(area, "opt/engine", ENGINE_FILE);
const spell = (p: string): string => p.replaceAll("\\", "/");
const session = "01a00000-0000-7000-8000-000000000215";
const shapes = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/grok-2.0.15-shapes.json"), "utf8")) as Record<string, unknown>;
const FIND = shapes.find as string;

const env: Record<string, string> = {
  CI: "1", PREGATE_UNATTENDED_APPROVAL: "1", PATH: process.env.PATH ?? "",
  HOME: home, USERPROFILE: home,
  TMPDIR: join(area, "tmp"), TMP: join(area, "tmp"), TEMP: join(area, "tmp"),
  XDG_DATA_HOME: join(area, "data"), XDG_STATE_HOME: join(area, "state"), XDG_CONFIG_HOME: join(area, "config"),
  LOCALAPPDATA: join(area, "data"), APPDATA: join(area, "config"),
  CODEX_HOME: join(home, ".codex"), GROK_HOME: join(home, ".grok"),
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(area, "gitconfig"),
  ...(WINDOWS && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
};

interface Out { code: number; stdout: string; stderr: string; text: string }

function run(args: string[], raw = "", extra: Record<string, string> = {}): Out {
  const r = Bun.spawnSync([binary, ...args], {
    cwd: repo, env: { ...env, ...extra }, stdin: Buffer.from(raw), stdout: "pipe", stderr: "pipe", timeout: 120_000,
  });
  const stdout = r.stdout.toString(), stderr = r.stderr.toString();
  return { code: r.exitCode ?? -1, stdout, stderr, text: stdout + stderr };
}

function git(...args: string[]): void {
  const r = Bun.spawnSync(["git", ...args], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}\n${r.stderr.toString()}`);
}

function placed(body: unknown): string {
  return JSON.stringify(body).replaceAll("/home/user/project", spell(repo));
}

function grok(body: unknown, event = "pre_tool_use"): Out {
  return run(["hook", "pre", "--harness", "claude-code"], placed(body), { GROK_HOOK_EVENT: event, GROK_WORKSPACE_ROOT: spell(repo) });
}

function camelOnly(body: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...body };
  for (const key of Object.keys(copy)) if (key.includes("_")) delete copy[key];
  return copy;
}

function snakeOnly(body: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...body };
  for (const key of ["hookEventName", "toolName", "toolInput", "toolUseId", "sessionId", "toolInputTruncated", "workspaceRoot", "subagentType"]) delete copy[key];
  return copy;
}

beforeAll(() => {
  mkdirSync(join(area, "opt/engine"), { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(join(area, "tmp"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(area, "gitconfig"), "[user]\n\temail = e2e@example.com\n\tname = e2e\n[commit]\n\tgpgsign = false\n");
  engineAt(binary, true);
  git("init", "-q");
  git("config", "maintenance.auto", "false");
  git("config", "gc.auto", "0");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "src/e1.ts"), "export const e = 1;\n");
  git("add", "src/e1.ts");
  git("commit", "-qm", "init");
  const ready = run(["init", "--yes", "--preset", "integrity-only"]);
  if (ready.code !== 0) throw new Error(ready.text);
});

afterAll(() => removeTree(area));

function denied(out: Out): void {
  expect(out.code, out.text).toBe(2);
  expect(out.text).toContain("protected-path");
  expect(out.text).toContain(".pregate");
}

function passed(out: Out): void {
  expect(out.code, out.text).toBe(0);
  expect(out.stdout).toBe("");
  expect(out.text).not.toContain("payload-unrecognized");
  expect(out.text).not.toContain("PREGATE NOTE");
}

test("a captured Grok write under --harness claude-code denies, including camelCase-only and snake_case-only", () => {
  const write = shapes.write as Record<string, unknown>;
  denied(grok(write));
  denied(grok(camelOnly(write), ""));
  const snake = run(["hook", "pre", "--harness", "claude-code"], placed(snakeOnly(write)));
  denied(snake);
});

test("the child write is judged on its own session, and Execute and spawn_subagent pass", () => {
  denied(grok(shapes.childWrite));
  passed(grok(shapes.execute));
  passed(grok(shapes.workflow));
  passed(grok(shapes.spawn));
});

test("shell cwd is the envelope directory, a nested timeout is a command, and a protected write still denies", () => {
  const shell = shapes.shell as { toolInput: { command: string } };
  expect(shell.toolInput.command).toBe("echo hi");
  passed(grok(shapes.shell));
  passed(grok(shapes.shellNested));
  const writing = structuredClone(shapes.shellNested) as { toolInput: { command: string }; tool_input: { command: string } };
  writing.toolInput.command = "printf x > .pregate/probe.txt";
  writing.tool_input.command = writing.toolInput.command;
  denied(grok(writing));
});

test("the read-only find listing is allowed on the grok, claude-code and cursor routes, and .pregate is not", () => {
  const shell = structuredClone(shapes.shell) as { cwd: string; toolInput: { command: string }; tool_input: { command: string } };
  shell.cwd = "/home/user/project";
  shell.toolInput.command = FIND;
  shell.tool_input.command = FIND;
  passed(grok(shell));
  const claude = run(["hook", "pre", "--harness", "claude-code"], JSON.stringify({
    session_id: session, cwd: spell(repo), hook_event_name: "PreToolUse", tool_name: "Bash",
    tool_use_id: "find-claude", tool_input: { command: FIND },
  }));
  passed(claude);
  const cursorBody = (command: string) => JSON.stringify({
    ...shapes.cursorShell as object, cwd: spell(repo), workspace_roots: [spell(repo)],
    tool_input: { command, cwd: "", timeout: 30000 },
  });
  // The shared registration's flag is claude-code. cursor_version selects the Cursor adapter,
  // whose imported allow is empty stdout. A native --harness cursor allow prints permission allow.
  passed(run(["hook", "pre", "--harness", "claude-code"], cursorBody(FIND)));
  const cursorWrite = run(["hook", "pre", "--harness", "claude-code"], cursorBody("printf x > .pregate/probe.txt"));
  expect(cursorWrite.code, cursorWrite.text).toBe(0);
  expect(cursorWrite.stdout).toContain("\"permissionDecision\":\"deny\"");
  expect(cursorWrite.stdout).toContain("protected-path");
});
