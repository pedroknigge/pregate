import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENGINE_VERSION, REDIRECT } from "../src/gate.ts";
import { disable, disableProject, enable, gatherRecords } from "../src/consent.ts";
import { H } from "../src/state.ts";
import type { HarnessId } from "../src/types.ts";
import { DATA as FIXTURE_DATA, HOOK_COMMAND } from "./fixtures/hook-command.ts";
import { removeTree } from "./remove-tree.ts";

// The launcher and the registered command (MULTI-HARNESS §6.2, MH-15, MH-19, MH-22), run by the
// shells that run them for real: the launcher under sh (bash 3.2 on macOS), dash and bash; the
// registered command, literal, under those and `zsh -c` (Cursor runs hooks with $SHELL). The engines
// are scripts that act out the protocol; the payloads and hook environments are the captured ones.
// Every spawn gets its whole environment from here, under one temporary folder.

setDefaultTimeout(30_000);

const LAUNCHER = readFileSync(join(import.meta.dir, "../assets/launcher.sh"), "utf8");
const PAYLOADS = join(import.meta.dir, "payloads");
const TMP = realpathSync(mkdtempSync(join(tmpdir(), "pregate-launcher-")));
const SCRATCH = join(TMP, "tmp");
const VERSION = "0.2.0";
const PINNED = "0.3.0-rc.1";
const BASE = {
  HOME: join(TMP, "home"), TMPDIR: SCRATCH, PATH: "/usr/bin:/bin",
  XDG_DATA_HOME: join(TMP, "data"), XDG_STATE_HOME: join(TMP, "state"),
  CODEX_HOME: join(TMP, "codex"), GROK_HOME: join(TMP, "grok"),
};
mkdirSync(BASE.HOME);
mkdirSync(SCRATCH);
if (Bun.spawnSync(["git", "init", "-q", TMP]).exitCode !== 0) throw new Error("fixture git init failed");

const shell = (name: string): string => {
  const p = Bun.which(name);
  if (p === null) throw new Error(`${name} is required by the launcher e2e`);
  return p;
};
const SHELLS = ["sh", "dash", "bash"].map(shell);
const COMMAND_SHELLS = [...SHELLS, shell("zsh")];

afterAll(() => removeTree(TMP));

type Env = Record<string, string>;
interface Out { code: number | null; stdout: string; stderr: string; ms: number }

function run(cmd: string[], stdin: string, env: Env = {}, cwd = TMP): Out {
  const t = performance.now();
  // A launcher or command that never ends would otherwise block the test runner itself.
  const p = Bun.spawnSync(cmd, { cwd, env: { ...BASE, ...env }, stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe", timeout: 20_000 });
  return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString(), ms: performance.now() - t };
}

async function runAsync(cmd: string[], stdin: string, env: Env, during: (pid: number) => Promise<void> = async () => {}, cwd = TMP): Promise<Out> {
  const t = performance.now();
  const p = Bun.spawn(cmd, { cwd, env: { ...BASE, ...env }, stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe" });
  await during(p.pid);
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout, stderr, ms: performance.now() - t };
}

// ── Installations ──────────────────────────────────────────────────────────────────────

// An engine records what it got next to itself: stdin, argv and PATH. It runs with the caller's
// PATH, which some tests empty, so it names its commands absolutely.
const RECORD = `/bin/cat >"$0.stdin"; printf '%s\\n' "$*" >"$0.args"; printf '%s' "$PATH" >"$0.path"`;
const HANG = `echo $$ >"$0.pid"; exec /bin/sleep 60`;
const redirect = (v: string): string => `printf '%s\\n' '${v}'; /bin/cat; exit ${REDIRECT}`;

interface Install { data: string; launcher: string; engine: (v: string) => string }

let installs = 0;
// <data>/bin/pregate as setup writes it, and an engine per version: a script body, or null for an
// empty file with the exec bit (a truncated copy).
function install(engines: Record<string, string | null>): Install {
  const data = join(TMP, `install-${installs++}`, "data");
  mkdirSync(join(data, "bin"), { recursive: true });
  enable(TMP, data);
  enable(REPO, data);
  enable(CLOSED, data);
  const launcher = join(data, "bin/pregate");
  writeFileSync(launcher, LAUNCHER.replace("@ENGINE_VERSION@", VERSION), { mode: 0o755 });
  const engine = (v: string): string => join(data, v, "pregate");
  for (const [v, body] of Object.entries(engines)) {
    mkdirSync(join(data, v));
    writeFileSync(engine(v), body === null ? "" : `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  return { data, launcher, engine };
}

const PROJECT_LAUNCHER = readFileSync(join(import.meta.dir, "../assets/project-launcher.sh"), "utf8");
const recorded = (i: Install, v: string, what: "stdin" | "args" | "path" | "tiers"): string => readFileSync(`${i.engine(v)}.${what}`, "utf8");

// ── Captured payloads and environments ─────────────────────────────────────────────────

const payload = (rel: string): string => readFileSync(join(PAYLOADS, rel), "utf8");
// KEY=VALUE lines of a captured hook environment.
const capturedEnv = (h: string): Env => Object.fromEntries(readFileSync(join(PAYLOADS, h, "hook-env-pre-tool-use.txt"), "utf8")
  .split("\n").filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

interface Harness { flag: HarnessId; env: Env; pre: string; stop: string; start: string | null }
// Cursor and Grok run Claude Code's registration (MH-04): only their environment tells them apart.
const HARNESSES: Record<HarnessId, Harness> = {
  "claude-code": { flag: "claude-code", env: {}, pre: "pre-write.json", stop: "stop.json", start: "session-start.json" },
  cursor: { flag: "claude-code", env: capturedEnv("cursor"), pre: "cursor/pre-write-create.json", stop: "cursor/stop.json", start: "cursor/session-start.json" },
  grok: { flag: "claude-code", env: capturedEnv("grok"), pre: "grok/pre-write.json", stop: "grok/stop.json", start: "grok/session-start.json" },
  codex: { flag: "codex", env: {}, pre: "codex/pre-apply-patch-add-update.json", stop: "codex/stop.json", start: "codex/session-start.json" },
  agy: { flag: "agy", env: {}, pre: "agy/pre-write_to_file.json", stop: "agy/stop.json", start: null },
  opencode: { flag: "opencode", env: {}, pre: "opencode/pre-write.json", stop: "opencode/stop.json", start: "opencode/session-start.json" },
  fx: { flag: "fx", env: {}, pre: "fx/pre-write.json", stop: "fx/stop.json", start: "fx/session-start.json" },
};

const hook = (sh: string, i: Install, event: string, h: Harness): string[] => [sh, i.launcher, "hook", event, "--harness", h.flag];

// ── What the harness reads ─────────────────────────────────────────────────────────────

// An engine failure passes by default: exit 0, stdout empty, one stderr line that says the call was
// not checked. Returns the line.
function notedPre(o: Out): string {
  expect(o.code).toBe(0);
  expect(o.stdout).toBe("");
  expect(o.stderr).toMatch(/^PREGATE NOTE engine-failure: [^\n]+\. This call was not checked\. Not blocked\.\n$/);
  return o.stderr.slice(0, -1);
}
const noted = (why: string): string => `PREGATE NOTE engine-failure: ${why}. This call was not checked. Not blocked.`;

// MH-15: where the preset says "uncertainty": "closed", Pre fails closed alike in the six harnesses:
// exit 2, stdout empty, one stderr line of at most 256 characters. Returns the line.
function deniedPre(o: Out): string {
  expect(o.code).toBe(2);
  expect(o.stdout).toBe("");
  expect(o.stderr).toMatch(/^PREGATE could not evaluate: [^\n]+\n$/);
  expect(o.stderr.length).toBeLessThanOrEqual(257);
  return o.stderr.slice(0, -1);
}
// agy 1.5.25 fails open on exit 2. A closed preset still denies, on stdout, at exit 0.
function deniedAgyPre(o: Out): string {
  expect(o.code, o.stdout + o.stderr).toBe(0);
  expect(o.stderr).toBe("");
  const body = JSON.parse(o.stdout) as { decision: string; reason: string };
  expect(body.decision).toBe("deny");
  expect(Object.keys(body).sort()).toEqual(["decision", "reason"]);
  return body.reason;
}
const evaluate = (why: string): string => `PREGATE could not evaluate: ${why}; report it to the user`;

// The engine was SIGKILLed: once the orphan is reaped, its pid is gone.
async function killed(i: Install): Promise<boolean> {
  const pid = Number(readFileSync(`${i.engine(VERSION)}.pid`, "utf8"));
  for (let t = 0; t < 100; t++) {
    if (reaped(pid)) return true;
    await Bun.sleep(10);
  }
  return false;
}

function reaped(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

function neutral(o: Out): void {
  expect(o).toMatchObject({ code: 0, stdout: "", stderr: "" });
}

// ── The launcher ───────────────────────────────────────────────────────────────────────

test("the redirect protocol in the launcher is the one gate.ts states", () => {
  expect(LAUNCHER).toContain(`grep -Eqx '${ENGINE_VERSION.source.slice(1, -1)}'`);
  expect(LAUNCHER).toContain(`if [ $rc = ${REDIRECT} ]`);
});

// Each test installs once and runs every shell: macOS scans a new executable on its first run.
const pre = (sh: string, i: Install, env: Env = {}, h = HARNESSES.codex, cwd = TMP): Out => run(hook(sh, i, "pre", h), payload(h.pre), { ...h.env, ...env }, cwd);
// One engine failure, both ways: the enabled project passes with the note, the closed one denies.
// Under scheduler contention the fake engine may miss the deadline before its checkpoint printf
// runs, and the launcher reports exactly what the engine emitted. Every attempt must carry the
// base reason; one attempt in three must carry the full detail on each side.
function failedPre(sh: string, i: Install, why: string, env: Env = {}, h = HARNESSES.codex): void {
  const cut = why.indexOf("; ");
  const base = cut > 0 ? why.slice(0, cut) : why;
  let open = false, closed = false;
  for (let attempt = 0; attempt < 3 && !(open && closed); attempt++) {
    const o = notedPre(pre(sh, i, env, h));
    expect(o).toContain(base);
    open = open || o === noted(why);
    const d = deniedPre(pre(sh, i, env, h, CLOSED));
    expect(d).toContain(`PREGATE could not evaluate: ${base}`);
    closed = closed || d === evaluate(why);
  }
  expect(open).toBe(true);
  expect(closed).toBe(true);
}
const NOT_INSTALLED = `engine ${VERSION} is not installed; reinstall PREGATE`;

test("claude exit 0 with invalid JSON does not forward it", () => {
  const truncated = install({ [VERSION]: `/bin/cat >/dev/null; printf '{'; exit 0` });
  const interleaved = install({ [VERSION]: `/bin/cat >/dev/null; printf '%s\n' 'PREGATE-CHECKPOINT input' '{"a":1}'; exit 0` });
  const whole = install({ [VERSION]: `/bin/cat >/dev/null; printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"n"}}'; exit 0` });
  for (const sh of SHELLS) {
    for (const bad of [truncated, interleaved]) {
      const open = pre(sh, bad, {}, HARNESSES["claude-code"]);
      expect(open.code, open.stdout + open.stderr).toBe(0);
      expect(open.stdout).toBe("");
      expect(open.stderr).toContain("the engine printed invalid JSON");
      expect(open.stderr).toContain("Not blocked.");
      const closed = pre(sh, bad, {}, HARNESSES["claude-code"], CLOSED);
      expect(closed.code, closed.stdout + closed.stderr).toBe(2);
      expect(closed.stdout).toBe("");
      expect(closed.stderr).toContain("the engine printed invalid JSON");
      expect(closed.stderr).not.toContain("Not blocked.");
    }
    expect(pre(sh, whole, {}, HARNESSES["claude-code"])).toMatchObject({
      code: 0,
      stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"n"}}\n',
      stderr: "",
    });
  }
});

