import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { canonical, STDIN_TIMEOUT } from "./disk.ts";
import { enabled } from "./consent.ts";
import { pendingRoot } from "./proposal.ts";
import { blank, ENGINE_VERSION, NO_COMMAND } from "./product.ts";
import { eventOf } from "./harness/claude.ts";
import { enabledWire, hookJsonObject, isObject, parse } from "./harness/wire.ts";
import { nativePreAllow } from "./harness/cursor.ts";
import { HARNESSES, profile } from "./harness/profile.ts";
import type { Decision, Emission, HarnessId } from "./types.ts";
import { ENGINE_FILE } from "./platform.ts";
import { VERSIONS } from "./versions.ts";
import { progressOutput } from "./progress.ts";
import { uncertaintyAllows } from "./uncertainty.ts";

interface Run { code: number; stdout: string; stderr: string }
interface Watch { end: number; budget: number; extension: string; executing: boolean }
interface Entry { startedAt?: number; inputTimeout?: boolean; invalid?: boolean }
// The engine writes this before it imports the gate. Time before the line is process startup.
const STARTUP_CHECKPOINT = /^PREGATE-CHECKPOINT (?:input|admission)\r?$/m;
interface EngineRun {
  data: string; version: string; argv: string[]; input: string | Buffer; raw: string; kind: string;
  harness: HarnessId; deadline: number; budget: number; inputTimeout?: boolean;
}

export function launcherFailure(kind: string, claude: boolean, raw: string, why: string, harness: HarnessId = claude ? "claude-code" : "codex", native = false): Emission {
  const reason = `PREGATE could not evaluate: ${why}; report it to the user`;
  if (kind === "session-start") return { exit: 0, stderr: "", stdout: claude || harness === "codex" ? JSON.stringify({ systemMessage: reason }) + "\n" : "" };
  if (kind === "post-invocation") return { exit: 0, stderr: "", stdout: "" };
  if (kind === "stop") {
    if (harness === "codex") return { exit: 0, stderr: "", stdout: JSON.stringify({ systemMessage: reason }) + "\n" };
    if (!claude) return { exit: 0, stderr: "", stdout: "" };
    if (parse(raw)?.stop_hook_active === true) return { exit: 0, stderr: "", stdout: JSON.stringify({ systemMessage: reason }) + "\n" };
    return { exit: 2, stderr: reason + "\n", stdout: JSON.stringify({ decision: "block", reason }) + "\n" };
  }
  const text = reason.slice(0, 256) + "\n";
  const deny: Decision = { verdict: "deny", halt: true, cause: null, violations: [], warnings: [], attempt: 0,
    compact: text, full: reason.slice(0, 4000) + "\n",
    fix: { where: null, use: null, deterministic: false, text: "No deterministic path or replacement is declared for this engine failure. Report it to the user." },
    notice: null, lockHash: null, shadowed: false };
  return HARNESSES[harness].encode("pre-edit", enabledWire(deny), harness === "cursor" && native);
}

function active(raw: string, data: string): boolean {
  return activeDirs(raw).some((d) => consented(d, data) || pendingRoot(canonical(d), data) !== null);
}

function activeDirs(raw: string): string[] {
  const p = parse(raw);
  const input = isObject(p?.tool_input) ? p.tool_input : isObject(p?.toolInput) ? p.toolInput : {};
  const call = isObject(p?.toolCall) ? p.toolCall : {};
  const args = isObject(call.args) ? call.args : {};
  const patch = typeof input.command === "string" ? [...input.command.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1]) : [];
  const dirs = [process.cwd(), process.env.CLAUDE_PROJECT_DIR, process.env.CURSOR_PROJECT_DIR, process.env.GROK_WORKSPACE_ROOT,
    p?.cwd, p?.workspaceRoot, input.file_path, args.TargetFile, args.Path, args.Cwd, ...patch,
    ...(Array.isArray(p?.workspacePaths) ? p.workspacePaths : []), ...(Array.isArray(p?.workspace_roots) ? p.workspace_roots : [])];
  return dirs.filter((d): d is string => typeof d === "string" && d !== "");
}

function consented(path: string, data: string): boolean {
  for (let dir = canonical(path); ; dir = dirname(dir)) {
    if (enabled(dir, data)) return true;
    if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return false;
  }
}

