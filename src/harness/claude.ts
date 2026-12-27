import type { Cause, Edit, HookEnv, HookEvent, HookKind, Rejected, Session } from "../types.ts";
import { absolute, absoluteLocation, deliver, isObject, keys, namedFiles, type Payload, parse, type WireDecision } from "./wire.ts";

// The Claude Code adapter; its profile lives here as constants (MH-01). decode is strict where a key
// can change what gets written, and encode has no branch that grants anything: "allow" never leaves.
//
// Claude Code 2.1.339 (macOS, 2026-12-08) sends the same Write and Edit objects as 2.1.330.
// `effort` is an object on the envelope (`{ level }`) and is ignored: it does not change the edit.
// Bash may add `description` beside `command`. A script's tool_use_id may start with repl_.
// Nested Code Mode calls still arrive under their usual tool names. The REPL tool itself is the
// script (`tool_input.code`) and does not write a file; the Agent tool does not either. The child's
// Write, Edit, and Bash are separate PreToolUse events. `onFailure` has been available since
// 2.1.295; older Claude ignores it. Exit 0 with invalid JSON is not one of the failures it blocks.

export const VERIFIED = "2.1.339";
export const ON_FAILURE_SINCE = "2.1.295";

const CLI_VERSION = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/;

// The first semver on `claude --version`. A line with no semver is unknown, not "below 2.1.295".
export function cliVersion(text: string): string | null {
  const line = text.trim().split("\n")[0] ?? "";
  return CLI_VERSION.exec(line)?.[1] ?? null;
}

const BAD: Cause = "payload-unrecognized";
// SubagentStop is a Stop of one subagent: the gate judges only the files that agent edited.
// SubagentStart is the session start of one subagent: it receives no context from its parent.
const EVENTS: Record<string, HookKind> = { PreToolUse: "pre", Stop: "stop", SubagentStop: "stop", SessionStart: "session-start", SubagentStart: "session-start" };
const EDITS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const COMMANDS = new Set(["Bash", "PowerShell", "Monitor"]);
// Known calls that write nothing and run no command. Matching them in the hook would only add a
// spawn: the registration stays on the edit and command tools. A payload that still arrives is
// read and ignored, not noted.
const QUIET = new Set(["Agent", "REPL"]);
// The camelCase twins another harness sends (Grok Build): this profile does not describe that payload.
const FOREIGN = ["hookEventName", "toolName", "toolInput", "toolInputTruncated"];
const INTERACTIVE = new Set(["default", "acceptEdits", "auto", "plan"]);

// The event a payload names, for `hook auto` (SPEC §13.7), where argv does not say it.
export function eventOf(raw: string): HookKind | null {
  return named(parse(raw));
}

export function decode(event: HookKind, raw: string, env: HookEnv): HookEvent | Rejected | null {
  const p = parse(raw);
  if (p === null || FOREIGN.some((k) => Object.hasOwn(p, k)) || named(p) !== event) return refuse(event, p, env);
  const session = sessionOf(p, env);
  if (session === null || !absolute(p.cwd)) return refuse(event, p, env);
  if (event === "session-start") {
    return (p.hook_event_name === "SessionStart") === (session.agentId === null) ? { kind: "session-start", session, cwd: p.cwd } : refuse(event, p, env);
  }
  if (event === "stop") {
    const valid = typeof p.stop_hook_active === "boolean" && (p.hook_event_name === "Stop") === (session.agentId === null);
    return valid ? { kind: "stop", session, cwd: p.cwd, reentry: p.stop_hook_active as boolean } : refuse(event, p, env);
  }
  if (isObject(p.tool_input) && typeof p.tool_name === "string" && passthrough(p.tool_name, p.tool_input)) return null;
  const call = tool(p, session, p.cwd);
  if (call === "quiet") return null;
  return call ?? refuse(event, p, env);
}

export function encode(e: HookEvent["kind"], scoped: WireDecision, subagent = false): ReturnType<typeof deliver> {
  return deliver("claude-code", e, scoped, subagent);
}

function named(p: Payload | null): HookKind | null {
  const name = p?.hook_event_name;
  return typeof name === "string" && Object.hasOwn(EVENTS, name) ? EVENTS[name]! : null;
}

function sessionOf(p: Payload, env: HookEnv): Session | null {
  if (typeof p.session_id !== "string" || ![p.prompt_id, p.agent_id, p.permission_mode].every(optional)) return null;
  const agentId = (p.agent_id as string | undefined) ?? null;
  return {
    id: p.session_id, harness: "claude-code", agentId, turnId: (p.prompt_id as string | undefined) ?? null,
    interactive: INTERACTIVE.has(p.permission_mode as string) && agentId === null && !env.remote,
  };
}

