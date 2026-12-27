import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enable } from "../src/consent.ts";
import { decide } from "../src/decide.ts";
import { formText, UNCERTAINTY_CAUSES } from "../src/message.ts";
import { projectHookCommand as claudeProjectHookCommand } from "../src/project-claude.ts";
import { hookCommand, projectHookCommand as registerProjectHookCommand } from "../src/register.ts";
import { uncertaintyAllows, uncertaintyOpen } from "../src/uncertainty.ts";
import type { Cause } from "../src/types.ts";
import { commandScript, POWERSHELL_UNCERTAINTY_CLOSED, psQuote, windowsHook } from "../src/windows-command.ts";

test("only the exact JSON string closed opts in to denying", () => {
  expect(uncertaintyOpen('{"uncertainty":"closed"}')).toBe(false);
  expect(uncertaintyOpen('{"uncertainty": "closed", "name": "x"}')).toBe(false);
  expect(uncertaintyOpen("{}")).toBe(true);
  expect(uncertaintyOpen('{"uncertainty":"open"}')).toBe(true);
  expect(uncertaintyOpen('{"uncertainty":"CLOSED"}')).toBe(true);
  expect(uncertaintyOpen('{"note":"uncertainty closed"}')).toBe(true);
  expect(uncertaintyOpen("{")).toBe(true);
  expect(uncertaintyOpen("null")).toBe(true);
});

test("a missing preset stays open and one closed preset denies every call that names its tree", () => {
  const root = mkdtempSync(join(tmpdir(), "pregate-uncertainty-"));
  const project = join(root, "repo");
  const child = join(project, "src");
  mkdirSync(child, { recursive: true });
  expect(uncertaintyAllows([project])).toBe(true);
  mkdirSync(join(project, ".pregate"));
  writeFileSync(join(project, ".pregate/preset.json"), '{"uncertainty":"open"}\n');
  expect(uncertaintyAllows([child])).toBe(true);
  writeFileSync(join(project, ".pregate/preset.json"), "{}\n");
  expect(uncertaintyAllows([child])).toBe(true);
  writeFileSync(join(project, ".pregate/preset.json"), "{");
  expect(uncertaintyAllows([child])).toBe(true);
  writeFileSync(join(project, ".pregate/preset.json"), '{"uncertainty":"closed"}\n');
  expect(uncertaintyAllows([child])).toBe(false);
  mkdirSync(join(project, ".git"));
  const other = join(root, "other");
  mkdirSync(join(other, ".git"), { recursive: true });
  expect(uncertaintyAllows([other])).toBe(true);
  expect(uncertaintyAllows([other, child])).toBe(false);
});

// `pregate check` prints this text. A hook does not deny these causes, so no preset key is named as an override.
test("unclassified cause lines lead with the fix, name no override, and stay inside the harness line", () => {
  for (const cause of UNCERTAINTY_CAUSES) {
    const text = formText({ cause, line: null }, null);
    expect(text.compact.startsWith(`PREGATE DENY ${cause}: Fix: `)).toBe(true);
    expect(text.compact).not.toContain("uncertainty");
    expect(text.full).not.toContain("uncertainty");
    expect(text.compact.length).toBeLessThanOrEqual(cause === "payload-unrecognized" ? 242 : 256);
    const labeled = text.compact.replace("payload-unrecognized", "payload-unrecognized (claude-code)");
    expect(labeled.length).toBeLessThanOrEqual(256);
    const hook = decide({
      lock: null, lockHash: null, launcher: "pregate",
      session: { id: "s1", harness: "claude-code", agentId: null, turnId: "turn-1", interactive: true },
      event: "pre-edit", path: null, introduced: [], form: { cause, line: null }, protectedPath: false,
      history: [], turnDenials: 0, astHash: null, stop: null,
    });
    expect(hook).toMatchObject({ verdict: "none", halt: false, cause });
    expect(hook.compact).toStartWith(`PREGATE NOTE ${cause}: `);
    expect(hook.compact).toEndWith("Not blocked.");
  }
  const kept = ["protected-path", "shell-admin", "shell-write", "syntax"] as const satisfies readonly Cause[];
  for (const cause of kept) expect(formText({ cause, line: null }, null).compact).not.toContain("uncertainty");
});

const PRESET_CASES: { name: string; text: string; closed: boolean }[] = [
  { name: "exact closed", text: '{"uncertainty":"closed"}', closed: true },
  { name: "whitespace", text: '{\n  "uncertainty" : "closed" \t\n}', closed: true },
  { name: "key order", text: '{"b":[1,{"x":true}],"uncertainty":"closed","a":null}', closed: true },
  { name: "nested key", text: '{"nested":{"uncertainty":"closed"}}', closed: false },
  { name: "nested key under open", text: '{"uncertainty":"open","nested":{"uncertainty":"closed"}}', closed: false },
  { name: "string content", text: '{"note":"uncertainty closed"}', closed: false },
  { name: "string content and key", text: '{"note":"\\"uncertainty\\":\\"open\\"","uncertainty":"closed"}', closed: true },
  { name: "malformed open brace", text: "{", closed: false },
  { name: "malformed trailing comma", text: '{"uncertainty":"closed",}', closed: false },
  { name: "malformed trailing text", text: '{"uncertainty":"closed"} x', closed: false },
  { name: "open", text: '{"uncertainty":"open"}', closed: false },
  { name: "uppercase value", text: '{"uncertainty":"CLOSED"}', closed: false },
  { name: "false boolean", text: '{"uncertainty":true}', closed: false },
  { name: "root array", text: '[{"uncertainty":"closed"}]', closed: false },
];

