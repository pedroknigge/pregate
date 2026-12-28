import type { Cause, Edit, HookEnv, HookEvent, HookKind, Rejected, Session } from "../types.ts";
import { absolute, absoluteLocation, deliver, isObject, keys, namedFiles, type Payload, parse, type WireDecision } from "./wire.ts";

// The Grok Build adapter (MULTI-HARNESS MH-05, MH-12, MH-14). Grok runs the shared registration in
// ~/.claude/settings.json with its own payload: camelCase keys (the snake twins are ignored), native
// tool names, no turn id in Pre. `grok`, `cursor-agent` and `agent` are one binary. Payloads were
// captured on VERIFIED: grok 2.0.15 (f5c6f2a85b5a, public 1.0.106) on macOS, 2026-12-08. An allow
// is empty stdout and exit 0. Grok Build 1.0.71 (https://x.ai/changelog/build) accepts failClosed
// on a hook handler: a crash, a timeout, or a body that starts with "{" and does not parse denies
// the tool. Measured on 1.0.77, and again on 2.0.15 with a 5s timeout against a 40s hang, that
// same empty allow still lets the tool run, so a checkout that was never enabled does not start
// blocking. The launcher exits 0 before starting the engine when this directory is not enforced,
// including a disabled checkout, so a missing, crashed, or slow engine does not block there
// either. 1.0.70 ignores the unknown field and stays fail-open on a crash.
// The field is set on the shared PreToolUse handler and on a project Claude PreToolUse handler
// in register.ts, not in this encoder.
// A deny of a nested host.write reaches the model as
// `HostFailed: host.write failed: <path> cannot be written`. Grok does not attach
// permissionDecisionReason to that host failure. The hook still prints the PREGATE reason on
// stderr and in permissionDecisionReason for every other deny.

export const VERIFIED = "2.0.15";
// First Grok Build release whose changelog documents handler failClosed. Older releases ignore it.
export const FAIL_CLOSED_SINCE = "1.0.71";

const BAD: Cause = "payload-unrecognized";
const EVENTS: Record<string, HookKind> = { pre_tool_use: "pre", stop: "stop", subagent_stop: "stop", session_start: "session-start" };
const COMMAND = "run_terminal_command";
// In the registration's matcher (the codex preset, the opencode agent), but uncaptured: nothing says
// what they carry, so nothing says where they write.
const UNCAPTURED = new Set(["apply_patch", "edit", "bash"]);

export function decode(event: HookKind, raw: string, env: HookEnv): HookEvent | Rejected | null {
  const p = parse(raw);
  if (p === null || named(p) !== event) return refuse(event, p, env);
  const session = sessionOf(p);
  if (session === null || !absolute(p.cwd)) return refuse(event, p, env);
  if (event === "session-start") return { kind: "session-start", session, cwd: p.cwd };
  if (event === "stop") {
    // The extra Stop after SessionEnd: Grok ignores its decision. SubagentStop uses this same
    // path. The payload's sessionId is the child's, and the payload has no agent id.
    if (p.reason === "shutdown") return null;
    return typeof p.stopHookActive === "boolean" ? { kind: "stop", session, cwd: p.cwd, reentry: p.stopHookActive } : refuse(event, p, env);
  }
  if (typeof p.toolName !== "string" || typeof p.toolUseId !== "string") return refuse(event, p, env);
  // Checked before the tool: a truncated input hides part of what runs or gets written (MH-12).
  if (p.toolInputTruncated !== false || UNCAPTURED.has(p.toolName)) return nowhere(p.toolName, session, p);
  // Execute and spawn_subagent write nothing themselves. host.write, host.run and the child
  // agent's write each arrive as their own PreToolUse. A workflow is Execute with background.
  if (isObject(p.toolInput) && passthrough(p.toolName, p.toolInput)) return null;
  return tool(p, p.toolName, p.toolUseId, session, p.cwd) ?? refuse(event, p, env);
}

export function encode(e: HookEvent["kind"], scoped: WireDecision): ReturnType<typeof deliver> {
  return deliver("grok", e, scoped);
}