test("the engine's exit 0 and 2 pass through byte for byte", () => {
  const allow = install({ [VERSION]: `/bin/cat >/dev/null; printf '{"additionalContext":"w"}'; printf 'note' >&2; exit 0` });
  const deny = install({ [VERSION]: `/bin/cat >/dev/null; printf '{"decision":"deny"}\\n'; printf 'PREGATE DENY x\\nmore\\n' >&2; exit 2` });
  for (const sh of SHELLS) {
    expect(pre(sh, allow)).toMatchObject({ code: 0, stdout: '{"additionalContext":"w"}', stderr: "note" });
    expect(pre(sh, deny)).toMatchObject({ code: 2, stdout: '{"decision":"deny"}\n', stderr: "PREGATE DENY x\nmore\n" });
  }
});

test("shared import rule diagnostics are internal and identify a failed engine's active rule set", () => {
  const markers = "printf 'PREGATE-CHECKPOINT dependency-review\\nPREGATE-IMPORT-REVIEW rules=architecture/dependencies/layers\\nPREGATE-IMPORT-REVIEW completed=12.3ms\\n' >&2; ";
  const allow = install({ [VERSION]: markers + "exit 0" });
  const denied = install({ [VERSION]: markers + "exit 2" });
  const failed = install({ [VERSION]: markers + "exit 1" });
  for (const sh of SHELLS) {
    neutral(pre(sh, allow));
    failedPre(sh, denied, "the engine denied without a reason");
    failedPre(sh, failed, "the engine failed (exit 1); last engine checkpoint: dependency-review; shared import review: architecture/dependencies/layers (12.3 ms)");
  }
});

test("progress on fd 5 leaves an allowed call's stderr empty and still names a failed engine's checkpoint", () => {
  const markers = "[ \"$PREGATE_PROGRESS_FD\" = 5 ] || exit 7; printf 'PREGATE-CHECKPOINT dependency-review\\nPREGATE-IMPORT-REVIEW rules=architecture/dependencies/layers\\nPREGATE-IMPORT-REVIEW completed=12.3ms\\n' >&5; ";
  const allow = install({ [VERSION]: markers + "exit 0" });
  const denied = install({ [VERSION]: markers + "printf 'PREGATE DENY x\\n' >&2; exit 2" });
  const failed = install({ [VERSION]: markers + "exit 1" });
  for (const sh of SHELLS) {
    neutral(pre(sh, allow));
    expect(pre(sh, denied)).toMatchObject({ code: 2, stderr: "PREGATE DENY x\n" });
    failedPre(sh, failed, "the engine failed (exit 1); last engine checkpoint: dependency-review; shared import review: architecture/dependencies/layers (12.3 ms)");
  }
});

test("the engine gets the payload intact, the arguments and the caller's PATH", () => {
  const i = install({ [VERSION]: RECORD });
  const big = JSON.parse(payload(HARNESSES.cursor.pre)) as { tool_input: { content: string } };
  big.tool_input.content = "export const a = 1;\n".repeat(25_000);
  const raw = JSON.stringify(big);
  for (const sh of SHELLS) {
    neutral(run(hook(sh, i, "pre", HARNESSES.cursor), raw, { ...HARNESSES.cursor.env, PATH: "/opt/homebrew/bin:/usr/bin:/bin" }));
    expect(recorded(i, VERSION, "stdin")).toBe(raw);
    expect(recorded(i, VERSION, "args")).toBe("hook pre --harness claude-code\n");
    expect(recorded(i, VERSION, "path")).toBe("/opt/homebrew/bin:/usr/bin:/bin");
  }
});

test("a missing, empty, failing or killed engine passes Pre with a note, and denies it where uncertainty is closed, also with PATH empty", () => {
  const [absent, empty, fails, killed9] = [install({}), install({ [VERSION]: null }), install({ [VERSION]: "exit 1" }), install({ [VERSION]: "kill -s KILL $$" })];
  for (const sh of SHELLS) {
    failedPre(sh, absent, NOT_INSTALLED);
    failedPre(sh, empty, NOT_INSTALLED, { PATH: "" });
    failedPre(sh, fails, "the engine failed (exit 1)", { PATH: "" });
    failedPre(sh, killed9, "the engine failed (exit 137)");
  }
});

test("an exit 2 without a reason on stderr is an engine failure: a note by default, a deny with a reason where uncertainty is closed (Codex would run the tool)", () => {
  const silent = install({ [VERSION]: `printf '{"decision":"deny","reason":"x"}'; exit 2` });
  const blank = install({ [VERSION]: "printf ' \\n\\t' >&2; exit 2" });
  const marker = install({ [VERSION]: "printf 'PREGATE-CHECKPOINT rules\\n' >&2; exit 2" });
  for (const sh of SHELLS) {
    for (const i of [silent, blank, marker]) failedPre(sh, i, "the engine denied without a reason");
  }
});

test("exit 3 runs the pinned engine once, on the same stdin and arguments", () => {
  const i = install({ [VERSION]: `printf 'ignored' >&2; ${redirect(PINNED)}`, [PINNED]: `${RECORD}; printf 'pinned'; exit 0` });
  for (const sh of SHELLS) {
    expect(run(hook(sh, i, "pre", HARNESSES.agy), payload(HARNESSES.agy.pre), { PATH: "/usr/local/bin:/usr/bin" }))
      .toMatchObject({ code: 0, stdout: "pinned", stderr: "" });
    expect(recorded(i, PINNED, "stdin")).toBe(payload(HARNESSES.agy.pre));
    expect(recorded(i, PINNED, "args")).toBe("hook pre --harness agy\n");
    expect(recorded(i, PINNED, "path")).toBe("/usr/local/bin:/usr/bin");
  }
});

