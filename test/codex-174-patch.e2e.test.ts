import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engineAt } from "./compiled-engine.ts";
import { canonical } from "../src/disk.ts";
import { ENGINE_FILE, WINDOWS } from "../src/platform.ts";

// Codex CLI 0.174.0 PreToolUse, reconstructed from captures on macOS on 2026-12-08.
// Relative apply_patch paths are resolved against the payload cwd. The compiled hook is the
// same process Cursor and Codex start: stdin is the payload, stdout and stderr are the decision.

setDefaultTimeout(180_000);

const area = canonical(mkdtempSync(join(tmpdir(), "pregate-codex-174-")));
const home = join(area, "home");
const data = join(area, "data");
const binary = join(area, "install", "0.0.12", ENGINE_FILE);
const env = {
  ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: data, APPDATA: join(area, "config"),
  XDG_DATA_HOME: data, XDG_STATE_HOME: join(area, "state"), XDG_CONFIG_HOME: join(area, "config"),
  CI: "1", PREGATE_UNATTENDED_APPROVAL: "1", PATH: WINDOWS ? process.env.PATH : "/usr/bin:/bin",
};
const BAD = "export function pay(): string {\n  try {\n    return \"a\";\n  } catch {}\n  return \"b\";\n}\n";
const GOOD = "export function pay(): string {\n  return \"a\";\n}\n";
let sessions = 0;
let root = "";

function sessionId(): string {
  sessions += 1;
  return `01a00000-0000-7000-8000-${sessions.toString(16).padStart(12, "0")}`;
}