function named(p: Payload): HookKind | null {
  const name = p.hookEventName;
  return typeof name === "string" && Object.hasOwn(EVENTS, name) ? EVENTS[name]! : null;
}

// A subagent is a session of its own (its own sessionId), and nobody answers an ask (MH-05).
function sessionOf(p: Payload): Session | null {
  return typeof p.sessionId === "string" ? { id: p.sessionId, harness: "grok", agentId: null, turnId: null, interactive: false } : null;
}

function refuse(event: HookKind, p: Payload | null, env: HookEnv): Rejected {
  const dirs = p === null ? [] : [p.cwd, p.workspaceRoot, env.projectDir].filter(absoluteLocation);
  return {
    cause: BAD, kind: event === "pre" ? "pre-edit" : event, reentry: p?.stopHookActive === true,
    session: p === null ? null : sessionOf(p), dirs,
  };
}

// A call whose target the payload does not pin down: no directory of the envelope tells whether it
// reaches a root, so the process directory and the session's roots decide (MH-06). The agent
// can always resend it whole and absolute.
function nowhere(name: string, session: Session, p: Payload): Rejected {
  const command = name === COMMAND || name === "bash";
  const file = !command && isObject(p.toolInput) ? p.toolInput.file_path : undefined;
  return { cause: "cannot-reconstruct", kind: command ? "pre-command" : "pre-edit", reentry: false, session, dirs: [], ...namedFiles(p.cwd, [file]) };
}

// A known non-writing tool. Extra keys stay unrecognized: they may hide a write this shape does not name.
function passthrough(name: string, input: Payload): boolean {
  const background = input.background === undefined || typeof input.background === "boolean";
  if (name === "Execute") return keys(input, ["code"], ["background"]) && typeof input.code === "string" && background;
  if (name === "spawn_subagent") {
    return keys(input, ["description", "prompt"], ["background"]) && typeof input.description === "string"
      && typeof input.prompt === "string" && background;
  }
  return false;
}

function tool(p: Payload, name: string, callId: string, session: Session, cwd: string): HookEvent | Rejected | null {
  const input = p.toolInput;
  if (!isObject(input)) return null;
  const base = { session, callId, tool: name };
  // The working directory is the envelope's cwd, including a subdirectory of the workspace.
  // toolInput.cwd is not a working directory on this harness. `timeout` is the nested host.run
  // key and does not change the command. `description` does not either.
  if (name === COMMAND) return typeof input.command === "string" ? { kind: "pre-command", command: { ...base, command: input.command, cwd } } : null;
  // Captured on 2.0.25: the file-deletion tool names its file and nothing else.
  if (name === "Delete" && absolute(input.file_path)) {
    const edit: Edit = keys(input, ["file_path"], []) ? { form: "delete" } : { form: "unknown", cause: name };
    return { kind: "pre-edit", changes: [{ ...base, path: input.file_path, edit, from: null }] };
  }
  if (!(name === "write" || name === "search_replace" || name === "hashline_edit") || typeof input.file_path !== "string") return null;
  if (!absolute(input.file_path)) return nowhere(name, session, p);
  return { kind: "pre-edit", changes: [{ ...base, path: input.file_path, edit: editOf(name, input), from: null }] };
}

// Strict: a key or a type this profile does not know may change what gets written. The path is
// still known, so the change is judged where it lands, and an unknown edit gets a note there.
function editOf(name: string, i: Payload): Edit {
  if (name === "write" && keys(i, ["file_path", "content"], []) && typeof i.content === "string") return { form: "full", content: i.content };
  if (name === "search_replace" && keys(i, ["file_path", "old_string", "new_string"], ["replace_all"])
    && typeof i.old_string === "string" && typeof i.new_string === "string" && (i.replace_all === undefined || typeof i.replace_all === "boolean")) {
    return { form: "oldnew", old: i.old_string, neu: i.new_string, all: i.replace_all === true, lines: null };
  }
  // hashline_edit addresses lines by anchors read earlier; `write` exists in both toolsets.
  return { form: "unknown", cause: name };
}