test("only the launcher's own engine gets the compiler tier settings, and this Bun knows their names", () => {
  const names = ["BUN_JSC_thresholdForFTLOptimizeAfterWarmUp", "BUN_JSC_thresholdForOMGOptimizeAfterWarmUp"];
  const tiers = `printf '%s' "$${names[0]} $${names[1]}" >"$0.tiers"`;
  const i = install({ [VERSION]: `${tiers}; ${redirect(PINNED)}`, [PINNED]: `${tiers}; exit 0` });
  for (const sh of SHELLS) {
    neutral(run(hook(sh, i, "pre", HARNESSES.agy), payload(HARNESSES.agy.pre)));
    const values = recorded(i, VERSION, "tiers").split(" ");
    expect(values.every((value) => Number(value) > 0)).toBe(true);
    expect(recorded(i, PINNED, "tiers")).toBe(" ");
    const env = { ...process.env, [names[0]!]: values[0], [names[1]!]: values[1] };
    const bun = Bun.spawnSync([process.execPath, "-e", "0"], { env, stderr: "pipe" });
    expect(bun.exitCode, bun.stderr.toString()).toBe(0);
  }
});

test("the engine does not get the variables that change every Bun program", () => {
  const names = ["BUN_OPTIONS", "BUN_INSPECT", "BUN_INSPECT_CONNECT_TO"], env = Object.fromEntries(names.map((name) => [name, "--inspect"]));
  const root = join(TMP, "bun-variables"), seen = join(root, "seen");
  const body = `printf '%s' "ran:${names.map((name) => `\${${name}-}`).join("")}" >"${seen}"; exit 0`;
  const i = install({ [VERSION]: body }), own = join(root, ".pregate/bin/pregate"), engine = join(root, ".pregate/engine", VERSION);
  mkdirSync(join(root, ".pregate/bin"), { recursive: true }); mkdirSync(engine, { recursive: true });
  writeFileSync(own, PROJECT_LAUNCHER, { mode: 0o755 });
  writeFileSync(join(engine, "pregate"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  writeFileSync(join(root, ".pregate/pregate.lock.json"), JSON.stringify({ engine: VERSION }));
  for (const sh of SHELLS) for (const launcher of [i.launcher, own]) for (const args of [["--version"], ["hook", "session-start", "--harness", "claude-code"]]) {
    rmSync(seen, { force: true });
    run([sh, launcher, ...args], payload("session-start.json"), env, root);
    expect(readFileSync(seen, "utf8"), `${launcher} ${args[0]}`).toBe("ran:");
  }
});

test("a pinned engine that hangs is an engine failure also when the session started above the project, in a folder with no consent", () => {
  // The session's folder is outside every consenting root; the engine found the nested project and
  // redirected to the engine its lock pins. A redirect is the launcher's evidence of a project.
  const outside = join(tmpdir(), `pregate-launcher-outside-${process.pid}`);
  mkdirSync(outside, { recursive: true });
  try {
    const hung = install({ [VERSION]: redirect(PINNED), [PINNED]: HANG });
    const aimed = JSON.parse(payload(HARNESSES["claude-code"].pre)) as { cwd: string; tool_input: { file_path: string } };
    aimed.cwd = REPO;
    aimed.tool_input.file_path = REPO;
    const out = run(hook(SHELLS[0]!, hung, "pre", HARNESSES["claude-code"]), JSON.stringify(aimed), {}, outside);
    expect(notedPre(out)).toContain("timed out after 5 s");
    // The launcher reads the preset above the session's folder: one that says closed keeps the deny.
    mkdirSync(join(outside, ".pregate"));
    writeFileSync(join(outside, ".pregate/preset.json"), '{"uncertainty": "closed"}');
    expect(deniedPre(run(hook(SHELLS[0]!, hung, "pre", HARNESSES["claude-code"]), JSON.stringify(aimed), {}, outside))).toContain("timed out after 5 s");
    rmSync(join(outside, ".pregate/preset.json"));
    // Without a redirect nothing names a project, and a session outside every root stays silent.
    const alone = install({ [VERSION]: "exit 7" });
    expect(run(hook(SHELLS[0]!, alone, "pre", HARNESSES["claude-code"]), payload(HARNESSES["claude-code"].pre), {}, outside)).toMatchObject({ code: 0, stdout: "", stderr: "" });
  } finally {
    removeTree(outside);
  }
});

test("an edit of a file in an enabled project reaches the engine from a session in a folder with no consent", () => {
  const outside = join(tmpdir(), `pregate-launcher-file-${process.pid}`);
  mkdirSync(outside, { recursive: true });
  try {
    const aimed = JSON.parse(payload(HARNESSES["claude-code"].pre)) as { cwd: string; tool_input: { file_path: string } };
    aimed.cwd = outside;
    // Only the edited file names the project. Neither it nor its folder needs to exist yet.
    for (const sh of SHELLS) for (const path of [join(REPO, "new.ts"), join(REPO, "new/deep/x.ts")]) {
      const i = install({ [VERSION]: RECORD });
      aimed.tool_input.file_path = path;
      expect(run(hook(sh, i, "pre", HARNESSES["claude-code"]), JSON.stringify(aimed), {}, outside)).toMatchObject({ code: 0, stdout: "" });
      expect(recorded(i, VERSION, "stdin")).toBe(JSON.stringify(aimed));
    }
    const other = install({ [VERSION]: RECORD });
    aimed.tool_input.file_path = join(outside, "new/x.ts");
    run(hook(SHELLS[0]!, other, "pre", HARNESSES["claude-code"]), JSON.stringify(aimed), {}, outside);
    expect(existsSync(`${other.engine(VERSION)}.stdin`)).toBe(false);
  } finally {
    removeTree(outside);
  }
});

test("exit 3 to a missing engine, to an invalid version or twice is an engine failure: a note, or a deny where uncertainty is closed", () => {
  const absent = install({ [VERSION]: redirect(PINNED) });
  const empty = install({ [VERSION]: redirect(PINNED), [PINNED]: null });
  const twice = install({ [VERSION]: redirect(PINNED), [PINNED]: redirect(VERSION) });
  // The engine answers what <engine>.v holds. Each invalid answer would name a directory; the last
  // one, an installed engine that allows.
  const answers = install({ [VERSION]: `/bin/cat "$0.v"; /bin/cat; exit ${REDIRECT}`, [PINNED]: "exit 0" });
  const answer = (v: string): Install => {
    writeFileSync(`${answers.engine(VERSION)}.v`, `${v}\n`);
    return answers;
  };
  for (const sh of SHELLS) {
    const why = `engine ${PINNED} is not installed: run \`pregate update --engine ${PINNED}\``;
    failedPre(sh, absent, why);
    failedPre(sh, empty, why);
    failedPre(sh, twice, `engine ${PINNED} redirected again (exit 3)`);
    neutral(pre(sh, answer(PINNED)));
    for (const v of ["", "0.3", "v0.3.0", "0.3.0-", "0.3.0 ", `${VERSION}/../${PINNED}`]) {
      failedPre(sh, answer(v), "the engine named no valid version to run (exit 3)");
    }
    // A valid version of any length still fits Grok's 256 characters in the deny.
    const long = answer(`1.2.3-${"a".repeat(300)}`);
    expect(notedPre(pre(sh, long))).toStartWith("PREGATE NOTE engine-failure: engine 1.2.3-aaa");
    expect(deniedPre(pre(sh, long, {}, HARNESSES.codex, CLOSED))).toStartWith("PREGATE could not evaluate: engine 1.2.3-aaa");
  }
});

test("Pre redirect replays large multiline Unicode input exactly; a missing replay is an engine failure", () => {
  const i = install({ [VERSION]: redirect(PINNED), [PINNED]: `${RECORD}; exit 0` });
  const missing = install({ [VERSION]: `printf '%s\\n' '${PINNED}'; exit ${REDIRECT}`, [PINNED]: "exit 0" });
  const raw = JSON.stringify({ text: "á\n😀".repeat(300_000) }, null, 2) + "\n";
  for (const sh of SHELLS) {
    neutral(run(hook(sh, i, "pre", HARNESSES.agy), raw));
    expect(recorded(i, PINNED, "stdin")).toBe(raw);
    failedPre(sh, missing, "the engine returned no valid input to replay");
  }
});

test("Pre's deadline holds when a hung engine never reads a large stdin", () => {
  const i = install({ [VERSION]: HANG });
  const raw = JSON.stringify({ content: "x".repeat(2_000_000) });
  const out = run(hook(SHELLS[0]!, i, "pre", HARNESSES.codex), raw, { PATH: "" });
  expect(notedPre(out)).toContain("timed out after 5 s");
  expect(out.ms).toBeLessThan(6_000);
  const closed = run(hook(SHELLS[0]!, i, "pre", HARNESSES.codex), raw, { PATH: "" }, CLOSED);
  expect(deniedPre(closed)).toContain("timed out after 5 s");
  expect(closed.ms).toBeLessThan(6_000);
});

test("every event passes a missing engine with the note; where uncertainty is closed, Stop and SessionStart fail closed only in Claude Code; Cursor and Grok are told by their environment", () => {
  const i = install({});
  const reason = `PREGATE could not verify this turn: ${NOT_INSTALLED}; report it to the user`;
  for (const sh of SHELLS) {
    for (const h of Object.values(HARNESSES)) {
      expect(notedPre(pre(sh, i, {}, h))).toBe(noted(NOT_INSTALLED));
      expect(notedPre(run(hook(sh, i, "stop", h), payload(h.stop), h.env))).toBe(noted(NOT_INSTALLED));
      if (h.start !== null) expect(notedPre(run(hook(sh, i, "session-start", h), payload(h.start), h.env))).toBe(noted(NOT_INSTALLED));
    }
    expect(notedPre(run(hook(sh, i, "stop", HARNESSES["claude-code"]), payload("stop-reentry.json")))).toBe(noted(NOT_INSTALLED));
    for (const [id, h] of Object.entries(HARNESSES)) {
      const closedPre = pre(sh, i, {}, h, CLOSED);
      expect(h.flag === "agy" ? deniedAgyPre(closedPre) : deniedPre(closedPre)).toBe(evaluate(NOT_INSTALLED));
      const stop = run(hook(sh, i, "stop", h), payload(h.stop), h.env, CLOSED);
      const start = h.start === null ? null : run(hook(sh, i, "session-start", h), payload(h.start), h.env, CLOSED);
      if (id !== "claude-code") {
        neutral(stop);
        if (start !== null) neutral(start);
        continue;
      }
      expect(stop).toMatchObject({ code: 2, stdout: `${JSON.stringify({ decision: "block", reason })}\n`, stderr: `${reason}\n` });
      expect(start).toMatchObject({ code: 0, stderr: "" });
      expect(JSON.parse(start!.stdout)).toEqual({ systemMessage: `PREGATE could not prepare this session: engine ${VERSION} is not installed. Reinstall PREGATE.` });
    }
    // On re-entry the turn is let end, and the human is told.
    const again = run(hook(sh, i, "stop", HARNESSES["claude-code"]), payload("stop-reentry.json"), {}, CLOSED);
    expect(again).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(again.stdout)).toEqual({ systemMessage: `PREGATE could not verify this turn: engine ${VERSION} is not installed. Reinstall PREGATE.` });
  }
});

test("hook auto, and no arguments, read the event from a Claude Code payload", () => {
  const i = install({});
  const recording = install({ [VERSION]: RECORD });
  for (const sh of SHELLS) {
    for (const args of [[], ["hook", "auto"]]) {
      // Each event has its own failure output only where uncertainty is closed: that tells them apart.
      expect(deniedPre(run([sh, i.launcher, ...args], payload("pre-write.json"), {}, CLOSED))).toBe(evaluate(NOT_INSTALLED));
      expect(JSON.parse(run([sh, i.launcher, ...args], payload("stop.json"), {}, CLOSED).stdout)).toHaveProperty("decision", "block");
      expect(JSON.parse(run([sh, i.launcher, ...args], payload("session-start.json"), {}, CLOSED).stdout)).toHaveProperty("systemMessage");
      for (const name of ["pre-write.json", "stop.json", "session-start.json"]) {
        expect(notedPre(run([sh, i.launcher, ...args], payload(name)))).toBe(noted(NOT_INSTALLED));
      }
    }
    neutral(run([sh, recording.launcher], payload("stop.json")));
    expect(recorded(recording, VERSION, "args")).toBe("hook auto\n");
  }
});

test("no arguments and no input print a hint instead of a hook decision, with or without consent", () => {
  const i = install({ [VERSION]: RECORD });
  const hint = "pregate: no command. Run pregate in a terminal for the guide, or pregate --help.\n";
  for (const consent of [true, false]) {
    if (!consent) rmSync(join(i.data, "consent"), { recursive: true });
    for (const sh of SHELLS) for (const input of ["", " \n"]) {
      expect(run([sh, i.launcher], input)).toMatchObject({ code: 0, stdout: "", stderr: hint });
      expect(existsSync(`${i.engine(VERSION)}.args`)).toBe(false);
    }
  }
  // A UTF-8 locale counts U+00A0 (and undecodable bytes) as blank; the launcher must not.
  mkdirSync(join(i.data, "consent"), { recursive: true });
  writeFileSync(join(i.data, "consent", "r.json"), "{}");
  for (const sh of SHELLS) {
    expect(run([sh, i.launcher], "\u00a0", { LC_ALL: "en_US.UTF-8" }).stderr).toBe("");
    expect(recorded(i, VERSION, "args")).toBe("hook auto\n");
    rmSync(`${i.engine(VERSION)}.args`);
  }
});

test("without consent only SessionStart reaches the engine, for its dormant notice", () => {
  const i = install({ [VERSION]: `${RECORD}; printf '{"note":"dormant"}'` });
  rmSync(join(i.data, "consent"), { recursive: true });
  for (const sh of SHELLS) {
    neutral(run(hook(sh, i, "pre", HARNESSES["claude-code"]), payload("pre-write.json")));
    neutral(run(hook(sh, i, "stop", HARNESSES["claude-code"]), payload("stop.json")));
    expect(existsSync(`${i.engine(VERSION)}.args`)).toBe(false);
    const start = run(hook(sh, i, "session-start", HARNESSES["claude-code"]), payload("session-start.json"));
    expect(start).toMatchObject({ code: 0, stdout: '{"note":"dormant"}', stderr: "" });
    expect(recorded(i, VERSION, "args")).toBe("hook session-start --harness claude-code\n");
    rmSync(`${i.engine(VERSION)}.args`);
  }
  const broken = install({ [VERSION]: "exit 1" });
  rmSync(join(broken.data, "consent"), { recursive: true });
  for (const sh of SHELLS) neutral(run(hook(sh, broken, "session-start", HARNESSES["claude-code"]), payload("session-start.json")));
});

test("no arguments on a human terminal opens the guide without reading a hook payload", () => {
  const python = Bun.which("python3");
  if (python === null) throw new Error("python3 is required for the terminal entry canary");
  const i = install({ [VERSION]: `printf '%s\\n' "$*" >"$0.args"; printf 'guide-started\\n'` });
  const script = `import os, pty, subprocess, sys
master, slave = pty.openpty()
try:
    child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave)
    child.wait(timeout=5)
    sys.exit(child.returncode)
finally:
    os.close(master)
    os.close(slave)
`;
  for (const sh of SHELLS) {
    neutral(run([python, "-c", script, sh, i.launcher], ""));
    expect(recorded(i, VERSION, "args")).toBe("guide\n");
  }
  rmSync(join(i.data, "consent"), { recursive: true });
  rmSync(`${i.engine(VERSION)}.args`);
  neutral(run([python, "-c", script, SHELLS[0]!, i.launcher], "", { CI: "1", PREGATE_UNATTENDED_APPROVAL: "1" }));
  expect(existsSync(`${i.engine(VERSION)}.args`)).toBe(false);
});

test("SIGTERM from the harness kills the engine and still answers with a reason: the note, or the deny where uncertainty is closed", async () => {
  const i = install({ [VERSION]: HANG });
  for (const sh of SHELLS) for (const cwd of [TMP, CLOSED]) {
    rmSync(`${i.engine(VERSION)}.pid`, { force: true });
    let at = 0;
    const o = await runAsync(hook(sh, i, "pre", HARNESSES.codex), payload(HARNESSES.codex.pre), {}, async (pid) => {
      while (!existsSync(`${i.engine(VERSION)}.pid`)) await Bun.sleep(5);
      at = performance.now();
      process.kill(pid, "SIGTERM");
    }, cwd);
    if (cwd === CLOSED) expect(deniedPre(o)).toBe(evaluate("the harness cancelled it"));
    else expect(notedPre(o)).toBe(noted("the harness cancelled it"));
    expect(performance.now() - at).toBeLessThan(500);
    expect(await killed(i)).toBe(true);
  }
});

// §4.0 measured +0.8–6.7 ms (O12); the bound only catches a launcher that waits on something.
test("supervision costs a few ms over running the engine directly", () => {
  const i = install({ [VERSION]: "/bin/cat >/dev/null" });
  const ms = (cmd: string[]): number => {
    const o = run(cmd, payload(HARNESSES.codex.pre));
    neutral(o);
    return o.ms;
  };
  for (const sh of SHELLS) {
    // Match adjacent runs and alternate their order, as in the compiled-engine control. The
    // budget scales with the machine the run got: a busy runner raises both sides, and the
    // guarantee is that supervision stays cheap relative to the engine it wraps.
    const direct = [i.engine(VERSION), "hook", "pre", "--harness", "codex"];
    const supervised = hook(sh, i, "pre", HARNESSES.codex);
    const pairs = Array.from({ length: 15 }, (_, n) => {
      if (n % 2 === 0) {
        const base = ms(direct);
        return [base, ms(supervised)] as const;
      }
      const wrapped = ms(supervised);
      return [ms(direct), wrapped] as const;
    });
    const median = (xs: number[]): number => xs.sort((a, b) => a - b)[xs.length >> 1]!;
    // The minimum of fifteen alternating samples is the run the scheduler let through untouched:
    // it isolates the structural cost (the launcher's own shell, tr and awk processes) from
    // transient contention, which can inflate a median for minutes. That cost measures ~23 ms
    // on macOS; the budget leaves room for it and still fails a launcher doing real work.
    const floor = (xs: number[]): number => Math.min(...xs);
    const base = floor(pairs.map(([d]) => d));
    expect(floor(pairs.map(([, s]) => s)) - base).toBeLessThan(Math.max(60, base * 2));
  }
});

// One deadline for the three shells at once, in an enabled project and in a closed one; PATH empty proves the launcher finds its own sleep.
test("a hung engine is cut at 5 s and killed, under every shell and with PATH empty", async () => {
  const outs = await Promise.all(SHELLS.flatMap((sh) => [TMP, CLOSED].map(async (cwd) => {
    const i = install({ [VERSION]: "printf 'PREGATE-CHECKPOINT dependency-review\\n' >&2; " + HANG });
    return { sh, i, cwd, o: await runAsync(hook(sh, i, "pre", HARNESSES.grok), payload(HARNESSES.grok.pre), { ...HARNESSES.grok.env, PATH: "" }, undefined, cwd) };
  })));
  for (const { sh, i, cwd, o } of outs) {
    const why = "the engine timed out after 5 s; last engine checkpoint: dependency-review";
    const cut = why.indexOf("; ");
    const base = why.slice(0, cut);
    // Under scheduler contention the fake engine may not reach its checkpoint printf before the
    // deadline, and the launcher reports exactly what the engine emitted. Every attempt must end
    // in the 5 s cut with the base reason; one attempt per shell and side must carry the detail.
    const read = cwd === CLOSED ? deniedPre : notedPre;
    const full = cwd === CLOSED ? evaluate(why) : noted(why);
    let detailed = read(o) === full;
    expect(read(o)).toContain(base);
    for (let attempt = 0; attempt < 3 && !detailed; attempt++) {
      const again = await runAsync(hook(sh, i, "pre", HARNESSES.grok), payload(HARNESSES.grok.pre), { ...HARNESSES.grok.env, PATH: "" }, undefined, cwd);
      expect(again.ms).toBeGreaterThan(4_900);
      expect(again.ms).toBeLessThan(7_000);
      expect(read(again)).toContain(base);
      detailed = read(again) === full;
    }
    expect(detailed).toBe(true);
    expect(o.ms).toBeGreaterThan(4_900);
    expect(o.ms).toBeLessThan(7_000);
    expect(await killed(i)).toBe(true);
  }
}, 120_000);

test("the CLI through the PATH symlink runs the engine unsupervised, and never as an empty script", () => {
  const link = join(TMP, "bin-on-path", "pregate");
  mkdirSync(join(TMP, "bin-on-path"));
  const via = (i: Install): string => {
    rmSync(link, { force: true });
    symlinkSync(i.launcher, link);
    return link;
  };
  const i = install({ [VERSION]: `${RECORD}; printf 'usage'; exit 1` });
  expect(run([via(i), "check", "--staged"], "")).toMatchObject({ code: 1, stdout: "usage", stderr: "" });
  expect(recorded(i, VERSION, "args")).toBe("check --staged\n");
  for (const engines of [{}, { [VERSION]: null }] as Record<string, null>[]) {
    expect(run([via(install(engines)), "check", "--staged"], "")).toMatchObject({
      code: 1, stdout: "", stderr: `PREGATE: engine ${VERSION} is not installed; reinstall PREGATE\n`,
    });
  }
});

// ── The registered command (MH-22) ─────────────────────────────────────────────────────

const MISSING = `${evaluate("its launcher is missing")}\n`;
// A repo with a preset, a directory below it, and one outside every repo.
const REPO = join(TMP, "repo");
const BELOW = join(REPO, "src/deep");
const OUTSIDE = join(TMP, "outside");
mkdirSync(join(REPO, ".pregate"), { recursive: true });
writeFileSync(join(REPO, ".pregate/preset.json"), "{}");
mkdirSync(BELOW, { recursive: true });
mkdirSync(OUTSIDE);
// The same shape, with a preset that says "uncertainty": "closed": the only place a failure denies.
const CLOSED = join(TMP, "closed");
const CLOSED_BELOW = join(CLOSED, "src/deep");
mkdirSync(join(CLOSED, ".pregate"), { recursive: true });
writeFileSync(join(CLOSED, ".pregate/preset.json"), '{"uncertainty": "closed"}');
mkdirSync(CLOSED_BELOW, { recursive: true });
for (const root of [REPO, OUTSIDE, CLOSED]) if (Bun.spawnSync(["git", "init", "-q", root]).exitCode !== 0) throw new Error("fixture git init failed");

// The command setup registers for this installation: the frozen text with its <DATA>.
const command = (i: Install, sub: string, h: string): string => HOOK_COMMAND[`${sub} ${h}`]!.replaceAll(FIXTURE_DATA, i.data);
// agy's payload, with workspacePaths as `paths` writes it (undefined: no such key).
const agy = (paths: string | undefined): string => {
  const p = payload(HARNESSES.agy.pre);
  const key = /"workspacePaths":\[[^\]]*\]/;
  expect(p).toMatch(key);
  return paths === undefined ? p.replace(key, '"noWorkspacePaths":[]') : p.replace(key, `"workspacePaths":${paths}`);
};

