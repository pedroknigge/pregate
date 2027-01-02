import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { hostTarget } from "../scripts/build.ts";
import { engineAt } from "./compiled-engine.ts";
import { HARNESSES } from "../src/harness/profile.ts";
import { agyPlugin, exact } from "../src/register.ts";
import type { HarnessId } from "../src/types.ts";
import { removeTree } from "./remove-tree.ts";

// MULTI-HARNESS §6.2, the machine commands: the compiled binary runs `setup`, `update`, `uninstall`
// and `doctor` on a machine that lives in one temporary folder (HOME, XDG_*, CODEX_HOME, GROK_HOME,
// TMPDIR), with the six CLIs faked on a PATH of their own. The fake `codex app-server`
// (fixtures/codex-app-server.ts) keeps Codex's trust rules; the configs already on the machine are
// the real ones of test/fixtures/configs.

setDefaultTimeout(120_000);

const TMP = realpathSync(mkdtempSync(join(tmpdir(), "pregate-machine-")));
const BIN = join(TMP, "dist/pregate");
const CONFIGS = join(import.meta.dir, "fixtures/configs");
const APP_SERVER = join(import.meta.dir, "fixtures/codex-app-server.ts");
const ALL = Object.keys(HARNESSES) as HarnessId[];
const EVENTS = ["PreToolUse", "Stop", "SessionStart"];
const CODEX_EVENTS = [...EVENTS, "SubagentStart", "SubagentStop"];
const TOOLS = ["cp", "git", "gzip", "mkdir", "rm", "sed", "tar"];

beforeAll(() => engineAt(BIN));
afterAll(() => removeTree(TMP));

test("D25: setup installs versioned skills; doctor detects missing/stale copies; uninstall removes them", () => {
  const m = machine(["claude-code"]);
  ok(pregate(m, "setup"), "setup");
  const canonical = join(m.home, ".agents/skills/pregate");
  const adapter = join(m.home, ".claude/skills/pregate");
  expect(read(join(canonical, "SKILL.md"))).toContain(`description: "${pkg.version} — PREGATE:`);
  expect(read(join(canonical, "SKILL.md"))).not.toContain("@ENGINE_VERSION@");
  expect(lstatSync(canonical).isSymbolicLink()).toBe(false);
  expect(lstatSync(adapter).isSymbolicLink() || lstatSync(adapter).isDirectory()).toBe(true);
  expect(realpathSync(adapter)).toBe(realpathSync(canonical));
  if (process.platform !== "win32") expect(readlinkSync(adapter)).toBe("../../.agents/skills/pregate");
  for (const folder of [".codex/skills", ".cursor/skills", ".grok/skills", ".gemini/antigravity-cli/skills", ".config/opencode/skills", ".fx/skills"]) {
    expect(existsSync(join(m.home, folder, "pregate"))).toBe(false);
  }
  const file = join(canonical, "SKILL.md");
  put(file, "---\nname: pregate\ndescription: old\n---\n");
  const stale = pregate(m, "doctor");
  expect(stale.code).toBe(1);
  expect(stale.stdout).toContain("ERROR: The /pregate skill is missing or stale in 2 harness folders. Run pregate setup.");
  expect(pregate(m, "doctor", "--verbose").stdout).toContain(`Stale /pregate skill at ${file}`);
  rmSync(file);
  const missing = pregate(m, "doctor");
  expect(missing.code).toBe(1);
  expect(missing.stdout).toContain("missing or stale");
  expect(pregate(m, "doctor", "--verbose").stdout).toContain(`Missing /pregate skill at ${file}`);
  ok(pregate(m, "setup"), "repair skill");
  ok(uninstall(m), "uninstall");
  expect(existsSync(canonical)).toBe(false);
  expect(existsSync(adapter)).toBe(false);
});

test("doctor default is the project summary, the problems and one line; --verbose is the full report", () => {
  const m = machine(ALL);
  ok(pregate(m, "setup"), "setup");
  const short = pregate(m, "doctor");
  const lines = short.stdout.trimEnd().split("\n");
  expect(lines[0]).toStartWith("Project: ");
  expect(lines.some((line) => line.startsWith("ERROR"))).toBe(false);
  expect(lines.some((line) => line.startsWith("WARNING"))).toBe(false);
  expect(lines.at(-1)).toContain("pregate doctor --verbose runs them.");
  expect(short.stdout).not.toContain("Enforced (deny)");
  expect(short.stdout).not.toContain(": canary denied");
  const full = pregate(m, "doctor", "--verbose");
  expect(full.stdout).toContain("Enforced (deny):");
  expect(full.stdout).toContain("Hook supervision:");
  expect(full.stdout).toContain(": canary denied");
  expect(full.stdout).toContain("claude-code 2.1.339.");
  expect(full.stdout).not.toContain("below 2.1.295");
});

type Json = Record<string, any>;
interface Out { code: number | null; stdout: string; stderr: string }
interface Machine {
  root: string; home: string; data: string; state: string; codex: string; env: Record<string, string>;
  settings: string; hooks: string; plugin: string; launcher: string; link: string;
}

let machines = 0;
// A machine where `found` are installed: each CLI on the PATH, its home with the user's real config.
function machine(found: HarnessId[], fakes: Partial<Record<string, string>> = {}): Machine {
  const root = join(TMP, `m${++machines}`);
  const home = join(root, "home");
  const codex = join(home, ".codex");
  const bin = join(root, "bin");
  for (const d of [bin, join(root, "tmp"), join(home, ".config"), join(home, ".cache")]) mkdirSync(d, { recursive: true });
  // Only the fixture CLIs and these utilities are reachable, even if a real harness lives in /usr/bin.
  for (const name of TOOLS) {
    const tool = Bun.which(name);
    if (tool === null) throw new Error(`${name} is required by the machine e2e`);
    symlinkSync(tool, join(bin, name));
  }
  const env = {
    HOME: home, XDG_DATA_HOME: join(home, ".local/share"), XDG_STATE_HOME: join(home, ".local/state"), XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"), TMPDIR: join(root, "tmp"), CODEX_HOME: codex, GROK_HOME: join(home, ".grok"),
    PATH: `${bin}:${home}/.local/bin`, SHELL: "/bin/zsh", LOG: join(root, "log"),
    // The fixture replaces the process environment. CI is the product's existing non-interactive
    // channel for --yes; this machine is not an agent in a consumer project.
    CI: "1", PREGATE_UNATTENDED_APPROVAL: "1",
  };
  const m: Machine = {
    root, home, data: join(env.XDG_DATA_HOME, "pregate"), state: join(env.XDG_STATE_HOME, "pregate"), codex, env,
    settings: join(home, ".claude/settings.json"), hooks: join(codex, "hooks.json"), plugin: join(home, ".gemini/config/plugins/pregate-global"),
    launcher: join(env.XDG_DATA_HOME, "pregate/bin/pregate"), link: join(home, ".local/bin/pregate"),
  };
  const configs: Record<HarnessId, [string, string][]> = {
    "claude-code": [["claude-settings.json", m.settings]], cursor: [], grok: [["grok-config.toml", join(home, ".grok/config.toml")]],
    codex: [["codex-hooks.json", m.hooks], ["codex-config.toml", join(codex, "config.toml")]],
    agy: [["gemini-config.json", join(home, ".gemini/config/config.json")]],
    opencode: [["opencode.json", join(home, ".config/opencode/opencode.json")]],
    fx: [],
  };
  for (const h of found) {
    for (const [from, to] of configs[h]) put(to, readFileSync(join(CONFIGS, from), "utf8"));
    const name = { "claude-code": "claude", codex: "codex", cursor: "cursor-agent", grok: "grok", agy: "agy", opencode: "opencode", fx: "fx" }[h];
    put(join(bin, name), fakes[name] ?? FAKES[h], 0o755);
  }
  for (const [name, text] of Object.entries(fakes)) if (!existsSync(join(bin, name))) put(join(bin, name), text!, 0o755);
  if (found.includes("codex")) ok(run(["codex", "trust-all"], m), "trust-all");   // the user approved Orca's hooks in /hooks
  return m;
}