function startupCheckpoint(file: string): boolean {
  try {
    return STARTUP_CHECKPOINT.test(readFileSync(file, "utf8"));
  } catch {
    // fail-closed: an unreadable progress file does not extend the deadline.
    return false;
  }
}

// Output goes to files: a surviving grandchild cannot keep the harness's pipes open past the
// deadline. The deadline races process exit. On expiry the engine is killed and the answer is
// returned only after that process has exited, so a caller that ignores SIGTERM cannot outlive it.
// Reading stdin stays inside the original deadline, and a child that never prints a checkpoint is
// still killed there. The first input or admission line means the engine is executing, so a cold
// start before that line does not consume the budget. A child that prints one and then hangs is
// killed one budget after that line. A redirect keeps the same watch.
async function child(engine: string, argv: string[], raw: string | Buffer, dir: string, watch: Watch): Promise<Run> {
  const out = join(dir, "out");
  const err = join(dir, "err");
  const fds = [openSync(out, "w"), openSync(err, "w")];
  const proc = spawnEngine(engine, argv, raw, fds, watch);
  let timer: ReturnType<typeof setInterval> | undefined;
  const expired = new Promise<number>((resolve) => {
    timer = setInterval(() => {
      if (existsSync(watch.extension)) {
        watch.end = performance.now() + 95_000;
        rmSync(watch.extension);
      }
      if (!watch.executing && startupCheckpoint(err)) {
        watch.executing = true;
        watch.end = Math.max(watch.end, performance.now() + watch.budget);
      }
      if (performance.now() >= watch.end) {
        proc.kill("SIGKILL");
        resolve(-1);
      }
    }, 20);
  });
  const code = await Promise.race([proc.exited, expired]);
  clearInterval(timer);
  if (code === -1) {
    proc.kill("SIGKILL");
    await proc.exited;
  }
  return { code, stdout: readFileSync(out, "utf8"), stderr: readFileSync(err, "utf8") };
}

// A hook ends before the last compiler tiers (FTL, and OMG for WebAssembly) pay back their CPU and
// memory, so only a function that runs far longer than usual gets them. These names belong to one Bun
// release, and Bun stops on a name it does not know: only the engine of this same version gets them.
const LATE_TIERS = { BUN_JSC_thresholdForFTLOptimizeAfterWarmUp: "1000000", BUN_JSC_thresholdForOMGOptimizeAfterWarmUp: "1000000" };

function spawnEngine(engine: string, argv: string[], raw: string | Buffer, fds: number[], watch: Watch): ReturnType<typeof Bun.spawn> {
  try {
    return Bun.spawn([engine, ...argv], { stdin: Buffer.from(raw), stdout: fds[0]!, stderr: fds[1]!,
      env: { ...process.env, PREGATE_APPROVAL_DEADLINE: watch.extension, PREGATE_PROGRESS: "1", ...(basename(dirname(engine)) === VERSIONS.engine ? LATE_TIERS : {}) } });
  } finally {
    fds.forEach(closeSync);
  }
}

function cursorNativePre(args: string[]): boolean {
  const at = args.indexOf("--harness");
  return args[1] === "pre" && at >= 0 && args[at + 1] === "cursor";
}

// A project launcher may install the pinned engine inside the repository (prepare --local). It
// names that file in PREGATE_PROJECT_ENGINE for this child only; a missing or empty file falls back
// to the shared cache. The version still comes from the lock and must be a valid engine version.
function projectEngine(data: string, version: string): string | undefined {
  const named = process.env.PREGATE_PROJECT_ENGINE;
  if (named === undefined || named === "") return undefined;
  const s = statSync(named, { throwIfNoEntry: false });
  if (s === undefined || !s.isFile() || s.size === 0) return undefined;
  return named;
}

function installed(data: string, version: string, explicit?: string): string {
  if (!ENGINE_VERSION.test(version)) throw new Error("the engine named no valid version (exit 3)");
  const engine = explicit ?? join(data, version, ENGINE_FILE);
  const s = statSync(engine, { throwIfNoEntry: false });
  if (s === undefined || !s.isFile() || s.size === 0) throw new Error(`engine ${version} is not installed; run pregate update --engine ${version}`);
  return engine;
}