test("the fixture holds the registered commands", () => {
  expect(Object.keys(HOOK_COMMAND).sort()).toEqual([
    "post-invocation agy", "pre agy", "pre claude-code", "pre codex", "session-start agy", "session-start claude-code", "session-start codex", "stop agy", "stop claude-code", "stop codex",
  ]);
});

test("with the launcher present, every command execs it with its event and harness, stdin intact", () => {
  const i = install({ [VERSION]: RECORD });
  for (const sh of COMMAND_SHELLS) {
    for (const key of Object.keys(HOOK_COMMAND)) {
      const [sub, h] = key.split(" ") as [string, string];
      const raw = h === "agy" ? payload(HARNESSES.agy.pre) : payload(HARNESSES.codex.pre);
      neutral(run([sh, "-c", command(i, sub, h)], raw, {}, BELOW));
      expect(recorded(i, VERSION, "args")).toBe(`hook ${sub} --harness ${h}\n`);
      expect(recorded(i, VERSION, "stdin")).toBe(raw);
    }
  }
});

test.each(COMMAND_SHELLS)("with the launcher missing, empty or not executable, Pre passes in an enabled project and denies only where the preset says closed under %s", (sh) => {
  const absent = install({});
  rmSync(absent.launcher);
  const empty = install({});
  writeFileSync(empty.launcher, "");
  const plain = install({ [VERSION]: "exit 0" });
  chmodSync(plain.launcher, 0o644);
  for (const i of [absent, empty, plain]) {
    for (const h of ["claude-code", "codex"]) {
      const call = (cwd: string, env: Env = {}): Out => run([sh, "-c", command(i, "pre", h)], payload(HARNESSES.codex.pre), env, cwd);
      // An enabled project with no "closed" in its preset: the call passes, and nothing is said.
      neutral(call(BELOW));
      neutral(call(REPO));
      neutral(call(OUTSIDE, { CLAUDE_PROJECT_DIR: `${REPO}/` }));
      expect(call(CLOSED_BELOW)).toMatchObject({ code: 2, stdout: "", stderr: MISSING });
      expect(call(CLOSED)).toMatchObject({ code: 2, stdout: "", stderr: MISSING });
      neutral(call(OUTSIDE));
      expect(call(OUTSIDE, { CLAUDE_PROJECT_DIR: `${CLOSED}/` }).stderr).toBe(MISSING);
      expect(call(OUTSIDE, { CURSOR_PROJECT_DIR: CLOSED_BELOW }).stderr).toBe(MISSING);
      expect(call(OUTSIDE, { GROK_WORKSPACE_ROOT: `${CLOSED}/` }).stderr).toBe(MISSING);
      // A relative directory is not a candidate, and the walk up ends.
      const relative = call(OUTSIDE, { CLAUDE_PROJECT_DIR: "closed", CURSOR_PROJECT_DIR: "." });
      neutral(relative);
      expect(relative.ms).toBeLessThan(1_000);
      for (const sub of ["stop", "session-start"]) neutral(run([sh, "-c", command(i, sub, h)], payload(HARNESSES.codex.stop), {}, CLOSED_BELOW));
    }
    // agy: the plugin folder is the cwd and there is no project variable; only workspacePaths[0] counts.
    const call = (raw: string): Out => run([sh, "-c", command(i, "pre", "agy")], raw, {}, OUTSIDE);
    const closedAgy = call(agy(JSON.stringify([CLOSED_BELOW, OUTSIDE])));
    expect(deniedAgyPre(closedAgy)).toBe("PREGATE could not evaluate: its launcher is missing; report it to the user");
    neutral(call(agy(JSON.stringify([BELOW, OUTSIDE]))));
    neutral(call(agy(JSON.stringify([OUTSIDE, CLOSED]))));
    neutral(call(agy(undefined)));
    // Named but unreadable by sed: an escaped path, or none.
    neutral(call(agy(JSON.stringify([`${OUTSIDE}/a"b`]))));
    neutral(call(agy("[]")));
    neutral(run([sh, "-c", command(i, "stop", "agy")], payload(HARNESSES.agy.stop), {}, CLOSED_BELOW));
    neutral(run([sh, "-c", command(i, "post-invocation", "agy")], payload(HARNESSES.agy.stop), {}, CLOSED_BELOW));
  }
});