const version = (h: HarnessId, text: string): string => `#!/bin/sh\n[ "$1" = --version ] && echo '${text.replace("@", HARNESSES[h].VERIFIED)}'\nexit 0\n`;
const FAKES: Record<HarnessId, string> = {
  "claude-code": version("claude-code", "@ (Claude Code)"),
  cursor: version("cursor", "@"),
  grok: version("grok", "grok @"),
  codex: `#!/bin/sh\n[ "$1" = --version ] && { echo 'codex-cli ${HARNESSES.codex.VERIFIED}'; exit 0; }\nexec '${process.execPath}' '${APP_SERVER}' "$@"\n`,
  // `agy plugin install <dir>` copies it into ~/.gemini/config/plugins/<dir name>/ (harness-agy-live §1).
  agy: `#!/bin/sh\necho "agy $*" >> "$LOG"\ncase "$1 $2" in\n"--version ") echo '${HARNESSES.agy.VERIFIED}' ;;\n`
    + `"plugin install") p="$HOME/.gemini/config/plugins/\${3##*/}"; rm -rf "$p"; mkdir -p "\${p%/*}"; cp -R "$3" "$p" ;;\n`
    + `"plugin uninstall") rm -rf "$HOME/.gemini/config/plugins/$3" ;;\nesac\n`,
  // `opencode --version` prints the bare semver.
  opencode: version("opencode", "@"),
  fx: `#!/bin/sh\n[ "$1" = --version ] && echo '${HARNESSES.fx.VERIFIED}'\n[ "$1" = status ] && echo '[status] build_channel=stable'\nexit 0\n`,
};

function put(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
  chmodSync(path, mode);
}