export async function supervise(data: string, version: string, args: string[], input: string | Buffer,
  entry: Entry = {}): Promise<Emission> {
  const raw = typeof input === "string" ? input : input.toString("utf8");
  if (args.length === 0 && !entry.invalid && blank(raw)) return { exit: 0, stdout: "", stderr: NO_COMMAND };
  const argv = args.length === 0 ? ["hook", "auto"] : args;
  const kind = argv[1] === "auto" ? eventOf(raw) ?? "pre" : argv[1] ?? "pre";
  const flag = argv[3] ?? "claude-code";
  const harness = profile(Object.hasOwn(HARNESSES, flag) ? flag as HarnessId : "claude-code", raw, {
    grokEvent: process.env.GROK_HOOK_EVENT || null, remote: process.env.CLAUDE_CODE_REMOTE === "true",
    projectDir: process.env.CLAUDE_PROJECT_DIR || process.env.CURSOR_PROJECT_DIR || process.env.GROK_WORKSPACE_ROOT || null,
  });
  const consent = join(data, "consent");
  // SessionStart passes without consent: the engine's dormant notice is for users with no project yet.
  // Stop does once a session reached a consented root, so it can warn when consent was removed.
  const passes = kind === "session-start" || (kind === "stop" && existsSync(join(data, "reached")));
  if (!passes && (!existsSync(consent) || !readdirSync(consent).some((f) => f.endsWith(".json"))) && !active(raw, data)) {
    // No consent allows. A native preToolUse still prints permission allow, or failClosed would block it.
    return cursorNativePre(argv) ? nativePreAllow() : { exit: 0, stdout: "", stderr: "" };
  }
  const budget = kind === "stop" ? 45_000 : kind === "session-start" ? 10_000 : 5_000;
  return await engineEmission({ data, version, argv, input, raw, kind, harness, budget,
    deadline: (entry.startedAt ?? performance.now()) + budget, inputTimeout: entry.inputTimeout });
}

async function engineEmission(run: EngineRun): Promise<Emission> {
  // An engine redirects only for a root with an approved lock, so a failure after a redirect is a
  // project's call even when the session started in a folder above that root.
  let routed = false;
  let dir: string | null = null;
  try {
    const local = projectEngine(run.data, run.version);
    if (run.inputTimeout) throw new Error(STDIN_TIMEOUT);
    dir = mkdtempSync(join(tmpdir(), "pregate-supervisor-"));
    const watch: Watch = { end: run.deadline, budget: run.budget, extension: join(dir, "approval"), executing: false };
    let r = await child(installed(run.data, run.version, local), run.argv, run.input, dir, watch);
    if (r.code === 3) {
      routed = true;
      const v = r.stdout.split("\n")[0] ?? "";
      r = await child(installed(run.data, v), run.argv, run.input, dir, watch);
    }
    const progress = progressOutput(r.stderr);
    r.stderr = progress.stderr;
    if (r.code !== 0 && r.code !== 2) throw new Error((r.code === -1 ? "the engine timed out" : `the engine failed (exit ${r.code})`) + progress.detail);
    if (r.code === 2 && r.stderr.trim() === "") throw new Error("the engine denied without a reason");
    // Exit 0 with invalid JSON is not a hook failure Claude blocks. Drop it and use the failure path.
    if (r.code === 0 && run.harness === "claude-code" && !hookJsonObject(r.stdout)) throw new Error("the engine printed invalid JSON");
    return { exit: r.code, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    // fail-closed: only for a project whose preset says "uncertainty": "closed". A call with no
    // redirect and no consenting directory is no project's call: it passes silently.
    if (!routed && !active(run.raw, run.data)) return cursorNativePre(run.argv) ? nativePreAllow() : { exit: 0, stdout: "", stderr: "" };
    // Pregate failing must not stop the session: the call passes with one line that says it was not
    // checked. Only a preset that says "uncertainty": "closed" keeps the deny below.
    if (uncertaintyAllows(activeDirs(run.raw))) {
      const passed = cursorNativePre(run.argv) ? nativePreAllow() : { exit: 0 as const, stdout: "", stderr: "" };
      return { ...passed, stderr: `PREGATE NOTE engine-failure: ${(e as Error).message}. This call was not checked. Not blocked.\n` };
    }
    return launcherFailure(run.kind, run.harness === "claude-code", run.raw, (e as Error).message, run.harness, cursorNativePre(run.argv));
  } finally {
    if (dir !== null) removeQuietly(dir);
  }
}

// Windows refuses to remove a file that a surviving grandchild still holds. The engine has already
// answered: a folder left in the temporary directory must not replace that answer with a failure.
function removeQuietly(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException).code !== "string") throw error;
  }
}