test("a missing, crashing, or slow engine stays silent outside an enforced directory", () => {
  const slow = `echo started >"$0.started"; exec /bin/sleep 30`;
  const started = (i: Install): boolean => existsSync(`${i.engine(VERSION)}.started`);
  const never = install({ [VERSION]: slow });
  for (const sh of SHELLS) {
    const out = run(hook(sh, never, "pre", HARNESSES["claude-code"]), payload(HARNESSES["claude-code"].pre), {}, OUTSIDE);
    neutral(out);
    expect(out.ms).toBeLessThan(2_000);
    expect(started(never)).toBe(false);
  }
  const missing = install({});
  const missingOut = run(hook(SHELLS[0]!, missing, "pre", HARNESSES["claude-code"]), payload("pre-write.json"), {}, OUTSIDE);
  neutral(missingOut);
  expect(missingOut.ms).toBeLessThan(2_000);
  const off = install({ [VERSION]: slow });
  disable(REPO, off.data);
  const disabledOut = run(hook(SHELLS[0]!, off, "pre", HARNESSES["claude-code"]), payload("pre-write.json"), {}, REPO);
  neutral(disabledOut);
  expect(disabledOut.ms).toBeLessThan(2_000);
  expect(started(off)).toBe(false);
  const project = install({ [VERSION]: slow });
  disableProject(REPO, project.data);
  const projectOut = run(hook(SHELLS[0]!, project, "pre", HARNESSES["claude-code"]), payload("pre-write.json"), {}, REPO);
  neutral(projectOut);
  expect(projectOut.ms).toBeLessThan(2_000);
  expect(started(project)).toBe(false);
  const absent = install({});
  rmSync(absent.launcher);
  disable(REPO, absent.data);
  neutral(run([SHELLS[0]!, "-c", command(absent, "pre", "claude-code")], "{}", {}, REPO));
  disableProject(TMP, absent.data);
  neutral(run([SHELLS[0]!, "-c", command(absent, "pre", "codex")], "{}", {}, TMP));
});

