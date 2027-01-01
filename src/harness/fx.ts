import { posix, win32 } from "node:path";
import { slash } from "../paths.ts";
import type { Cause, Edit, HookEnv, HookEvent, HookKind, Rejected, Session } from "../types.ts";
import { absolute, absoluteLocation, deliver, isObject, keys, namedFiles, type Payload, parse, type WireDecision } from "./wire.ts";

// The fx adapter (Vercel fx). Stable 0.0.21 does not run command hooks: `fx doctor config`
// ignores ~/.fx/hooks.json, including a file that is not JSON. The payload below is the
// stdin src/hooks/protocol.zig builds on that tag and on main. PreToolUse can deny.
// write_file is {path, content}. edit_file is {path, old_string, new_string}. shell is {command}.
// A relative path is resolved against the payload cwd. `fx --version` prints the bare semver.

export const VERIFIED = "0.0.21";

const BAD: Cause = "payload-unrecognized";
const EVENTS: Record<string, HookKind> = {
  PreToolUse: "pre", Stop: "stop", SessionStart: "session-start",
  SubagentStart: "session-start", SubagentStop: "stop",
};
// Calls that change no file and run no command. A subagent's own write_file is a separate PreToolUse.
const READ_ONLY = new Set([
  "read_file", "glob_files", "grep_files", "web_fetch", "web_search", "vision",
  "install_skill", "toolbox", "ask_user_question", "read_tool_result", "subagent",
]);

export function decode(event: HookKind, raw: string, env: HookEnv): HookEvent | Rejected | null {
  const p = parse(raw);
  const session = p === null ? null : sessionOf(p);
  if (p === null || session === null || !absolute(p.cwd) || named(p) !== event) return refuse(event, p, env);
  if (event === "session-start") return { kind: "session-start", session, cwd: p.cwd };
  if (event === "stop") return { kind: "stop", session, cwd: p.cwd, reentry: p.hook_event_name === "SubagentStop" };
  return tool(p, session, p.cwd, env);
}

export function encode(kind: HookEvent["kind"], scoped: WireDecision): ReturnType<typeof deliver> {
  return deliver("fx", kind, scoped);
}

// `fx status` prints build_channel=stable or build_channel=dev. Hooks run only on dev.
export function buildChannel(statusText: string): "stable" | "dev" | null {
  const line = statusText.split("\n").map((row) => row.trim()).find((row) => row.startsWith("[status] build_channel=") || row.startsWith("build_channel="));
  const value = line?.split("=")[1]?.trim();
  if (value === "stable" || value === "dev") return value;
  try {
    const parsed = JSON.parse(statusText) as { build_channel?: unknown };
    return parsed.build_channel === "stable" || parsed.build_channel === "dev" ? parsed.build_channel : null;
  } catch {
    return null; // fail-closed: status that is not JSON is not the dev channel, so setup writes no hooks
  }
}

// Dev fx loads no hook until experimental.hooks is true, and a profile hooks.json that the
// group or others can write is ignored. Trust is a separate human step (`fx hook trust`).
export function hookList(text: string): { enabled: boolean; waiting: number; running: number } | null {
  try {
    const parsed = JSON.parse(text) as { kind?: unknown; enabled?: unknown; hooks?: unknown };
    if (parsed.kind !== "hook_list" || typeof parsed.enabled !== "boolean" || !Array.isArray(parsed.hooks)) return null;
    const status = parsed.hooks.map((hook) => (hook !== null && typeof hook === "object" && "status" in hook ? (hook as { status: unknown }).status : null));
    return {
      enabled: parsed.enabled,
      waiting: status.filter((value) => value === "waiting").length,
      running: status.filter((value) => value === "running" || value === "trusted").length,
    };
  } catch {
    return null; // fail-closed: a hook list that cannot be read is not treated as trusted
  }
}

export function cliVersion(versionText: string): string | null {
  const line = versionText.trim().split("\n")[0] ?? "";
  return /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\b/.exec(line)?.[1] ?? null;
}

function named(p: Payload): HookKind | null {
  return typeof p.hook_event_name === "string" && Object.hasOwn(EVENTS, p.hook_event_name) ? EVENTS[p.hook_event_name]! : null;
}