function refuse(event: HookKind, p: Payload | null, env: HookEnv): Rejected {
  const dirs = [p?.cwd, env.projectDir].filter(absoluteLocation);
  const input = isObject(p?.tool_input) && [...EDITS, "write", "search_replace"].includes(p.tool_name as string) ? p.tool_input : {};
  return {
    cause: BAD, kind: event === "pre" ? "pre-edit" : event, reentry: p?.stop_hook_active === true,
    session: p === null ? null : sessionOf(p, env), dirs, ...namedFiles(p?.cwd, [input.file_path, input.notebook_path]),
  };
}

function tool(p: Payload, session: Session, cwd: string): HookEvent | "quiet" | null {
  const input = p.tool_input;
  if (typeof p.tool_name !== "string" || typeof p.tool_use_id !== "string" || !isObject(input)) return null;
  if (QUIET.has(p.tool_name)) return "quiet";
  const base = { session, callId: p.tool_use_id, tool: p.tool_name };
  // Only `command` decides what runs; description, timeout or sandbox flags do not.
  if (COMMANDS.has(p.tool_name) || p.tool_name === "run_terminal_command") {
    return typeof input.command === "string" ? { kind: "pre-command", command: { ...base, command: input.command, cwd } } : null;
  }
  if (p.tool_name === "write" || p.tool_name === "search_replace") {
    const edit = editOf(p.tool_name === "write" ? "Write" : "Edit", input);
    return absolute(input.file_path) && edit !== null ? { kind: "pre-edit", changes: [{ ...base, path: input.file_path, edit, from: null }] } : null;
  }
  if (!EDITS.has(p.tool_name)) return null;
  const path = p.tool_name === "NotebookEdit" ? input.notebook_path : input.file_path;
  const edit = editOf(p.tool_name, input);
  return absolute(path) && edit !== null ? { kind: "pre-edit", changes: [{ ...base, path, edit, from: null }] } : null;
}

// Write and Edit are strict: an unknown key may change what the tool writes. `effort` is the
// envelope's effort object when a build also copies it onto the tool input; it does not.
// An empty old_string reaches reconstruct as is: it creates a file that does not exist (MH-13).
// NotebookEdit changes one cell of a JSON document, which is not rebuilt.
function editOf(tool: string, i: Payload): Edit | null {
  if (tool === "MultiEdit") return multiEdit(i);
  if (tool === "NotebookEdit") return { form: "unknown", cause: tool };
  if (tool === "Write") return keys(i, ["file_path", "content"], ["effort"]) && typeof i.content === "string" ? { form: "full", content: i.content } : null;
  return keys(i, ["file_path", "old_string", "new_string"], ["replace_all", "effort"]) ? replacement(i) : null;
}

// MultiEdit applies its replacements in order, each to the result of the one before, or none of
// them. No capture exists (test/payloads/README.md), so another shape stays unknown, not refused.
function multiEdit(i: Payload): Edit {
  const steps = keys(i, ["file_path", "edits"], ["effort"]) && Array.isArray(i.edits)
    ? i.edits.map((e) => isObject(e) && keys(e, ["old_string", "new_string"], ["replace_all"]) ? replacement(e) : null) : [];
  return steps.length > 0 && steps.every((step) => step !== null) ? { form: "sequence", steps } : { form: "unknown", cause: "MultiEdit" };
}

function replacement(i: Payload): Edit | null {
  const valid = typeof i.old_string === "string" && typeof i.new_string === "string" && (i.replace_all === undefined || typeof i.replace_all === "boolean");
  if (!valid) return null;
  return { form: "oldnew", old: i.old_string as string, neu: i.new_string as string, all: i.replace_all === true, lines: null };
}

// Grok's Execute and spawn_subagent, when this registration sees the snake_case copy. Their nested
// host.write, host.run and child write are separate PreToolUse calls. A different key set is not
// this shape and stays unrecognized.
function passthrough(name: string, input: Payload): boolean {
  const background = input.background === undefined || typeof input.background === "boolean";
  if (name === "Execute") return keys(input, ["code"], ["background"]) && typeof input.code === "string" && background;
  if (name === "spawn_subagent") {
    return keys(input, ["description", "prompt"], ["background"]) && typeof input.description === "string"
      && typeof input.prompt === "string" && background;
  }
  return false;
}

function optional(v: unknown): boolean {
  return v === undefined || typeof v === "string";
}