// Last: whatever ran before, a deadline and a cancellation included, cleaned up after itself.
test("standalone consent passes a broken engine with the note and a missing registered launcher in silence; with uncertainty closed it blocks both", () => {
  const standalone = realpathSync(mkdtempSync(join(tmpdir(), "pregate-standalone-launcher-")));
  inScratch(standalone, () => {
    const broken = install({ [VERSION]: "exit 1" });
    const gone = install({});
    rmSync(gone.launcher);
    for (const i of [broken, gone]) enable(standalone, i.data);
    const raw = JSON.stringify({ ...JSON.parse(payload("pre-write.json")), cwd: standalone });
    const engine = (sh: string): Out => run([sh, broken.launcher, "hook", "pre", "--harness", "claude-code"], raw, { CLAUDE_PROJECT_DIR: standalone }, standalone);
    const registered = (sh: string): Out => run([sh, "-c", command(gone, "pre", "codex")], raw, { CLAUDE_PROJECT_DIR: standalone }, standalone);
    for (const sh of SHELLS) expect(notedPre(engine(sh))).toBe(noted("the engine failed (exit 1)"));
    for (const sh of COMMAND_SHELLS) neutral(registered(sh));
    mkdirSync(join(standalone, ".pregate"));
    writeFileSync(join(standalone, ".pregate/preset.json"), '{"uncertainty": "closed"}');
    for (const sh of SHELLS) deniedPre(engine(sh));
    for (const sh of COMMAND_SHELLS) deniedPre(registered(sh));
  });
});

function inScratch(dir: string, use: () => void): void {
  try {
    use();
  } finally {
    removeTree(dir);
  }
}

test("an unavailable Git identity cannot bypass failure protection for a consenting root", () => {
  const broken = install({ [VERSION]: "exit 1" });
  const unavailable = { GIT_CONFIG_COUNT: "invalid" };
  // The note is said only for a consenting root; the closed root keeps its deny.
  for (const sh of SHELLS) {
    notedPre(pre(sh, broken, unavailable));
    deniedPre(pre(sh, broken, unavailable, HARNESSES.codex, CLOSED));
  }
  rmSync(broken.launcher);
  for (const sh of COMMAND_SHELLS) deniedPre(run([sh, "-c", command(broken, "pre", "codex")], "{}", unavailable, CLOSED));
});

test("the launcher leaves no temporary directory behind", async () => {
  const [passes, fails] = [install({ [VERSION]: "exit 0" }), install({ [VERSION]: "exit 1" })];
  for (const sh of SHELLS) {
    neutral(pre(sh, passes));
    notedPre(pre(sh, fails));
    deniedPre(pre(sh, fails, {}, HARNESSES.codex, CLOSED));
  }
  const own = [passes, fails].map((i) => join(i.data, "run"));
  const leftovers = () => [SCRATCH, ...own].flatMap((dir) => readdirSync(dir)).filter((name) => name !== "xcrun_db"); // /usr/bin/git creates this macOS cache.
  for (let t = 0; t < 100 && leftovers().length > 0; t++) await Bun.sleep(10);
  expect(leftovers()).toEqual([]);
});

// What the engine does after a clean answer (main.ts, settle), by a double.
const SETTLED = 'rm -f "${PREGATE_SCRATCH}trace"; for f in out err; do [ -s "$PREGATE_SCRATCH$f" ] || rm -f "$PREGATE_SCRATCH$f"; done;';

test("an answer that the engine checked passes as it is, and a deny without a reason is still a failure", () => {
  const silent = install({ [VERSION]: `/bin/cat >/dev/null; ${SETTLED} exit 0` });
  const advice = install({ [VERSION]: `/bin/cat >/dev/null; printf '{"additionalContext":"w"}'; printf 'note' >&2; ${SETTLED} exit 0` });
  const deny = install({ [VERSION]: `/bin/cat >/dev/null; printf 'PREGATE DENY x\\nmore\\n' >&2; ${SETTLED} exit 2` });
  const mute = install({ [VERSION]: `/bin/cat >/dev/null; ${SETTLED} exit 2` });
  const crash = install({ [VERSION]: `/bin/cat >/dev/null; ${SETTLED} exit 1` });
  for (const sh of SHELLS) {
    neutral(pre(sh, silent));
    expect(pre(sh, advice)).toMatchObject({ code: 0, stdout: '{"additionalContext":"w"}', stderr: "note" });
    expect(pre(sh, deny)).toMatchObject({ code: 2, stdout: "", stderr: "PREGATE DENY x\nmore\n" });
    failedPre(sh, mute, "the engine denied without a reason");
    failedPre(sh, crash, "the engine failed (exit 1)");
  }
  const elsewhere = join(TMP, "..");
  for (const sh of SHELLS) {
    for (const event of ["stop", "session-start"]) neutral(run(hook(sh, silent, event, HARNESSES.codex), payload(HARNESSES.codex.stop)));
    neutral(run(hook(sh, silent, "pre", HARNESSES.codex), JSON.stringify({ hook_event_name: "PreToolUse", cwd: elsewhere, tool_input: { file_path: join(TMP, "x.ts") } }), {}, elsewhere));
  }
  for (const i of [silent, advice, deny, mute, crash]) expect(readdirSync(join(i.data, "run"))).toEqual([]);
});