// Never interactive: a hook cannot tell an fx permission prompt from a headless ask.
function sessionOf(p: Payload): Session | null {
  if (p.session_id !== null && typeof p.session_id !== "string") return null;
  if (p.agent_id !== undefined && typeof p.agent_id !== "string") return null;
  if (p.fx_turn_id !== undefined && typeof p.fx_turn_id !== "number") return null;
  return {
    id: typeof p.session_id === "string" && p.session_id !== "" ? p.session_id : "fx-unsaved",
    harness: "fx",
    agentId: (p.agent_id as string | undefined) ?? null,
    turnId: typeof p.fx_turn_id === "number" ? String(p.fx_turn_id) : null,
    interactive: false,
  };
}

function refuse(event: HookKind, p: Payload | null, env: HookEnv): Rejected {
  const input = isObject(p?.tool_input) ? p.tool_input : {};
  const dirs = [...new Set([p?.cwd, env.projectDir].filter(absoluteLocation))];
  return {
    cause: BAD, kind: event === "pre" ? "pre-edit" : event, reentry: p?.hook_event_name === "SubagentStop",
    session: p === null ? null : sessionOf(p), dirs,
    ...(p?.tool_name === "write_file" || p?.tool_name === "edit_file" ? namedFiles(p.cwd, [input.path]) : {}),
  };
}

function tool(p: Payload, session: Session, cwd: string, env: HookEnv): HookEvent | Rejected | null {
  const input = p.tool_input;
  if (typeof p.tool_name !== "string" || typeof p.tool_use_id !== "string" || !isObject(input)) return refuse("pre", p, env);
  const base = { session, callId: p.tool_use_id, tool: p.tool_name };
  if (p.tool_name === "shell") {
    if (!keys(input, ["command"], []) || typeof input.command !== "string") return refuse("pre", p, env);
    return { kind: "pre-command", command: { ...base, command: input.command, cwd } };
  }
  if (p.tool_name === "write_file") {
    const path = resolved(cwd, input.path);
    const edit: Edit = keys(input, ["path", "content"], []) && typeof input.content === "string"
      ? { form: "full", content: input.content } : { form: "unknown", cause: p.tool_name };
    return path !== null && edit.form === "full" ? { kind: "pre-edit", changes: [{ ...base, path, edit, from: null }] } : refuse("pre", p, env);
  }
  if (p.tool_name === "edit_file") {
    const path = resolved(cwd, input.path);
    // edit_range narrows the replacement to a previously read span. That span is not in the
    // payload, so the bytes cannot be rebuilt and the call is not judged as a plain replacement.
    if (input.edit_range !== undefined && input.edit_range !== null) {
      return path === null ? refuse("pre", p, env) : { kind: "pre-edit", changes: [{ ...base, path, edit: { form: "unknown", cause: "edit_range" }, from: null }] };
    }
    const edit: Edit = keys(input, ["path", "old_string", "new_string"], []) && typeof input.old_string === "string" && typeof input.new_string === "string"
      ? { form: "oldnew", old: input.old_string, neu: input.new_string, all: false, lines: null }
      : { form: "unknown", cause: p.tool_name };
    return path !== null && edit.form === "oldnew" ? { kind: "pre-edit", changes: [{ ...base, path, edit, from: null }] } : refuse("pre", p, env);
  }
  return READ_ONLY.has(p.tool_name) ? null : refuse("pre", p, env);
}

// fx accepts a workspace-relative path. The gate judges an absolute path with no . or .. segment.
function resolved(cwd: unknown, path: unknown): string | null {
  if (typeof path !== "string" || path === "" || path.includes("\0") || !absolute(cwd)) return null;
  // An absolute spelling with .. or // is refused, not rewritten: the gate judges the path the tool named.
  if (absoluteLocation(path)) return absolute(path) ? path : null;
  const paths = /^[a-z]:|^\/\//i.test(slash(cwd)) ? win32 : posix;
  const full = slash(paths.resolve(cwd, path));
  return absolute(full) ? full : null;
}