function run(cwd: string, argv: string[], raw: string) {
  const r = Bun.spawnSync([binary, ...argv], { cwd, env, stdin: Buffer.from(raw), stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

function lines(content: string): string[] {
  return content.replace(/\n$/, "").split("\n").map((line) => `+${line}`);
}

function patch(...body: string[]): string {
  return ["*** Begin Patch", ...body, "*** End Patch"].join("\n");
}

function payload(cwd: string, command: string, extra: Record<string, unknown> = {}): string {
  const session_id = sessionId();
  return JSON.stringify({
    cwd, hook_event_name: "PreToolUse", model: "gpt-5.5", permission_mode: "bypassPermissions",
    session_id, tool_input: { command }, tool_name: "apply_patch", tool_use_id: `call_${session_id.slice(-12)}`,
    transcript_path: join(home, ".codex/sessions/rollout.jsonl"), turn_id: "01a00000-0000-7000-8000-000000000175",
    ...extra,
  });
}

function quiet(cwd: string, tool_name: string, tool_input: Record<string, unknown>): string {
  const session_id = sessionId();
  return JSON.stringify({
    cwd, hook_event_name: "PreToolUse", model: "gpt-5.5", permission_mode: "bypassPermissions",
    session_id, tool_input, tool_name, tool_use_id: `call_${session_id.slice(-12)}`,
    transcript_path: join(home, ".codex/sessions/rollout.jsonl"), turn_id: "01a00000-0000-7000-8000-000000000175",
  });
}

function hook(cwd: string, raw: string) {
  return run(cwd, ["hook", "pre", "--harness", "codex"], raw);
}

beforeAll(() => {
  mkdirSync(home, { recursive: true });
  engineAt(binary);
  root = join(area, "repo");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".pregate"), { recursive: true });
  expect(Bun.spawnSync(["git", "init", "-q", root], { env }).exitCode).toBe(0);
  writeFileSync(join(root, ".pregate/preset.json"), readFileSync("catalog/presets/legacy-safe.json", "utf8"));
  const compiled = run(root, ["preset", "compile"], "");
  expect(compiled.code, compiled.stderr).toBe(0);
  expect(run(root, ["enable", "--yes"], "").code).toBe(0);
});

afterAll(() => {
  writeFileSync(join(area, "captured.txt"), `sessions ${sessions}\n`);
});

test("a relative apply_patch add of an empty catch is denied", () => {
  const out = hook(root, payload(root, patch("*** Add File: src/e1.ts", ...lines(BAD))));
  expect(out.code, out.stderr).toBe(2);
  expect(out.stderr).toContain("PREGATE DENY clean-code/CC-ER-002");
  expect(out.stdout).toBe("");
});

test("the same patch with an absolute path is the same deny", () => {
  const out = hook(root, payload(root, patch(`*** Add File: ${join(root, "src/e1.ts")}`, ...lines(BAD))));
  expect(out.code, out.stderr).toBe(2);
  expect(out.stderr).toContain("PREGATE DENY clean-code/CC-ER-002");
  expect(out.stdout).toBe("");
});

test("a relative add of clean code is allowed", () => {
  const out = hook(root, payload(root, patch("*** Add File: src/ok.ts", ...lines(GOOD))));
  expect(out.code, out.stdout + out.stderr).toBe(0);
  expect(out.stdout + out.stderr).not.toContain("PREGATE DENY");
  expect(out.stderr).toBe("");
});

test("a relative add under .pregate is denied", () => {
  const out = hook(root, payload(root, patch("*** Add File: .pregate/x", "+x")));
  expect(out.code, out.stderr).toBe(2);
  expect(out.stderr).toContain("PREGATE DENY protected-path");
  expect(out.stdout).toBe("");
});

test(".. that stays inside the project still denies a protected path", () => {
  const out = hook(root, payload(root, patch("*** Add File: src/../.pregate/x", "+x")));
  expect(out.code, out.stderr).toBe(2);
  expect(out.stderr).toContain("PREGATE DENY protected-path");
});

test("a nested session directory resolves .. against the project root", () => {
  const nested = join(root, "src");
  const out = hook(nested, payload(nested, patch("*** Add File: ../.pregate/x", "+x")));
  expect(out.code, out.stderr).toBe(2);
  expect(out.stderr).toContain("PREGATE DENY protected-path");
});

test("a multi-file patch evaluates every file", () => {
  const denied = hook(root, payload(root, patch(
    "*** Add File: src/e1.ts", ...lines(BAD),
    "*** Add File: src/e2.ts", ...lines(GOOD),
  )));
  expect(denied.code, denied.stderr).toBe(2);
  expect(denied.stderr).toContain("PREGATE DENY clean-code/CC-ER-002");
  const allowed = hook(root, payload(root, patch(
    "*** Add File: src/e2.ts", ...lines(GOOD),
    "*** Add File: src/e3.ts", ...lines(GOOD),
  )));
  expect(allowed.code, allowed.stdout + allowed.stderr).toBe(0);
  expect(allowed.stdout + allowed.stderr).not.toContain("PREGATE DENY");
});

test(".. that leaves the project root does not parse as an in-project path", () => {
  const out = hook(root, payload(root, patch("*** Add File: ../outside.ts", "+x")));
  expect(out.code, out.stdout + out.stderr).toBe(0);
  expect(out.stdout).toContain("PREGATE NOTE cannot-reconstruct");
  expect(out.stdout + out.stderr).not.toContain("PREGATE DENY");
});

test("a subagent apply_patch with a relative path is denied", () => {
  const out = hook(root, payload(root, patch("*** Add File: src/e1.ts", ...lines(BAD)), {
    agent_id: "00000000-0000-4000-8000-b00000000174", agent_type: "default",
  }));
  expect(out.code, out.stderr).toBe(2);
  expect(out.stderr).toContain("PREGATE DENY clean-code/CC-ER-002");
});

test("collaboration tools are silent", () => {
  for (const [tool_name, tool_input] of [
    ["collaborationspawn_agent", { task_name: "edit", message: "add a file" }],
    ["collaborationlist_agents", {}],
    ["collaborationwait_agent", { timeout_ms: 10000 }],
  ] as const) {
    const out = hook(root, quiet(root, tool_name, tool_input));
    expect({ code: out.code, stdout: out.stdout, stderr: out.stderr }, tool_name).toEqual({ code: 0, stdout: "", stderr: "" });
  }
});