test("files that a killed launcher left under the same process number are not read, and a folder that cannot be written is not needed", () => {
  const i = install({ [VERSION]: `/bin/cat >"$0.stdin"; case $PREGATE_SCRATCH in */run/*) echo own ;; *) echo other ;; esac >"$0.where"; echo 'PREGATE DENY x' >&2; exit 2` });
  const where = (): string => readFileSync(`${i.engine(VERSION)}.where`, "utf8").trim();
  const dir = join(i.data, "run"), text = payload(HARNESSES.codex.pre);
  const answered = (o: Out): void => { expect(o).toMatchObject({ code: 2, stdout: "", stderr: "PREGATE DENY x\n" }); expect(recorded(i, VERSION, "stdin")).toBe(text); };
  mkdirSync(dir);
  for (const sh of SHELLS) {
    answered(pre(sh, i));
    expect(where()).toBe("own");
    // `exec` keeps the process number, so the launcher finds the names of its predecessor taken.
    for (const left of ["out", "in", "trace", "err"]) {
      answered(run([sh, "-c", `echo stale >"$0/$$.${left}"; exec "$@"`, dir, ...hook(sh, i, "pre", HARNESSES.codex)], text));
      // On Linux the name has a random part too, so it is never taken.
      expect(where(), left).toBe(process.platform === "linux" ? "own" : "other");
      for (const name of readdirSync(dir)) rmSync(join(dir, name));
    }
    chmodSync(dir, 0o500);
    try {
      answered(pre(sh, i));
      if (process.getuid!() !== 0) expect(where()).toBe("other");
    } finally { chmodSync(dir, 0o700); }
  }
  expect(readdirSync(SCRATCH).filter((name) => name.startsWith("pregate."))).toEqual([]);
});

test("a folder that takes a name but no data is not used, so the denial is not lost", () => {
  const i = install({ [VERSION]: `/bin/cat >/dev/null; case $PREGATE_SCRATCH in */run/*) exit 1 ;; esac; echo 'PREGATE DENY x' >&2; exit 2` });
  const text = readFileSync(i.launcher, "utf8"), write = `printf '%s' "$block"`;
  expect(text.split(write)).toHaveLength(2);
  writeFileSync(i.launcher, text.replace(write, "false"));   // what a full disk answers
  for (const sh of SHELLS) expect(pre(sh, i)).toMatchObject({ code: 2, stdout: "", stderr: "PREGATE DENY x\n" });
  expect(readdirSync(join(i.data, "run"))).toEqual([]);
});

test("an engine that completed its answer just before the deadline is not cut, and one that never ends is", async () => {
  const deny = `/bin/cat >/dev/null; echo 'PREGATE DENY x' >&2; ${SETTLED}`;
  const slow = install({ [VERSION]: `${deny} /bin/sleep 1.5; exit 2` }), stuck = install({ [VERSION]: `${deny} exec /bin/sleep 60` });
  for (const i of [slow, stuck]) {
    const text = readFileSync(i.launcher, "utf8"), limit = "*) arm 5 ;;";
    expect(text.split(limit)).toHaveLength(2);
    writeFileSync(i.launcher, text.replace(limit, "*) arm 1 ;;"));
  }
  for (const sh of SHELLS) {
    expect(pre(sh, slow)).toMatchObject({ code: 2, stdout: "", stderr: "PREGATE DENY x\n" });
    const cut = pre(sh, stuck);
    expect(notedPre(cut)).toBe(noted("the engine timed out after 2 s"));
    expect(cut.ms).toBeLessThan(5_000);
  }
}, 60_000);

test("D28: a cloned committed preset remains inert with a broken or missing launcher", () => {
  const parent = join(TMP, "clone-source");
  const clone = join(TMP, "inert-clone");
  mkdirSync(join(parent, ".pregate"), { recursive: true });
  writeFileSync(join(parent, ".pregate/preset.json"), "{}\n");
  const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=Consent", "-c", "user.email=consent@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: parent });
  expect(git("init", "-q").exitCode).toBe(0);
  expect(git("add", ".").exitCode).toBe(0);
  expect(git("commit", "-qm", "preset").exitCode).toBe(0);
  expect(git("clone", "-q", parent, clone).exitCode).toBe(0);
  const broken = install({});
  for (const sh of COMMAND_SHELLS) neutral(run(hook(sh, broken, "pre", HARNESSES.codex), payload(HARNESSES.codex.pre), {}, clone));
  rmSync(broken.launcher);
  for (const sh of COMMAND_SHELLS) for (const h of ["claude-code", "codex"]) neutral(run([sh, "-c", command(broken, "pre", h)], "{}", {}, clone));
  const empty = install({ [VERSION]: "exit 1" });
  rmSync(join(empty.data, "consent"), { recursive: true });
  neutral(pre(SHELLS[0]!, empty));
});

// An engine of this release asks with a line on fd 5, and an older one that the lock pins with a signal.
const ASK = "echo PREGATE-DEADLINE >&5", ASK_OLD = 'kill -s USR2 "$PREGATE_LAUNCHER_PID"';
const asking = (then: string): [Install, Install] => [
  install({ [VERSION]: `[ -z "$PREGATE_LAUNCHER_PID" ] || exit 9; ${ASK}; ${then}` }),
  install({ [VERSION]: redirect(PINNED), [PINNED]: `cat >/dev/null; ${ASK_OLD}; ${then}` }),
];

for (const age of [0, 1] as const) test(`an engine of ${["this", "an older"][age]} release that asks for more time gets it, and the request is no engine failure`, () => {
  const i = asking("/bin/sleep 6; exit 0")[age];
  for (const sh of SHELLS) {
    const out = pre(sh, i);
    neutral(out);
    expect(out.ms).toBeGreaterThan(5_000);
    expect(out.ms).toBeLessThan(10_000);
  }
});

test("an engine that asks for more time and ends at once keeps its answer", () => {
  const i = asking('echo "PREGATE DENY fake" >&2; exit 2')[0];
  for (const sh of SHELLS) {
    const lost = Array.from({ length: 20 }, () => pre(sh, i)).filter((out) => out.code !== 2 || !out.stderr.includes("PREGATE DENY fake"));
    expect(lost.map((out) => out.stderr), sh).toEqual([]);
  }
});

// ── The cost of a "no", and what must stay protected (#193) ────────────────────────────

const gitIn = (dir: string, ...args: string[]): void => {
  const p = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
};
const review = (data: string, root: string, size = 0): void => {
  mkdirSync(join(data, "proposals"), { recursive: true });
  const file = join(data, "proposals", `${H(root)}.json`);
  writeFileSync(file, `${JSON.stringify({ root, lockText: "" }).slice(0, -1)},`);
  if (size > 0) truncateSync(file, size);
};
// Consent and reviews of projects that have nothing to do with the call.
const strangers = (data: string, consents: number, reviews: number): void => {
  mkdirSync(join(data, "consent"), { recursive: true });
  for (let i = 0; i < consents; i++) writeFileSync(join(data, "consent", `${H(`other-${i}`)}.json`), `${JSON.stringify({ root: `/other/p${i}`, common: `/other/p${i}/.git` })}\n`);
  for (let i = 0; i < reviews; i++) review(data, `/other/p${i}`, 1_000_000);
};

test("the two shell launchers share one consent lookup", () => {
  const block = (text: string): string => text.slice(text.indexOf("# Whether a review waits"), text.indexOf("  settled=$settled$1$nl"));
  expect(block(LAUNCHER).length).toBeGreaterThan(1000);
  expect(block(PROJECT_LAUNCHER)).toBe(block(LAUNCHER));
});

test("a directory nobody enabled pays the same with 500 reviews of other projects as with none", () => {
  const none = install({}), many = install({});
  for (const [i, reviews] of [[none, 0], [many, 500]] as const) {
    rmSync(join(i.data, "consent"), { recursive: true });
    strangers(i.data, 300, reviews);
  }
  const main = join(TMP, "cost/main"), linked = join(TMP, "cost/linked"), plain = join(TMP, "cost/main/a/b");
  mkdirSync(plain, { recursive: true });
  gitIn(main, "init", "-q"); gitIn(main, "commit", "-q", "--allow-empty", "-m", "x"); gitIn(main, "worktree", "add", "-q", linked);
  const median = (xs: number[]): number => xs.sort((a, b) => a - b)[xs.length >> 1]!;
  for (const sh of SHELLS) {
    for (const cwd of [main, linked, plain]) {
      const input = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s", cwd, tool_name: "Write", tool_input: { file_path: join(cwd, "x.txt"), content: "x" } });
      const cost = (i: Install): number => {
        const o = run([sh, i.launcher, "hook", "pre", "--harness", "claude-code"], input, {}, cwd);
        expect(o).toMatchObject({ code: 0, stdout: "", stderr: "" });
        return o.ms;
      };
      // Interleaved, so machine load reaches both sides. Reading the reviews costs seconds.
      const samples = Array.from({ length: 7 }, () => ({ none: cost(none), many: cost(many) }));
      const extra = median(samples.map((s) => s.many - s.none));
      console.log(JSON.stringify({ neverEnabled: { sh, cwd: cwd.slice(TMP.length), noneMs: median(samples.map((s) => s.none)), manyMs: median(samples.map((s) => s.many)) } }));
      expect(extra, `${sh} ${cwd}`).toBeLessThan(50);
    }
  }
}, 120_000);