function run(cmd: string[], m: Machine, cwd = m.home): Out {
  const r = Bun.spawnSync(cmd, { cwd, env: m.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 100_000 });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

function ok(o: Out, what: string): Out {
  if (o.code !== 0) throw new Error(`${what} exited ${o.code}\n${o.stdout}\n${o.stderr}`);
  return o;
}

const pregate = (m: Machine, ...args: string[]): Out => run([BIN, ...args], m);
// uninstall asks the human for y on the terminal; a CI job passes --yes instead.
const human = (m: Machine, cmd: string[]): Out => run(cmd, { ...m, env: { ...m.env, CI: "1", PREGATE_UNATTENDED_APPROVAL: "1" } });
const uninstall = (m: Machine, ...args: string[]): Out => human(m, [BIN, "uninstall", "--yes", ...args]);
const read = (path: string): string | null => (existsSync(path) ? readFileSync(path, "utf8") : null);
const json = (path: string): Json => JSON.parse(read(path)!) as Json;
const marker = (m: Machine): string => `'${m.data}/bin/pregate'`;
const ours = (m: Machine, g: unknown): boolean => JSON.stringify(g).includes(marker(m));
const foreign = (m: Machine, o: Json): Json => {
  const copy = structuredClone(o);
  for (const e of Object.keys(copy.hooks ?? {})) copy.hooks[e] = copy.hooks[e].filter((g: unknown) => !ours(m, g));
  return copy;
};
// Every file setup may write, as bytes plus mtime: equal stamps mean nothing was written.
function stamps(m: Machine): Record<string, string> {
  const files = [m.settings, m.hooks, join(m.codex, "config.toml"), join(m.plugin, "hooks.json"), join(m.plugin, "plugin.json"),
    join(m.state, "codex-trust.json"), m.launcher, join(m.data, pkg.version, "pregate"),
    join(m.home, ".config/opencode/opencode.json"), join(m.home, ".config/opencode/pregate/index.ts")];
  return Object.fromEntries(files.map((f) => [f, existsSync(f) ? `${statSync(f).mtimeMs} ${createHash("sha256").update(readFileSync(f)).digest("hex")}` : "absent"]));
}

// What the fake app-server says of each hook of hooks.json, by <event>:<group>:<hook>.
function trust(m: Machine): Record<string, string> {
  const p = Bun.spawnSync(["codex", "app-server"], {
    env: m.env, stdout: "pipe", stdin: Buffer.from(`${JSON.stringify({ id: 1, method: "hooks/list", params: { cwds: [] } })}\n`),
  });
  const hooks = (JSON.parse(p.stdout.toString()) as Json).result.data[0].hooks as { key: string; trustStatus: string }[];
  return Object.fromEntries(hooks.map((h) => [h.key.slice(m.hooks.length + 1), h.trustStatus]));
}

describe("setup", () => {
  test("with the six found: every registration in place, foreign config untouched, Codex trusted; a second run writes nothing", () => {
    const m = machine(ALL);
    const before = { settings: json(m.settings), hooks: json(m.hooks), trust: trust(m) };
    const out = ok(pregate(m, "setup"), "setup");
    expect(out.stdout).not.toContain("ERROR");
    expect(readlinkSync(m.link)).toBe(m.launcher);
    expect(read(m.launcher)).toContain(`version=${pkg.version}\n`);
    expect(statSync(m.launcher).mode & 0o777).toBe(0o755);
    for (const [file, t] of [[m.settings, "shared"], [m.hooks, "codex"]] as const) {
      const after = json(file);
      expect(foreign(m, after)).toEqual(file === m.settings ? before.settings : before.hooks);
      for (const e of EVENTS) expect(exact(after.hooks[e].at(-1), t, m.data)).toBe(true);
      expect(read(`${file}.pregate.bak`)).toBe(readFileSync(join(CONFIGS, file === m.settings ? "claude-settings.json" : "codex-hooks.json"), "utf8"));
    }
    // OpenCode: the plugin folder is ours, and its own `plugins` entry is added after the user's.
    const opencode = join(m.home, ".config/opencode");
    expect(read(join(opencode, "pregate/index.ts"))).toContain(`const LAUNCHER = "${m.data}/bin/pregate";`);
    expect(json(join(opencode, "opencode.json")).plugins).toEqual([
      "/Users/user/.config/opencode/plugins/orca-opencode2-status-tui", join(opencode, "pregate"),
    ]);
    expect(read(join(opencode, "opencode.json.pregate.bak"))).toBe(readFileSync(join(CONFIGS, "opencode.json"), "utf8"));
    // Ours are trusted, and every foreign hook keeps the trust it had.
    const after = trust(m);
    for (const [k, s] of Object.entries(before.trust)) expect(after[k]).toBe(s);
    const mine = CODEX_EVENTS.map((e) => `${{ PreToolUse: "pre_tool_use", Stop: "stop", SessionStart: "session_start", SubagentStart: "subagent_start", SubagentStop: "subagent_stop" }[e]}:${json(m.hooks).hooks[e].length - 1}:0`);
    for (const k of mine) expect(after[k]).toBe("trusted");
    expect(Object.keys(json(join(m.state, "codex-trust.json"))).sort()).toEqual(mine.map((k) => `${m.hooks}:${k}`).sort());
    for (const [f, text] of Object.entries(agyPlugin(m.data, pkg.version))) expect(read(join(m.plugin, f))).toBe(text);

    const stamped = stamps(m);
    const again = ok(run([m.link, "setup"], m), "setup through the CLI link");
    expect(again.stdout).not.toContain("ERROR");
    expect(stamps(m)).toEqual(stamped);
    expect(trust(m)).toEqual(after);
  });

  test("a foreign Codex hook that would lose its trust: hooks.json goes back to its bytes and setup fails", () => {
    const m = machine(["codex"]);
    // Two groups of an older PREGATE ahead of a foreign one: replacing them in place drops the second,
    // so the foreign group moves up one index.
    const old = { hooks: [{ type: "command", command: `f=${marker(m)}; exec "$f" hook pre --harness codex`, timeout: 10 }] };
    const other = { hooks: [{ type: "command", command: "/usr/local/bin/other", timeout: 5 }] };
    const text = `${JSON.stringify({ hooks: { PreToolUse: [old, old, other] } }, null, 2)}\n`;
    put(m.hooks, text);
    ok(run(["codex", "trust-all"], m), "trust-all");
    const out = pregate(m, "setup");
    expect(out.code).toBe(1);
    expect(out.stdout).toContain(`ERROR: Codex: these third-party hooks lost trust: ${m.hooks}:pre_tool_use:2:0. Left ${m.hooks} unchanged.`);
    expect(read(m.hooks)).toBe(text);
    expect(trust(m)["pre_tool_use:2:0"]).toBe("trusted");
    expect(existsSync(join(m.state, "codex-trust.json"))).toBe(false);
  });

  test("an older group of ours dropped beside a foreign one keeps that hook's trust", () => {
    const m = machine(["codex"]);
    const old = { hooks: [{ type: "command", command: `f=${marker(m)}; exec "$f" hook pre --harness codex`, timeout: 10 }] };
    const other = { hooks: [{ type: "command", command: "/usr/local/bin/other", timeout: 5 }] };
    put(m.hooks, `${JSON.stringify({ hooks: { PreToolUse: [old, other, old] } }, null, 2)}\n`);
    ok(run(["codex", "trust-all"], m), "trust-all");
    const out = ok(pregate(m, "setup"), "setup");
    expect(out.stdout).toContain("Codex: hooks registered");
    const groups = json(m.hooks).hooks.PreToolUse;
    expect(exact(groups[0], "codex", m.data)).toBe(true);
    expect(groups[1]).toEqual(other);
    expect(trust(m)["pre_tool_use:1:0"]).toBe("trusted");
  });

  test("Codex whose app-server does not answer: hooks.json is not written", () => {
    const m = machine(["codex"], {
      codex: `#!/bin/sh\n[ "$1" = --version ] && { echo 'codex-cli ${HARNESSES.codex.VERIFIED}'; exit 0; }\n[ "$1" = app-server ] && exit 1\nexec '${process.execPath}' '${APP_SERVER}' "$@"\n`,
    });
    const text = read(m.hooks);
    const out = pregate(m, "setup");
    expect(out.code).toBe(1);
    expect(out.stdout).toContain("ERROR: Codex: codex app-server exited without answering");
    expect(out.stderr).toBe("");
    expect(read(m.hooks)).toBe(text);
  });

  test("Codex app-server's own reason for exiting reaches the setup error", () => {
    const m = machine(["codex"], {
      codex: `#!/bin/sh\n[ "$1" = --version ] && { echo 'codex-cli ${HARNESSES.codex.VERIFIED}'; exit 0; }\n[ "$1" = app-server ] && { echo 'WARN noise' >&2; echo 'Error: config.toml is unreadable' >&2; exit 1; }\nexec '${process.execPath}' '${APP_SERVER}' "$@"\n`,
    });
    const out = pregate(m, "setup");
    expect(out.code).toBe(1);
    expect(out.stdout).toContain("ERROR: Codex: codex app-server exited without answering initialize (Error: config.toml is unreadable)");
  });

  test("Codex installed but never opened: setup creates CODEX_HOME before asking app-server", () => {
    const m = machine(["codex"], {
      // Like codex 0.159: an explicit CODEX_HOME that does not exist stops app-server at startup.
      codex: `#!/bin/sh\n[ "$1" = --version ] && { echo 'codex-cli ${HARNESSES.codex.VERIFIED}'; exit 0; }\n[ "$1" = app-server ] && [ ! -d "$CODEX_HOME" ] && { echo "Error: CODEX_HOME points to $CODEX_HOME, but that path does not exist" >&2; exit 1; }\nexec '${process.execPath}' '${APP_SERVER}' "$@"\n`,
    });
    rmSync(m.codex, { recursive: true, force: true });
    const out = ok(pregate(m, "setup"), "setup");
    expect(out.stdout).toContain("Codex: hooks registered");
    expect(existsSync(m.hooks)).toBe(true);
  });

  test.each(["initialize", "initialized", "hooks/list", "config/batchWrite"])("Codex app-server dies at %s: setup reports the error and preserves hooks and trust", (method) => {
    const m = machine(["codex"]);
    m.env.CODEX_FAKE_DIE_ON = method;
    const hooks = read(m.hooks);
    const config = read(join(m.codex, "config.toml"));
    const out = pregate(m, "setup");
    expect(out.code).toBe(1);
    expect(out.stdout).toContain("ERROR: Codex: codex app-server exited without answering");
    expect(out.stderr).toBe("");
    expect(read(m.hooks)).toBe(hooks);
    expect(read(join(m.codex, "config.toml"))).toBe(config);
    expect(existsSync(join(m.state, "codex-trust.json"))).toBe(false);
  });

  test("Codex and agy without their binaries: setup registers Codex hooks and installs the agy plugin for IDE/App surfaces; doctor does not fail", () => {
    const m = machine([]);
    put(join(m.codex, "config.toml"), "");
    put(join(m.home, ".gemini/antigravity/settings.json"), "{}");
    // An interrupted install left a copy whose process is gone; one whose process runs is kept.
    const stale = join(m.data, pkg.version, "pregate.2147483646.tmp"), live = join(m.data, pkg.version, `pregate.${process.pid}.tmp`);
    put(stale, "partial"); put(live, "partial");
    const out = ok(pregate(m, "setup"), "setup");
    expect(out.stdout).toContain("Removed 1 engine copy left by an interrupted install.");
    expect([existsSync(stale), existsSync(live)]).toEqual([false, true]);
    expect(out.stdout).toContain(`INFO: codex: binary not on PATH; hooks registered in ${m.hooks} but not trusted.`);
    expect(out.stdout).toContain(`INFO: agy: binary not on PATH; pregate-global plugin installed at ${m.plugin} for Antigravity IDE/App.`);
    expect(EVENTS.every((e) => (json(m.hooks).hooks[e] as unknown[]).some((g) => exact(g, "codex", m.data)))).toBe(true);
    for (const [f, text] of Object.entries(agyPlugin(m.data, pkg.version))) expect(read(join(m.plugin, f))).toBe(text);
    const doctor = ok(pregate(m, "doctor", "--verbose"), "doctor");
    expect(doctor.stdout).toContain(`INFO: codex: PREGATE hooks registered in ${m.hooks}; their trust cannot be verified without codex on PATH.`);
    expect(doctor.stdout).toContain(`INFO: agy: pregate-global plugin installed at ${m.plugin}; runtime canary skipped without agy on PATH.`);
    expect(doctor.stdout).toContain("WARNING: No harness with its binary on PATH; PREGATE gates nothing yet.");
    expect(doctor.stdout).not.toContain("ERROR");
    // A Codex home or Antigravity plugin that lost its registration is not reported as healthy.
    put(m.hooks, "{}");
    rmSync(join(m.plugin, "hooks.json"));
    const degraded = ok(pregate(m, "doctor", "--verbose"), "doctor").stdout;
    expect(degraded).toContain(`WARNING: codex: ${m.hooks} has no PREGATE hooks; Codex sessions an IDE launches from its bundled binary are not protected.`);
    expect(degraded).toContain(`WARNING: agy: ${m.plugin} is missing or modified; Antigravity IDE/App sessions are not protected.`);
  });

  test("a trusted Codex hooks.json left behind without its binary does not fail doctor", () => {
    const m = machine(["codex"]);
    ok(pregate(m, "setup"), "setup");
    rmSync(join(m.root, "bin/codex"));
    const doctor = ok(pregate(m, "doctor", "--verbose"), "doctor");
    expect(doctor.stdout).toContain("INFO: codex: config found but its binary is not on PATH; not checked.");
    expect(doctor.stdout).not.toContain("codex: canary");
  });

  test("a settings.json that is not JSON is left as it is, and setup fails", () => {
    const m = machine(["claude-code"]);
    put(m.settings, "{ not json");
    const out = pregate(m, "setup");
    expect(out.code).toBe(1);
    expect(out.stdout).toContain(`ERROR: ${m.settings} must be a JSON object`);
    expect(read(m.settings)).toBe("{ not json");
  });

  test("dotfiles in a symlink: the registration is written into its target", () => {
    const m = machine(["claude-code"]);
    const target = join(m.root, "dotfiles/claude-settings.json");
    put(target, read(m.settings)!);
    rmSync(m.settings);
    Bun.spawnSync(["ln", "-s", target, m.settings]);
    ok(pregate(m, "setup"), "setup");
    expect(lstatSync(m.settings).isSymbolicLink()).toBe(true);
    expect(exact(json(target).hooks.PreToolUse.at(-1), "shared", m.data)).toBe(true);
  });

  test("fx on stable is advisory: setup writes no hooks.json and doctor says there is no hard gate", () => {
    const m = machine(["fx"]);
    const out = ok(pregate(m, "setup"), "setup");
    expect(out.stdout).toContain("fx is advisory");
    expect(out.stdout).toContain("no hard gate");
    expect(existsSync(join(m.home, ".fx/hooks.json"))).toBe(false);
    expect(existsSync(join(m.home, ".agents/skills/pregate/SKILL.md"))).toBe(true);
    const doctor = pregate(m, "doctor", "--verbose");
    expect(doctor.stdout).toContain("fx is advisory");
    expect(doctor.stdout).toContain("no hard gate");
    const refused = pregate(m, "setup", "--fx-dev-hooks");
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain("build_channel=dev");
    expect(existsSync(join(m.home, ".fx/hooks.json"))).toBe(false);
    expect(existsSync(join(m.home, ".fx/settings.json"))).toBe(false);
  });

  test("fx dev hooks stay opt-in, turn experimental.hooks on, and wait for fx hook trust", () => {
    const m = machine(["fx"], { fx: `#!/bin/sh\n[ "$1" = --version ] && echo '${HARNESSES.fx.VERIFIED}'\n[ "$1" = status ] && echo '[status] build_channel=dev'\n[ "$1" = hook ] && [ "$2" = list ] && echo '{"kind":"hook_list","enabled":true,"hooks":[{"status":"waiting"}]}'\nexit 0\n` });
    const out = pregate(m, "setup", "--fx-dev-hooks");
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("fx hook trust");
    expect(existsSync(join(m.home, ".fx/hooks.json"))).toBe(true);
    expect(json(join(m.home, ".fx/settings.json")).experimental.hooks).toBe(true);
    expect((statSync(join(m.home, ".fx/hooks.json")).mode & 0o777)).toBe(0o600);
    const doctor = pregate(m, "doctor", "--verbose");
    expect(doctor.stdout).toContain("fx hook trust");
    expect(doctor.stdout).toContain("no hard gate");
  });

  test("nothing found: the engine, the launcher and the link, and no registration", () => {
    const m = machine([]);
    const out = pregate(m, "setup");
    expect(out.code).toBe(1);
    expect(out.stdout).toContain("WARNING: No Claude Code, Codex, Cursor, Grok, agy, OpenCode or fx found");
    expect(out.stdout).not.toContain("ERROR:");
    expect(existsSync(join(m.data, pkg.version, "pregate"))).toBe(true);
    expect(existsSync(m.launcher)).toBe(true);
    expect(existsSync(m.link)).toBe(true);
    expect(existsSync(m.settings) || existsSync(m.hooks) || existsSync(m.plugin)).toBe(false);
  });

  test("Claude wired and Codex trust not confirmed: exit 0, Codex left unchanged, warning names /hooks", () => {
    const m = machine(["claude-code", "codex"]);
    m.env.CODEX_FAKE_REFUSE_TRUST = "1";
    const hooks = read(m.hooks);
    const out = pregate(m, "setup");
    expect(out.code).toBe(0);
    expect(out.stdout).toContain(`Hooks registered in ${m.settings}.`);
    expect(out.stdout).toContain(`WARNING: Codex: Codex did not confirm trust for the PREGATE hooks. Left ${m.hooks} unchanged. Approve them in Codex with /hooks, then rerun pregate setup.`);
    expect(out.stdout).not.toContain("ERROR:");
    expect(read(m.hooks)).toBe(hooks);
    expect(exact(json(m.settings).hooks.PreToolUse.at(-1), "shared", m.data)).toBe(true);
    expect(existsSync(join(m.state, "codex-trust.json"))).toBe(false);
  });

  test("Codex trust not confirmed and no other harness: hooks.json stays, setup exits non-zero", () => {
    const m = machine(["codex"]);
    m.env.CODEX_FAKE_REFUSE_TRUST = "1";
    const hooks = read(m.hooks);
    const out = pregate(m, "setup");
    expect(out.code).toBe(1);
    expect(out.stdout).toContain(`WARNING: Codex: Codex did not confirm trust for the PREGATE hooks. Left ${m.hooks} unchanged. Approve them in Codex with /hooks, then rerun pregate setup.`);
    expect(out.stdout).not.toContain("ERROR:");
    expect(read(m.hooks)).toBe(hooks);
    expect(existsSync(m.settings)).toBe(false);
  });
});

describe("doctor", () => {
  test("after setup: the registrations, Codex trust and every harness's canary through $SHELL -c", () => {
    const m = machine(ALL);
    ok(pregate(m, "setup"), "setup");
    const out = pregate(m, "doctor", "--verbose");
    for (const h of ALL) expect(out.stdout).toContain(h === "fx" ? "fx 0.0.21 (stable; advisory on stable, no hard gate)." : `${h} ${HARNESSES[h].VERIFIED}.`);
    expect(out.stdout).not.toContain("is below 2.1.295");
    expect(out.stdout).toContain(`Launcher at ${m.launcher} with engine ${pkg.version}.`);
    expect(out.stdout).toContain("Codex runs the PREGATE hooks (trusted).");
    expect(out.stdout).toContain(`pregate on PATH: ${m.link}.`);
    expect(out.stdout).toContain("Hook supervision: required launcher commands are registered.");
    expect(out.stdout).toContain("Grok PreToolUse sets failClosed (Grok Build >= 1.0.71 denies a crashed or timed-out hook; empty stdout and exit 0 still allow).");
    for (const h of ALL) if (h !== "fx") expect(out.stdout).toContain(`${h}: canary denied in its native dialect.`);
    expect(out.stdout).toContain("Runtime canary skipped for fx");
    expect(out.stdout.split("\n").filter((l) => l.startsWith("ERROR"))).toEqual([]);
    expect(out.code).toBe(0);
  });

  test("Claude Code below 2.1.295 warns that onFailure block is ignored", () => {
    const m = machine(["claude-code"], { claude: "#!/bin/sh\n[ \"$1\" = --version ] && echo '2.1.294 (Claude Code)'\nexit 0\n" });
    ok(pregate(m, "setup"), "setup");
    const out = pregate(m, "doctor", "--verbose");
    expect(out.code, out.stdout + out.stderr).toBe(0);
    expect(out.stdout).toContain("WARNING: claude-code 2.1.294 is below 2.1.295.");
    expect(out.stdout).toContain("onFailure block is ignored");
    expect(out.stdout).toContain("including in Code Mode");
    expect(out.stdout).not.toContain("ERROR:");
  });

  test("Claude Code 2.1.295 does not warn that onFailure is unavailable", () => {
    const m = machine(["claude-code"], { claude: "#!/bin/sh\n[ \"$1\" = --version ] && echo '2.1.295 (Claude Code)'\nexit 0\n" });
    ok(pregate(m, "setup"), "setup");
    const out = pregate(m, "doctor", "--verbose");
    expect(out.stdout).not.toContain("below 2.1.295");
    expect(out.stdout).toContain("hooks verified with 2.1.339");
    expect(out.code, out.stdout + out.stderr).toBe(0);
  });

  test("an unreadable Claude Code version keeps the contract warning", () => {
    const m = machine(["claude-code"], { claude: "#!/bin/sh\n[ \"$1\" = --version ] && echo 'Claude Code'\nexit 0\n" });
    ok(pregate(m, "setup"), "setup");
    const out = pregate(m, "doctor", "--verbose");
    expect(out.stdout).toContain("hooks verified with 2.1.339");
    expect(out.stdout).not.toContain("below 2.1.295");
    expect(out.code, out.stdout + out.stderr).toBe(0);
  });

  test("Codex 0.172 omits onFailure and Codex 0.174 sets block", () => {
    const script = (version: string) => `#!/bin/sh\n[ "$1" = --version ] && { echo 'codex-cli ${version}'; exit 0; }\nexec '${process.execPath}' '${APP_SERVER}' "$@"\n`;
    const old = machine(["codex"], { codex: script("0.172.0") });
    ok(pregate(old, "setup"), "setup 0.172");
    expect(json(old.hooks).hooks.PreToolUse.at(-1).hooks[0].onFailure).toBeUndefined();
    expect(pregate(old, "doctor", "--verbose").stdout).toContain("0.172.0 is below 0.173.0");
    const next = machine(["codex"], { codex: script("0.174.0") });
    ok(pregate(next, "setup"), "setup 0.174");
    expect(json(next.hooks).hooks.PreToolUse.at(-1).hooks[0].onFailure).toBe("block");
    expect(json(next.hooks).hooks.Stop.at(-1).hooks[0].onFailure).toBeUndefined();
    expect(pregate(next, "doctor", "--verbose").stdout).toContain("Codex PreToolUse sets onFailure block");
  });

  test("Codex below 0.167.0 warns that Guardian review could skip PreToolUse hooks", () => {
    const m = machine(["codex"], {
      codex: `#!/bin/sh\n[ "$1" = --version ] && { echo 'codex-cli 0.166.0'; exit 0; }\nexec '${process.execPath}' '${APP_SERVER}' "$@"\n`,
    });
    ok(pregate(m, "setup"), "setup");
    const out = pregate(m, "doctor", "--verbose");
    const text = `${out.stdout}${out.stderr}`;
    expect(text).toContain("WARNING: codex: version codex-cli 0.166.0; 0.167.0 or newer is required.");
    expect(text).toContain("Direct Guardian review before 0.167.0 did not run PreToolUse hooks");
    expect(text).toContain("openai/codex#58368");
  });

  test("drift, a disabled plugin, lost trust and a CLI version that changed are reported", () => {
    const m = machine(ALL, { grok: version("grok", "grok 9.9.9") });
    ok(pregate(m, "setup"), "setup");
    put(join(m.codex, "config.toml"), read(join(m.codex, "config.toml"))!.replaceAll(/trusted_hash = "sha256:[0-9a-f]+"/g, 'trusted_hash = "sha256:0"'));
    const config = join(m.home, ".gemini/config/config.json");
    put(config, JSON.stringify({ plugins: { ...json(config).plugins, "pregate-global": { enabled: false } } }));
    const settings = json(m.settings);
    settings.hooks.Stop.pop();
    put(m.settings, JSON.stringify(settings));
    const out = pregate(m, "doctor", "--verbose");
    expect(out.code).toBe(1);
    expect(out.stdout).toContain("ERROR: ~/.claude/settings.json: PREGATE hooks missing or modified (Stop)");
    expect(out.stdout).toContain("ERROR: agy: pregate-global is disabled");
    expect(out.stdout).toContain("ERROR: Codex runs 0 of 5 PREGATE hooks");
    expect(out.stdout).toContain(`WARNING: grok: version grok 9.9.9; hooks verified with ${HARNESSES.grok.VERIFIED}.`);
  });

  test("OpenCode 2.4.5 is the tested CLI and does not warn about an unverified payload", () => {
    const m = machine(["opencode"], { opencode: version("opencode", "2.4.5") });
    ok(pregate(m, "setup"), "setup");
    const out = pregate(m, "doctor", "--verbose");
    expect(out.code, out.stdout + out.stderr).toBe(0);
    expect(out.stdout).toContain("opencode 2.4.5 (shell cwd and code-mode children tested; base payloads 2.2.7).");
    expect(out.stdout).not.toContain("hooks verified with 2.2.7");
  });

  test("OpenCode drift: a disabled entry, a changed plugin and a missing entry", () => {
    const m = machine(["opencode"]);
    const config = join(m.home, ".config/opencode/opencode.json");
    const dir = join(m.home, ".config/opencode/pregate");
    const plugin = () => readFileSync(join(dir, "index.ts"), "utf8");
    ok(pregate(m, "setup"), "setup");
    const clean = ok(pregate(m, "doctor", "--verbose"), "doctor");
    expect(clean.stdout).toContain("Harnesses gated: opencode.");
    expect(clean.stdout).toContain("opencode: canary denied in its native dialect.");
    expect(readFileSync(join(dir, "package.json"), "utf8")).toContain('"@opencode/plugin": "2.4.5"');

    // The human's switch: setup left it off, and doctor names it.
    put(config, JSON.stringify({ ...json(config), plugins: [`-${dir}`] }));
    const disabled = pregate(m, "doctor", "--verbose");
    expect(disabled.code).toBe(1);
    expect(disabled.stdout).toContain(`${config}: the PREGATE plugin entry is disabled (leading - or !); enable it to gate OpenCode.`);

    // A plugin that is not the reviewed one is drift; setup puts it back.
    const source = plugin();
    put(config, JSON.stringify({ ...json(config), plugins: [dir] }));
    put(join(dir, "index.ts"), "export default {};\n");
    expect(pregate(m, "doctor", "--verbose").stdout).toContain(`${dir}/index.ts: the PREGATE plugin differs from the reviewed one; run pregate setup.`);
    ok(pregate(m, "setup"), "setup repairs the plugin");
    expect(plugin()).toBe(source);
    const pin = readFileSync(join(dir, "package.json"), "utf8");
    writeFileSync(join(dir, "package.json"), pin.replace("2.4.5", "2.2.7"));
    expect(pregate(m, "doctor", "--verbose").stdout).toContain(`${dir}/package.json: the OpenCode peer pin differs from the reviewed one; run pregate setup.`);
    ok(pregate(m, "setup"), "setup restores the pin");
    expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(pin);

    // The folder is there and the list lost the entry: neither half gates on its own.
    put(config, JSON.stringify({ plugins: [] }));
    const missing = pregate(m, "doctor", "--verbose");
    expect(missing.code).toBe(1);
    expect(missing.stdout).toContain(`${config}: the PREGATE plugin is not listed in plugins; run pregate setup.`);
  });

  test("no registration anywhere: one skip line, not one guaranteed canary failure per harness", () => {
    const m = machine(ALL);
    const out = pregate(m, "doctor", "--verbose");
    expect(out.code).toBe(1);
    expect(out.stdout).toContain(`INFO: Runtime canary skipped for ${ALL.join(", ")}: no PREGATE registration to exercise; run pregate setup.`);
    expect(out.stdout).not.toContain("canary was not denied");
    expect(out.stdout).not.toContain("canary denied in its native dialect");
  });

  test("a launcher that is gone: the installation and the canary fail", () => {
    const m = machine(["claude-code"]);
    ok(pregate(m, "setup"), "setup");
    rmSync(m.launcher);
    const out = pregate(m, "doctor", "--verbose");
    expect(out.code).toBe(1);
    expect(out.stdout).toContain(`ERROR: Missing launcher ${m.launcher}; run pregate setup.`);
    // With no launcher the registered command lets the call through, so the canary write is not denied.
    expect(out.stdout).toContain("ERROR: claude-code: canary was not denied in its native dialect (exit 0; stdout: empty; stderr: empty).");
  });

  test("a direct engine hook is not admitted as supervised even when the wrapper canary passes", () => {
    const m = machine(["claude-code"]);
    ok(pregate(m, "setup"), "setup");
    const settings = json(m.settings);
    const hook = settings.hooks.PreToolUse.flatMap((group: { hooks: { command: string }[] }) => group.hooks)
      .find((hook: { command: string }) => hook.command.includes(m.launcher));
    expect(hook).toBeDefined();
    hook.command = `'${join(m.data, pkg.version, "pregate")}' hook pre --harness claude-code`;
    put(m.settings, JSON.stringify(settings));
    const out = pregate(m, "doctor", "--verbose");
    expect(out.code).toBe(1);
    expect(out.stdout).toContain("PREGATE hooks missing or modified (PreToolUse)");
    expect(out.stdout).toContain("WARNING: Hook supervision is not established for every detected harness.");
    expect(out.stdout).toContain("Direct engine hook calls have no launcher crash/timeout protection.");
    expect(out.stdout).toContain("claude-code: canary denied in its native dialect.");
  });
});

describe("uninstall", () => {
  test("restores Orca and ArkGate configs byte for byte, including Codex trust it did not grant", () => {
    const m = machine(ALL);
    const settings = withGroups(read(m.settings)!, join(CONFIGS, "arkgate/.claude/settings.json"));
    const hooks = withGroups(read(m.hooks)!, join(CONFIGS, "arkgate/.codex/hooks.json"));
    put(m.settings, settings);
    put(m.hooks, hooks);
    ok(run(["codex", "trust-all"], m), "trust-all");
    const toml = read(join(m.codex, "config.toml"))!;
    const grok = read(join(m.home, ".grok/config.toml"));
    const gemini = read(join(m.home, ".gemini/config/config.json"));
    const opencode = read(join(m.home, ".config/opencode/opencode.json"));
    ok(pregate(m, "setup"), "setup");
    const diagnosis = ok(pregate(m, "doctor", "--verbose"), "doctor");
    for (const h of ALL) if (h !== "fx") expect(diagnosis.stdout).toContain(`${h}: canary denied in its native dialect.`);
    expect(diagnosis.stdout).toContain("Runtime canary skipped for fx");
    ok(human(m, [m.link, "uninstall", "--yes"]), "uninstall");
    expect(read(m.settings)).toBe(settings);
    expect(read(m.hooks)).toBe(hooks);
    expect(read(join(m.codex, "config.toml"))).toBe(toml);
    expect(read(join(m.home, ".grok/config.toml"))).toBe(grok);
    expect(read(join(m.home, ".gemini/config/config.json"))).toBe(gemini);
    // The plugins key was setup's only change: the user's list comes back, byte for byte.
    expect(read(join(m.home, ".config/opencode/opencode.json"))).toBe(opencode);
    expect(existsSync(join(m.home, ".config/opencode/pregate"))).toBe(false);
    expect(read(`${m.settings}.pregate.bak`)).toBe(settings);
    expect(read(`${m.hooks}.pregate.bak`)).toBe(hooks);
    for (const text of [settings, hooks]) {
      expect(text).toContain("orca");
      expect(text).toContain("ark-mcp.mjs");
    }
    expect(toml).toContain('"/Users/user/Desktop/ARK/v1"');
  });

  test("restores every config to its foreign content, lists moved Codex hooks, and leaves the repos and backups", () => {
    const m = machine(ALL);
    const original = { settings: json(m.settings), hooks: json(m.hooks), toml: read(join(m.codex, "config.toml")) };
    const repo = join(m.home, "repo/.pregate/preset.json");
    put(repo, "{}\n");
    ok(pregate(m, "setup"), "setup");
    // A foreign group added after ours moves up one index when ours goes.
    const later = json(m.hooks);
    later.hooks.Stop.push({ hooks: [{ type: "command", command: "/usr/local/bin/later", timeout: 5 }] });
    put(m.hooks, JSON.stringify(later, null, 2));
    const out = ok(human(m, [m.link, "uninstall", "--yes"]), "uninstall");
    expect(json(m.settings)).toEqual(original.settings);
    expect(json(m.hooks)).toEqual({ hooks: { ...original.hooks.hooks, Stop: [...(original.hooks.hooks.Stop ?? []), later.hooks.Stop.at(-1)] } });
    expect(out.stdout).toContain(`Codex requires approval in /hooks: ${m.hooks}:stop:${(original.hooks.hooks.Stop ?? []).length}:0.`);
    expect(out.stdout).toContain(`${m.settings}.pregate.bak`);
    expect(read(join(m.codex, "config.toml"))).not.toBeNull();
    for (const gone of [m.plugin, m.link, m.data, join(m.state, "codex-trust.json")]) expect(existsSync(gone)).toBe(false);
    expect(read(repo)).toBe("{}\n");
    expect(read(join(m.root, "log"))).toContain("agy plugin uninstall pregate");
  });

  test("--purge also removes the state; a link that is not ours stays", () => {
    const m = machine(["claude-code"]);
    ok(pregate(m, "setup"), "setup");
    mkdirSync(join(m.state, "sessions/s1"), { recursive: true });
    rmSync(m.link);
    put(m.link, "#!/bin/sh\n", 0o755);
    // Without a terminal and without CI, uninstall refuses and changes nothing.
    const refused = pregate(m, "uninstall", "--purge");
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain("human-only command");
    expect(existsSync(m.state)).toBe(true);
    ok(uninstall(m, "--purge"), "uninstall --purge");
    expect(existsSync(m.state)).toBe(false);
    expect(read(m.link)).toBe("#!/bin/sh\n");
    expect(foreign(m, json(m.settings))).toEqual(json(m.settings));
  });
});

describe("update", () => {
  const NEXT = "9.9.9";
  const TAR = `pregate-${NEXT}-${hostTarget()}.tar.gz`;

  // A release of NEXT whose engine logs, when it answers --version and when it runs setup, the version
  // the launcher names at that moment; `gh` serves it from a folder.
  function release(m: Machine, sums?: string): string {
    const dir = join(m.root, "release");
    put(join(dir, "x/pregate"), `#!/bin/sh\nv=$(sed -n 's/^version=//p' '${m.launcher}')\n`
      + `case $1 in --version) echo "warm-up, launcher $v" >> "$LOG"; echo 'pregate ${NEXT}' ;; setup) echo "setup, launcher $v" >> "$LOG"; echo 'setup ${NEXT}' ;; esac\n`, 0o755);
    ok(run(["tar", "-czf", join(dir, TAR), "-C", join(dir, "x"), "pregate"], m), "tar");
    put(join(dir, "SHA256SUMS"), sums ?? `${createHash("sha256").update(readFileSync(join(dir, TAR))).digest("hex")}  ${TAR}\n`);
    return dir;
  }

  test("the engine lands and warms up before the launcher names it; then that engine's setup runs; the old engine stays", () => {
    const m = machine(["claude-code"]);
    ok(pregate(m, "setup"), "setup");
    put(join(m.root, "bin/gh"), ghOf(release(m)), 0o755);
    const out = ok(run([m.link, "update"], m), "update");
    expect(out.stdout).toContain(`Engine ${NEXT} installed at ${join(m.data, NEXT)}; the launcher now uses it.\nsetup ${NEXT}`);
    expect(logOf(m).filter((l) => !l.startsWith("gh "))).toEqual([`warm-up, launcher ${pkg.version}`, `setup, launcher ${NEXT}`]);
    expect(logOf(m).filter((l) => l.startsWith("gh "))[1]).toBe(`gh release download v${NEXT} --repo pedroknigge/pregate --pattern ${TAR} --pattern SHA256SUMS --dir ${logOf(m).find((l) => l.startsWith("gh release download"))!.split("--dir ")[1]}`);
    expect(existsSync(join(m.data, pkg.version, "pregate"))).toBe(true);
  });

  test("--engine installs that engine and leaves the launcher", () => {
    const m = machine(["claude-code"]);
    ok(pregate(m, "setup"), "setup");
    put(join(m.root, "bin/gh"), ghOf(release(m)), 0o755);
    const launcher = read(m.launcher);
    ok(run([m.link, "update", "--engine", `v${NEXT}`], m), "update --engine");
    expect(existsSync(join(m.data, NEXT, "pregate"))).toBe(true);
    expect(read(m.launcher)).toBe(launcher);
    expect(logOf(m).some((l) => l.startsWith("setup"))).toBe(false);
  });

  test("update keeps going when setup only warns that no harness was wired", () => {
    const m = machine([]);
    const first = pregate(m, "setup");
    expect(first.code).toBe(1);
    expect(first.stdout).toContain("WARNING: No Claude Code");
    expect(first.stdout).not.toContain("ERROR:");
    const root = join(m.root, "project");
    mkdirSync(root);
    ok(run([BIN, "init", "--yes", "--preset", "integrity-only"], m, root), "init");
    const lock = join(root, ".pregate/pregate.lock.json");
    put(lock, JSON.stringify({ ...json(lock), engine: "0.0.0" }));
    const out = ok(run([m.link, "update", "--version", pkg.version], m, root), "update");
    expect(out.stdout).toContain("WARNING: No Claude Code");
    expect(out.stdout).toContain("Projects need no step");
    expect(out.stdout).not.toContain("ERROR:");
  });

  test("update stops when setup reports a real error and does not prepare project reviews", () => {
    const m = machine(["claude-code"]);
    put(m.settings, "{");
    const first = pregate(m, "setup");
    expect(first.code).toBe(1);
    expect(first.stdout).toContain("ERROR:");
    const root = join(m.root, "project");
    mkdirSync(root);
    ok(run([BIN, "init", "--yes", "--preset", "integrity-only"], m, root), "init");
    const lock = join(root, ".pregate/pregate.lock.json");
    put(lock, JSON.stringify({ ...json(lock), engine: "0.0.0" }));
    const out = run([m.link, "update", "--version", pkg.version], m, root);
    expect(out.code).toBe(1);
    expect(out.stdout).toContain("ERROR:");
    expect(out.stdout).not.toContain("project reviews prepared");
    expect(out.stdout).not.toContain("Projects need no step");
  });

  // Any engine reads any project's contract, so a global update prepares no review. One review
  // per registered project and worktree took minutes on a machine with many of them.
  test("a global update prepares no project review and changes no project file, inside a project or from anywhere", () => {
    const m = machine(["claude-code"]);
    ok(pregate(m, "setup"), "setup");
    const projects = ["registered a", "registered b"].map((name) => join(m.root, name)) as [string, string];
    for (const root of projects) {
      mkdirSync(root);
      ok(run([BIN, "init", "--yes", "--preset", "integrity-only"], m, root), "init");
      for (const file of ["preset.json", "pregate.lock.json"].map((name) => join(root, ".pregate", name))) {
        const old = JSON.parse(read(file)!); old.engine = "0.0.0";
        put(file, JSON.stringify(old));
      }
    }
    const files = projects.flatMap((root) => ["preset.json", "pregate.lock.json"].map((name) => join(root, ".pregate", name)));
    const before = files.map(read);
    for (const cwd of [projects[0], m.root]) {
      const out = ok(run([m.link, "update", "--version", pkg.version], m, cwd), "update");
      expect(out.stdout).toContain("Projects need no step");
      expect(out.stdout).not.toContain("project reviews prepared");
      expect(out.stdout).not.toContain("Digest:");
      expect(files.map(read)).toEqual(before);
    }
  });

  test("update removes engines no registered project pins and keeps the pinned, previous and new ones", () => {
    const m = machine(["claude-code"]);
    ok(pregate(m, "setup"), "setup");
    for (const v of ["0.0.0", "0.0.1"]) put(join(m.data, v, "pregate"), "#!/bin/sh\n", 0o755);
    const root = join(m.root, "pinned");
    mkdirSync(root);
    ok(run([BIN, "init", "--yes", "--preset", "integrity-only"], m, root), "init");
    const lock = join(root, ".pregate/pregate.lock.json");
    put(lock, JSON.stringify({ ...json(lock), engine: "0.0.1" }));
    put(join(m.root, "bin/gh"), ghOf(release(m)), 0o755);
    const out = ok(run([m.link, "update"], m), "update");
    expect(out.stdout).toContain(`Removed 1 older engines (0.0.0); kept ${["0.0.1", pkg.version, NEXT].sort().join(", ")}.`);
    expect(existsSync(join(m.data, "0.0.0"))).toBe(false);
    for (const v of ["0.0.1", pkg.version, NEXT]) expect(existsSync(join(m.data, v, "pregate"))).toBe(true);
  });

  test("update keeps the engine a worktree pins through repository consent after the consented worktree is removed", () => {
    const m = machine(["claude-code"]);
    ok(pregate(m, "setup"), "setup");
    put(join(m.data, "0.0.1", "pregate"), "#!/bin/sh\n", 0o755);
    const main = join(m.root, "repo main"), agent = join(m.root, "agent wt");
    mkdirSync(main);
    const git = (...args: string[]) => ok(run(["git", "-c", "user.name=W", "-c", "user.email=w@example.com", "-c", "commit.gpgsign=false", ...args], m, main), args[0]!);
    git("init", "-q"); git("commit", "-q", "--allow-empty", "-m", "init"); git("worktree", "add", "-q", "-b", "agent", agent);
    ok(run([BIN, "init", "--yes", "--preset", "integrity-only"], m, agent), "init in the agent worktree");
    put(join(main, ".pregate/pregate.lock.json"), JSON.stringify({ engine: "0.0.1" }));
    git("worktree", "remove", "--force", agent);
    put(join(m.root, "bin/gh"), ghOf(release(m)), 0o755);
    const out = ok(run([m.link, "update"], m), "update");
    expect(out.stdout).not.toContain("0.0.1)");
    expect(existsSync(join(m.data, "0.0.1", "pregate"))).toBe(true);
    expect(out.stdout).toContain("Projects need no step");
  });

  test("a tar that does not match SHA256SUMS installs nothing", () => {
    const m = machine(["claude-code"]);
    ok(pregate(m, "setup"), "setup");
    put(join(m.root, "bin/gh"), ghOf(release(m, `${"0".repeat(64)}  ${TAR}\n`)), 0o755);
    const launcher = read(m.launcher);
    const out = run([m.link, "update"], m);
    expect(out.code).toBe(1);
    expect(out.stdout).toBe(`SHA-256 of ${TAR} differs from SHA256SUMS; nothing installed.\n`);
    expect(existsSync(join(m.data, NEXT))).toBe(false);
    expect(read(m.launcher)).toBe(launcher);
  });

  test("an invalid version is refused before anything is downloaded", () => {
    const m = machine(["claude-code"]);
    ok(pregate(m, "setup"), "setup");
    const out = run([m.link, "update", "--version", "main"], m);
    expect(out.code).toBe(1);
    expect(out.stdout).toContain("Invalid version: main");
    expect(readdirSync(m.data).sort()).toEqual([pkg.version, "bin"].sort());
  });
});

// gh serving one folder: `release view` names NEXT, `release download` copies the patterns to --dir.
test("doctor queries effective project Codex trust without writing hooks or granting trust", () => {
  const m = machine(["codex"]);
  const project = join(m.root, "project"), below = join(project, "src/nested");
  mkdirSync(below, { recursive: true });
  const approved = { ...m, env: { ...m.env, CI: "1", PREGATE_UNATTENDED_APPROVAL: "1" } };
  ok(run(["git", "init", "-q"], m, project), "git init");
  ok(run([BIN, "init", "--yes"], approved, project), "init");
  engineAt(join(m.data, pkg.version, "pregate"));
  ok(run([BIN, "project", "launcher", "--yes"], approved, project), "launcher");
  ok(run([BIN, "project", "hooks", "--harness", "codex", "--yes"], approved, project), "project hooks");
  const config = join(m.codex, "config.toml"), hooks = join(project, ".codex/hooks.json");
  const inspect = (extra: Record<string, string> = {}) => {
    const before = [read(config), read(m.hooks), read(hooks)];
    const result = run([BIN, "doctor", "--verbose"], { ...m, env: { ...m.env, ...extra } }, below);
    expect([read(config), read(m.hooks), read(hooks)]).toEqual(before);
    return result.stdout;
  };
  expect(inspect()).toContain("Codex project hooks: 0/5 enabled and trusted; 0 discovered");
  put(config, `${read(config)}\n[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n`);
  expect(inspect()).toContain("Codex project hooks: 0/5 enabled and trusted; 5 discovered");
  ok(run(["codex", "trust-all", below], m), "human hook review");
  expect(inspect()).toContain("Codex project hooks: 5/5 enabled and trusted");
  expect(inspect({ CODEX_FAKE_DISABLED_EVENT: "SubagentStop" })).toContain("Codex project hooks: 4/5 enabled and trusted");
  expect(inspect({ CODEX_FAKE_HOOKS_OFF: "1" })).toContain("Codex project hooks are disabled by the effective configuration");
  expect(inspect({ CODEX_FAKE_DIE_ON: "config/read" })).toContain("Codex project hook review could not be verified");
  const changed = json(hooks);
  changed.hooks.PreToolUse[0].hooks[0].timeout = 119;
  put(hooks, JSON.stringify(changed));
  expect(inspect()).toContain("PREGATE project hooks are missing, modified or written for another platform");
});

function ghOf(dir: string): string {
  return `#!/bin/sh\necho "gh $*" >> "$LOG"\ncase "$1 $2" in\n"release view") echo 'v9.9.9' ;;\n`
    + `"release download") prev=; for a; do [ "$prev" = --dir ] && out=$a; prev=$a; done\n`
    + `  prev=; for a; do [ "$prev" = --pattern ] && cp '${dir}'/"$a" "$out/"; prev=$a; done ;;\n*) exit 1 ;;\nesac\n`;
}

function logOf(m: Machine): string[] {
  return (read(join(m.root, "log")) ?? "").trim().split("\n");
}

// The ArkGate groups, appended, so the Orca entries stay at the indexes Codex already trusted.
function withGroups(base: string, extraPath: string): string {
  const a = JSON.parse(base) as Json;
  const extra = JSON.parse(readFileSync(extraPath, "utf8")) as Json;
  a.hooks ??= {};
  for (const [event, groups] of Object.entries(extra.hooks as Record<string, unknown[]>)) {
    a.hooks[event] = [...(a.hooks[event] ?? []), ...groups];
  }
  return `${JSON.stringify(a, null, 2)}\n`;
}