const isDenied = (code: number | null, stdout: string): boolean => code === 2 || stdout.includes('"decision":"deny"');

// /bin/sh does not exist on Windows. Its PowerShell wrappers are covered by the two tests below:
// every one embeds the shared parser, and that parser runs on the same preset cases.
test.skipIf(process.platform === "win32")("POSIX wrappers parse preset JSON with the engine's top-level exact-string rule", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pregate-uncertainty-wrappers-")));
  const project = join(root, "repo");
  const data = join(root, "data");
  mkdirSync(join(project, ".pregate"), { recursive: true });
  mkdirSync(join(project, ".git"), { recursive: true });
  enable(project, data);
  const env = {
    ...process.env,
    CLAUDE_PROJECT_DIR: project,
    CURSOR_PROJECT_DIR: project,
    GROK_WORKSPACE_ROOT: project,
  };
  const wrappers: { name: string; command: string; stdin?: string }[] = [
    { name: "global claude-code", command: hookCommand(data, "pre", "claude-code") },
    { name: "global codex", command: hookCommand(data, "pre", "codex") },
    { name: "global agy", command: hookCommand(data, "pre", "agy"), stdin: JSON.stringify({ workspacePaths: [project] }) },
    { name: "project claude-code", command: registerProjectHookCommand("pre", false, "claude-code") },
    { name: "project cursor", command: registerProjectHookCommand("pre", false, "cursor") },
    { name: "project codex", command: registerProjectHookCommand("pre", false, "codex") },
    { name: "project agy", command: registerProjectHookCommand("pre", false, "agy"), stdin: JSON.stringify({ workspacePaths: [project] }) },
    { name: "claude project", command: claudeProjectHookCommand("pre", false) },
  ];
  try {
    for (const wrapper of wrappers) {
      for (const preset of PRESET_CASES) {
        writeFileSync(join(project, ".pregate/preset.json"), preset.text);
        const r = Bun.spawnSync(["/bin/sh", "-c", wrapper.command], {
          cwd: project, env, stdin: Buffer.from(wrapper.stdin ?? ""), stdout: "pipe", stderr: "pipe", timeout: 10_000,
        });
        const stdout = r.stdout.toString();
        expect(isDenied(r.exitCode, stdout), `${wrapper.name} / ${preset.name}: code=${r.exitCode} ${stdout}${r.stderr.toString()}`)
          .toBe(preset.closed);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("PowerShell wrappers use the shared JSON parser and no uncertainty regex", () => {
  const data = "C:/Users/user/AppData/Local/pregate";
  const scripts = [
    commandScript(windowsHook(data, "pre", "claude-code")),
    commandScript(windowsHook(data, "pre", "agy")),
    commandScript(registerProjectHookCommand("pre", true, "claude-code")),
    commandScript(registerProjectHookCommand("pre", true, "codex")),
    commandScript(registerProjectHookCommand("pre", true, "cursor")),
    commandScript(registerProjectHookCommand("pre", true, "agy")),
    commandScript(claudeProjectHookCommand("pre", true)),
  ];
  for (const script of scripts) {
    expect(script).toContain(POWERSHELL_UNCERTAINTY_CLOSED);
    expect(script).toContain("ConvertFrom-Json");
    expect(script).not.toContain('-match \'"uncertainty"');
  }
  const posix = [
    hookCommand(data, "pre", "codex"),
    hookCommand("/home/user/.local/share/pregate", "pre", "codex"),
    registerProjectHookCommand("pre", false, "claude-code"),
    claudeProjectHookCommand("pre", false),
  ];
  for (const command of posix) expect(command).not.toContain('[[:space:]]*:[[:space:]]*"closed"');
});

const POWERSHELL = process.platform === "win32"
  ? Bun.which("powershell.exe") ?? Bun.which("pwsh")
  : Bun.which("pwsh");

test.skipIf(POWERSHELL === null)("the PowerShell parser follows the same preset cases", () => {
  const root = mkdtempSync(join(tmpdir(), "pregate-ps-uncertainty-"));
  try {
    const files = PRESET_CASES.map((preset, i) => {
      const file = join(root, `case-${i}.json`);
      writeFileSync(file, preset.text);
      return psQuote(file);
    });
    const script = `${POWERSHELL_UNCERTAINTY_CLOSED}$out=@(); foreach ($f in @(${files.join(",")})) { $v=if (uncertaintyClosed $f) { '1' } else { '0' }; $out += $v }; [Console]::Out.Write(-join $out)`;
    const r = Bun.spawnSync([POWERSHELL!, "-NoProfile", "-NonInteractive", "-Command", script], {
      stdout: "pipe", stderr: "pipe", timeout: 30_000,
    });
    expect(r.stdout.toString().trim(), r.stderr.toString()).toBe(PRESET_CASES.map((preset) => (preset.closed ? "1" : "0")).join(""));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