test("among many records an enabled project keeps its failure protection: root, subdirectory, worktree, quoted path and pending review", () => {
  const closed = (dir: string): string => {
    mkdirSync(join(dir, ".pregate"), { recursive: true });
    mkdirSync(join(dir, "src/deep"), { recursive: true });
    writeFileSync(join(dir, ".pregate/preset.json"), JSON.stringify({ uncertainty: "closed" }));
    writeFileSync(join(dir, "src/deep/kept.ts"), "export {};\n");
    gitIn(dir, "init", "-q"); gitIn(dir, "add", "-A"); gitIn(dir, "commit", "-q", "-m", "x");
    return dir;
  };
  const area = join(TMP, "protect");
  const main = closed(join(area, "main")), quoted = closed(join(area, 'quo"ted')), pending = closed(join(area, "pending"));
  const off = closed(join(area, "off")), offProject = closed(join(area, "off-project")), never = closed(join(area, "never"));
  const linked = join(area, "linked"), offLinked = join(area, "off-linked"), neverLinked = join(area, "never-linked");
  gitIn(main, "worktree", "add", "-q", linked); gitIn(offProject, "worktree", "add", "-q", offLinked); gitIn(never, "worktree", "add", "-q", neverLinked);
  const i = install({}), reached = install({ [VERSION]: "echo 'PREGATE DENY reached' >&2; exit 2" });
  strangers(i.data, 40, 3); strangers(reached.data, 40, 3);
  enable(main, i.data); enable(quoted, i.data); enable(main, reached.data);
  enable(off, i.data); disable(off, i.data);
  enable(offProject, i.data); disableProject(offProject, i.data);
  review(i.data, pending);
  // A folder of an enabled project with a record of its own, and a disabled project whose review waits.
  const apart = join(main, "src/deep");
  disable(apart, reached.data);
  const waits = closed(join(area, "waits"));
  disableProject(waits, reached.data); review(reached.data, waits);
  const outside = join(TMP, "..");
  // With a file for each record, and with all of them in one file.
  for (const together of [false, true]) for (const sh of SHELLS) {
    if (together) for (const { data } of [i, reached]) gather(data);
    const call = (cwd: string, file: string, on = i): Out => run([sh, on.launcher, "hook", "pre", "--harness", "claude-code"],
      JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s", cwd, tool_name: "Write", tool_input: { file_path: file, content: "x" } }), {}, cwd);
    for (const root of [main, quoted, linked, pending]) {
      for (const cwd of [root, join(root, "src/deep")]) expect(deniedPre(call(cwd, join(cwd, "x.ts"))), `${sh} ${cwd}`).toContain("is not installed");
    }
    // A session elsewhere that writes into the enabled project.
    expect(call(realpathSync(outside), join(main, "src/new/x.ts"), reached), sh).toMatchObject({ code: 2, stdout: "", stderr: "PREGATE DENY reached\n" });
    expect(call(join(main, "src"), join(main, "src/x.ts"), reached), sh).toMatchObject({ code: 2 });
    expect(call(apart, join(apart, "x.ts"), reached), sh).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(call(waits, join(waits, "x.ts"), reached), sh).toMatchObject({ code: 2 });
    for (const root of [off, offProject, offLinked, never, neverLinked]) {
      for (const cwd of [root, join(root, "src/deep")]) expect(call(cwd, join(cwd, "x.ts")), `${sh} ${cwd}`).toMatchObject({ code: 0, stdout: "", stderr: "" });
    }
  }
}, 120_000);

// The consent directory has been quiet, and a session starts.
function gather(data: string): void {
  const quiet = Date.now() / 1000 - 60;
  utimesSync(join(data, "consent"), quiet, quiet);
  gatherRecords(data);
  expect(statSync(join(data, "consent.list")).mtimeMs).toBeGreaterThan(statSync(join(data, "consent")).mtimeMs);
}

test("a gathered file of other records does not hide an enabled project, nor does a line break in its path", () => {
  const i = install({ [VERSION]: "echo 'PREGATE DENY reached' >&2; exit 2" }), folder = join(i.data, "consent"), list = join(i.data, "consent.list");
  const known = join(TMP, "restored"), broken = join(TMP, "line\nbreak");
  for (const root of [known, broken]) { mkdirSync(root); gitIn(root, "init", "-q"); enable(root, i.data); }
  for (let n = 0; n < 6; n++) writeFileSync(join(folder, `${H(`restored-${n}`)}.json`), `${JSON.stringify({ root: `/other/${n}`, common: `/other/${n}` })}\n`);
  const denies = (cwd: string, what: string): void => {
    for (const sh of SHELLS) expect(run([sh, i.launcher, "hook", "pre", "--harness", "codex"], JSON.stringify({ hook_event_name: "PreToolUse", cwd }), {}, cwd), `${sh} ${what}`).toMatchObject({ code: 2, stderr: "PREGATE DENY reached\n" });
  };
  gather(i.data);
  denies(known, "gathered"); denies(broken, "line break");
  // A list from before the project was enabled, and a folder with an older time: a backup or a clock that went back.
  writeFileSync(list, `${JSON.stringify({ root: "/other/0", common: "/other/0" })}\n`);
  const now = Date.now() / 1000;
  utimesSync(list, now, now); utimesSync(folder, now - 3_600, now - 3_600);
  denies(known, "older folder");
  // The folder of a copy without times: every file is new.
  utimesSync(folder, now - 5, now - 5); utimesSync(join(i.data, "consent.since"), now, now);
  denies(known, "copy");
  // A backup with the times of its list, copied over the records of today.
  writeFileSync(join(i.data, "consent.since"), "1\n"); utimesSync(join(i.data, "consent.since"), now - 6, now - 6);
  denies(known, "backup");
  // The engine makes the list again, and its write fails: a file here can have 1 KB at most, as on a full disk.
  for (let n = 6; n < 40; n++) writeFileSync(join(folder, `${H(`restored-${n}`)}.json`), `${JSON.stringify({ root: `/other/${n}`, common: `/other/${n}` })}\n`);
  utimesSync(folder, now - 60, now - 60); utimesSync(list, now - 59, now - 59); utimesSync(join(i.data, "consent.since"), now - 61, now - 61);
  const remake = `import { gatherRecords } from ${JSON.stringify(join(import.meta.dir, "../src/consent.ts"))}; gatherRecords(${JSON.stringify(i.data)});`;
  expect(Bun.spawnSync(["/bin/sh", "-c", 'ulimit -f 1; exec "$0" -e "$1"', process.execPath, remake], { stdout: "ignore", stderr: "ignore" }).exitCode).not.toBe(0);
  expect(readFileSync(join(i.data, "consent.since"), "utf8")).toBe(`${readdirSync(folder).length}\n`);
  denies(known, "failed write");
}, 60_000);

test("hundreds of recorded projects below one checkout do not use the time of the call", () => {
  const top = join(TMP, "above"), i = install({ [VERSION]: "echo 'PREGATE DENY reached' >&2; exit 2" });
  mkdirSync(top); gitIn(top, "init", "-q"); enable(top, i.data);
  for (let n = 0; n < 800; n++) writeFileSync(join(i.data, "consent", `${H(`below-${n}`)}.json`), `${JSON.stringify({ root: `${top}/below-\u00f1-${n}`, common: `${top}/below-\u00f1-${n}/.git` })}\n`);
  for (const together of [false, true]) {
    if (together) gather(i.data);
    for (const sh of SHELLS) {
      const o = run([sh, i.launcher, "hook", "pre", "--harness", "codex"], JSON.stringify({ hook_event_name: "PreToolUse", cwd: top }), { LANG: "en_US.UTF-8" }, top);
      expect(o, `${sh} ${together}`).toMatchObject({ code: 2, stdout: "", stderr: "PREGATE DENY reached\n" });
      expect(o.ms, `${sh} ${together}`).toBeLessThan(2_500);
    }
  }
}, 60_000);

test("the records in one file answer alone, and a record that changes later counts at once", () => {
  const repo = (name: string): string => { const dir = join(TMP, "gathered", name); mkdirSync(dir, { recursive: true }); gitIn(dir, "init", "-q"); return dir; };
  const on = repo("on"), later = repo("later"), i = install({ [VERSION]: "echo 'PREGATE DENY reached' >&2; exit 2" });
  strangers(i.data, 60, 0);
  const call = (sh: string, cwd: string): number | null => run([sh, i.launcher, "hook", "pre", "--harness", "codex"], JSON.stringify({ hook_event_name: "PreToolUse", cwd }), {}, cwd).code;
  for (const sh of SHELLS) {
    enable(on, i.data); disable(later, i.data); gather(i.data);
    const files = readdirSync(join(i.data, "consent")).map((name) => join(i.data, "consent", name));
    // The records themselves cannot be read: only the gathered file can answer.
    for (const file of files) chmodSync(file, 0);
    try { if (process.getuid!() !== 0) expect([call(sh, on), call(sh, later)], sh).toEqual([2, 0]); }
    finally { for (const file of files) chmodSync(file, 0o600); }
    enable(later, i.data); disable(on, i.data);
    expect([call(sh, on), call(sh, later)], sh).toEqual([0, 2]);
  }
});
