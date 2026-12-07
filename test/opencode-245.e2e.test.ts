import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engineAt } from "./compiled-engine.ts";
import { canonical } from "../src/disk.ts";
import { ENGINE_FILE, WINDOWS } from "../src/platform.ts";

// The plugin and the compiled engine, fed the OpenCode 2.4.5 execute.before shapes captured on
// 2026-12-08. OpenCode itself does not time out a hook, so the last test hangs the launcher for
// longer than the plugin's 30s limit and expects the plugin to throw.

setDefaultTimeout(120_000);

const area = canonical(mkdtempSync(join(tmpdir(), "pregate-opencode-245-")));
const home = join(area, "home");
const data = join(area, "data");
const binary = join(area, "install", "0.0.12", ENGINE_FILE);
const env = {
  ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: data, APPDATA: join(area, "config"),
  XDG_DATA_HOME: data, XDG_STATE_HOME: join(area, "state"), XDG_CONFIG_HOME: join(area, "config"),
  CI: "1", PREGATE_UNATTENDED_APPROVAL: "1", PATH: WINDOWS ? process.env.PATH : "/usr/bin:/bin",
};
const CAPTURE = join(import.meta.dir, "payloads/opencode/capture/2.4.5");
const SOURCE = join(import.meta.dir, "../assets/opencode/pregate/index.ts");

const DRIVER = `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const plan = JSON.parse(readFileSync(process.argv[2], "utf8"));
mkdirSync(plan.pluginDir, { recursive: true });
const file = join(plan.pluginDir, "index.ts");
writeFileSync(file, readFileSync(plan.source, "utf8").replaceAll("@PREGATE_LAUNCHER@", plan.launcher));
const mod = await import(file + "?v=" + Date.now());
const hooks = {};
const ctx = {
  location: { directory: plan.directory },
  app: { name: "cli", version: plan.version, channel: "latest" },
  tool: { hook: async (name, cb) => { hooks[name] = cb; return { dispose: async () => {} }; } },
  session: {
    hook: async () => ({ dispose: async () => {} }),
    instructions: { entry: { put: async () => {} } },
    synthetic: async () => {},
  },
};
await mod.default.setup(ctx);
const results = [];
for (const call of plan.calls) {
  const started = Date.now();
  let message = null;
  try {
    await hooks["execute.before"](call.input);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  const result = { content: "ran" };
  await hooks["execute.after"]({ ...call.input, status: "completed", result });
  results.push({ name: call.name, message, content: result.content, ms: Date.now() - started });
}
process.stdout.write(JSON.stringify({ results }));
`;

interface Row { name: string; message: string | null; content: string; ms: number }

function run(cwd: string, argv: string[], raw = "") {
  const r = Bun.spawnSync([binary, ...argv], { cwd, env, stdin: Buffer.from(raw), stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

function git(cwd: string, ...args: string[]) {
  const ran = Bun.spawnSync(["git", "-c", "user.name=Hook", "-c", "user.email=hook@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, env });
  expect(ran.exitCode, ran.stderr.toString()).toBe(0);
}

function project(name: string): string {
  const root = join(area, name);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/a.ts"), "export const a = 1;\n");
  mkdirSync(join(root, ".pregate"), { recursive: true });
  git(root, "init", "-q");
  writeFileSync(join(root, ".pregate/preset.json"), readFileSync(join(import.meta.dir, "../catalog/presets/legacy-safe.json"), "utf8"));
  const compiled = run(root, ["preset", "compile"]);
  expect(compiled.code, compiled.stderr).toBe(0);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  expect(run(root, ["enable", "--yes"]).code).toBe(0);
  return root;
}

function drive(root: string, launcher: string, calls: { name: string; file: string }[], timeout = 60_000): Row[] {
  const pluginDir = join(area, `plugin-${calls[0]?.name ?? "x"}`);
  const plan = join(area, `plan-${calls[0]?.name ?? "x"}.json`);
  const driver = join(area, "driver.ts");
  writeFileSync(driver, DRIVER);
  writeFileSync(plan, JSON.stringify({
    source: SOURCE, launcher: launcher.replaceAll("\\", "/"), directory: root, version: "2.4.5", pluginDir,
    calls: calls.map((call) => ({ name: call.name, input: JSON.parse(readFileSync(join(CAPTURE, call.file), "utf8")) })),
  }));
  const ran = Bun.spawnSync([process.execPath, driver, plan], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout });
  const text = `${ran.stdout.toString()}\n${ran.stderr.toString()}`;
  expect(ran.exitCode, text).toBe(0);
  return (JSON.parse(ran.stdout.toString()) as { results: Row[] }).results;
}

beforeAll(() => {
  mkdirSync(home, { recursive: true });
  engineAt(binary);
  writeFileSync(join(area, "driver.ts"), DRIVER);
});

test("the plugin and the engine judge the 2.4.5 shapes", () => {
  const root = project("enabled");
  const rows = drive(root, binary, [
    { name: "clean-shell", file: "shell-child-clean.json" },
    { name: "workdir", file: "shell-workdir.json" },
    { name: "execute", file: "execute-outer.json" },
    { name: "subagent", file: "subagent.json" },
    { name: "probe", file: "write-probe.json" },
    { name: "child-write", file: "write-child-general.json" },
    { name: "empty-catch", file: "edit-empty-catch.json" },
    { name: "cwd", file: "shell-cwd.json" },
    { name: "child-shell", file: "shell-child-command.json" },
  ]);
  const by = new Map(rows.map((row) => [row.name, row]));
  for (const name of ["clean-shell", "workdir", "execute", "subagent"]) {
    const row = by.get(name);
    expect(row?.message, JSON.stringify(row)).toBeNull();
    expect(row?.content, JSON.stringify(row)).toBe("ran");
  }
  for (const name of ["probe", "child-write", "cwd", "child-shell"]) {
    const row = by.get(name);
    expect(row?.message, JSON.stringify(row)).toContain("PREGATE DENY protected-path");
  }
  expect(by.get("empty-catch")?.message, JSON.stringify(by.get("empty-catch"))).toContain("PREGATE DENY");
  expect(by.get("probe")?.content).toBe("ran");
});

test("a launcher that outlasts the plugin limit is blocked by the plugin", () => {
  const root = join(area, "hang");
  mkdirSync(join(root, ".pregate"), { recursive: true });
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, ".pregate/preset.json"), "{}\n");
  const launcher = join(area, "sleep", WINDOWS ? "pregate.cmd" : "pregate");
  mkdirSync(join(area, "sleep"), { recursive: true });
  if (WINDOWS) {
    writeFileSync(launcher, [
      "@echo off",
      "\"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -NoLogo -NoProfile -NonInteractive -Command \"Start-Sleep -Seconds 90\"",
      "exit /b 0",
      "",
    ].join("\r\n"));
  } else {
    writeFileSync(launcher, "#!/bin/sh\nsleep 90\n");
    chmodSync(launcher, 0o755);
  }
  const [row] = drive(root, launcher, [{ name: "hang", file: "shell-child-clean.json" }], 70_000);
  expect(row?.message ?? "").toContain("timed out after 30s");
  expect(row?.message ?? "").toContain("blocked");
  expect(row?.ms ?? 0).toBeGreaterThanOrEqual(20_000);
  expect(row?.ms ?? 0).toBeLessThan(50_000);
});
