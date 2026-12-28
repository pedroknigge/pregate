import { posix, win32 } from "node:path";
import { pathKey, slash } from "../paths.ts";
import { compareVersions } from "../product.ts";
import type { Cause, Edit, HookEnv, HookEvent, HookKind, Hunk, ProposedChange, Rejected, Session } from "../types.ts";
import { absolute, absoluteLocation, deliver, isObject, keys, namedFiles, type Payload, parse, type WireDecision } from "./wire.ts";

// The OpenCode adapter (MULTI-HARNESS MH-05, MH-08, MH-14). OpenCode has no hook process of its own:
// the Pregate plugin (assets/opencode/pregate/index.ts) normalizes `execute.before` into the payload
// below and runs `pregate hook <event> --harness opencode`. A deny is exit 2 with a non-empty stderr;
// the plugin throws that text before the tool runs. Stdout on exit 0 is advice, never a denial.

// The OpenCode CLI the base payloads in test/payloads/opencode/ were written against.
// `opencode --version` prints the bare semver, e.g. "2.2.7".
export const VERIFIED = "2.2.7";
// 2.3.1 gave each nested call its own id. 2.4.0 added `codemode` on execute.before. Both are
// required before a script can be treated as a no-op, so this stays separate from VERIFIED:
// doctor still accepts 2.2.7, where every script gets a note.
export const CODEMODE_SINCE = "2.4.0";
// Latest CLI exercised by the 2026-12-08 macOS capture: a code-mode child shell with only
// `command`, and `cwd` as an alias of `workdir` (anomalyco/opencode#68184).
export const TESTED = "2.4.5";

const CLI_VERSION = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\b/;

export function cliVersion(versionText: string): string | null {
  const line = versionText.trim().split("\n")[0] ?? "";
  return CLI_VERSION.exec(line)?.[1] ?? null;
}

const BAD: Cause = "payload-unrecognized";
const EVENTS: Record<string, HookKind> = { PreToolUse: "pre", Stop: "stop", SessionStart: "session-start" };
const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const ADD = "*** Add File: ";
const DELETE = "*** Delete File: ";
const UPDATE = "*** Update File: ";
const MOVE = "*** Move to: ";
const EOF = "*** End of File";
// The plugin strips OpenCode's optional environment header before the patch reaches this parser.
const ENVIRONMENT = /^\*\*\* Environment ID: .*$/;
// OpenCode trims header lines with Rust's whitespace: JavaScript's \s plus U+0085.
const EDGE = /^[\s\u0085]|[\s\u0085]$/;
// Any header, read leniently, to locate a patch that does not parse (MH-06).
const HEADER = /^\s*\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/gm;

// Tools that change no file and run no command: their call is read and ignored, never refused.
// `subagent` passes because every tool call of the child session reaches this same shim. OpenCode
// 2.4.5 fires that child write as its own execute.before with agent "general" [captured 2026-12-08].
const READ_ONLY: ReadonlySet<string> = new Set(["glob", "grep", "read", "skill", "webfetch", "websearch", "question", "subagent"]);

export function decode(event: HookKind, raw: string, env: HookEnv): HookEvent | Rejected | null {
  const p = parse(raw);
  const session = p === null ? null : sessionOf(p);
  if (p === null || session === null || !absolute(p.cwd) || named(p) !== event) return refuse(event, p, env);
  if (event === "session-start") return { kind: "session-start", session, cwd: p.cwd };
  if (event === "stop") return typeof p.stop_hook_active === "boolean" ? { kind: "stop", session, cwd: p.cwd, reentry: p.stop_hook_active } : refuse(event, p, env);
  // null is a recognized call that changes nothing; every unreadable call is a Rejected.
  return tool(p, session, p.cwd, env);
}

export function encode(kind: HookEvent["kind"], scoped: WireDecision): ReturnType<typeof deliver> {
  return deliver("opencode", kind, scoped);
}

function named(p: Payload): HookKind | null {
  return typeof p.hook_event_name === "string" && Object.hasOwn(EVENTS, p.hook_event_name) ? EVENTS[p.hook_event_name]! : null;
}

// Never interactive: the plugin runs outside the TUI and OpenCode enforces no native approval for it.
function sessionOf(p: Payload): Session | null {
  if (typeof p.session_id !== "string" || ![p.turn_id, p.agent_id].every(optional)) return null;
  return {
    id: p.session_id, harness: "opencode", agentId: (p.agent_id as string | undefined) ?? null,
    turnId: (p.turn_id as string | undefined) ?? null, interactive: false,
  };
}

function refuse(event: HookKind, p: Payload | null, env: HookEnv): Rejected {
  const input = isObject(p?.tool_input) ? p.tool_input : {};
  const dirs = [...new Set([input.filePath, input.path, input.workdir, input.cwd, p?.cwd, env.projectDir].filter(absoluteLocation))];
  return {
    cause: BAD, kind: event === "pre" ? "pre-edit" : event, reentry: p?.stop_hook_active === true,
    session: p === null ? null : sessionOf(p), dirs,
    ...(p?.tool_name === "write" || p?.tool_name === "edit" ? namedFiles(p.cwd, [input.filePath, input.path]) : {}),
  };
}

// The plugin sends the tool's input as OpenCode passes it. Closed keys: an extra key may change what
// the tool writes, so the call is judged by its path and never by content it may not be. Anything
// this function cannot read exactly is refused: an unknown tool name is untrusted input.
// 2.2.7 names the file `filePath`. 2.4.0 names it `path`. Exactly one of them.
function fileKey(input: Payload): "filePath" | "path" | null {
  const file = Object.hasOwn(input, "filePath");
  const path = Object.hasOwn(input, "path");
  if (file === path) return null;
  return file ? "filePath" : "path";
}

// The script is a no-op only when this OpenCode reports child calls. A missing version, a version
// below CODEMODE_SINCE, or a missing boolean `codemode` leaves the script opaque: it gets a note.
function childrenHooked(p: Payload, input: Payload): boolean {
  const version = p.opencode_version;
  return typeof version === "string"
    && compareVersions(version, CODEMODE_SINCE) >= 0
    && typeof p.codemode === "boolean"
    && keys(input, ["code"], [])
    && typeof input.code === "string";
}

function tool(p: Payload, session: Session, cwd: string, env: HookEnv): HookEvent | Rejected | null {
  const input = p.tool_input;
  if (typeof p.tool_name !== "string" || typeof p.tool_use_id !== "string" || !isObject(input)) return refuse("pre", p, env);
  const base = { session, callId: p.tool_use_id, tool: p.tool_name };
  switch (p.tool_name) {
    case "shell": {
      if (!keys(input, ["command"], ["workdir", "cwd", "timeout", "background", "description"]) || typeof input.command !== "string") return refuse("pre", p, env);
      const dir = shellDirectory(input, cwd);
      if (dir === null) return refuse("pre", p, env);
      return { kind: "pre-command", command: { ...base, command: input.command, cwd: dir } };
    }
    case "write": {
      const key = fileKey(input);
      const edit: Edit = key !== null && keys(input, [key, "content"], []) && typeof input.content === "string"
        ? { form: "full", content: input.content } : { form: "unknown", cause: p.tool_name };
      return change(base, key === null ? undefined : input[key], edit) ?? refuse("pre", p, env);
    }
    case "edit": {
      const key = fileKey(input);
      const edit: Edit = key !== null && keys(input, [key, "oldString", "newString"], ["replaceAll"])
        && typeof input.oldString === "string" && typeof input.newString === "string"
        && (input.replaceAll === undefined || typeof input.replaceAll === "boolean")
        ? { form: "oldnew", old: input.oldString, neu: input.newString, all: input.replaceAll === true, lines: null }
        : { form: "unknown", cause: p.tool_name };
      return change(base, key === null ? undefined : input[key], edit) ?? refuse("pre", p, env);
    }
    case "patch":
      if (!keys(input, ["patchText"], []) || typeof input.patchText !== "string") return refuse("pre", p, env);
      return patched(p, base, input.patchText, cwd, env);
    case "execute":
      // From 2.4.0 the script's tool calls arrive as their own execute.before events. The script
      // itself changes nothing. Below that, the nested calls are invisible, so the script gets a note.
      if (childrenHooked(p, input)) return null;
      return { ...refuse("pre", p, env), cause: "cannot-reconstruct" };
    case "automation_create":
      // A shell action is approved once at creation and later runs through Shell.Service, which does
      // not call execute.before again. Judging the stored command would allow a clean printf.
      if (isObject(input.action) && input.action.type === "shell") return { ...refuse("pre", p, env), cause: "shell-admin" };
      return refuse("pre", p, env);
    default:
      return READ_ONLY.has(p.tool_name) ? null : refuse("pre", p, env);
  }
}

// OpenCode 2.4.5 renames a lone `cwd` to `workdir` before the shell runs, and drops `cwd` when
// `workdir` is also set (anomalyco/opencode#68184). A code-mode child shell often has only
// `command`; that command runs in the session directory, which this envelope names `cwd`.
function shellDirectory(input: Payload, sessionDir: string): string | null {
  const work = input.workdir;
  const at = input.cwd;
  if (work !== undefined && typeof work !== "string") return null;
  if (at !== undefined && typeof at !== "string") return null;
  if (typeof work === "string") return absolute(work) ? work : null;
  if (typeof at === "string") return absolute(at) ? at : null;
  return absolute(sessionDir) ? sessionDir : null;
}

function change(base: { session: Session; callId: string; tool: string }, path: unknown, edit: Edit): HookEvent | null {
  return absolute(path) ? { kind: "pre-edit", changes: [{ ...base, path, edit, from: null }] } : null;
}

// OpenCode's patch tool takes the same `*** Begin Patch` grammar as Codex, plus an optional
// `*** Environment ID:` header line that carries no file operation. What does not parse exactly
// gets a note and is never read another way.
function patched(p: Payload, base: { session: Session; callId: string; tool: string }, text: string, cwd: string, env: HookEnv): HookEvent | Rejected {
  const ops = patch(text);
  if (ops !== null && ops.length > 0) return { kind: "pre-edit", changes: ops.map((o): ProposedChange => ({ ...base, ...o })) };
  // The agent can resend the patch. Until then, the files it names locate the call.
  const r = refuse("pre", p, env);
  const paths = /^[a-z]:|^\/\//i.test(slash(cwd)) ? win32 : posix;
  const files = [...text.matchAll(HEADER)].map((m) => slash(paths.resolve(cwd, m[1]!.trim())));
  return { ...r, cause: "cannot-reconstruct", dirs: [...r.dirs, ...files.map((file) => paths.dirname(file))], files };
}

type Op = Pick<ProposedChange, "path" | "edit" | "from">;

function patch(text: string): Op[] | null {
  const lines = text.trim().split(/\r?\n/).filter((l) => !ENVIRONMENT.test(l));
  if (lines.length < 3 || lines[0] !== BEGIN || lines.at(-1) !== END) return null;
  const ops: Op[] = [];
  for (let i = 1; i < lines.length - 1;) {
    const line = lines[i++]!;
    const kind = [ADD, DELETE, UPDATE].find((m) => line.startsWith(m));
    const path = kind === undefined ? "" : line.slice(kind.length);
    if (!valid(path)) return null;
    if (kind === ADD) {
      let content = "";
      for (; lines[i]!.startsWith("+"); i++) content += `${lines[i]!.slice(1)}\n`;
      ops.push({ path, edit: { form: "full", content }, from: null });
      continue;
    }
    if (kind === DELETE) {
      ops.push({ path, edit: { form: "delete" }, from: null });
      continue;
    }
    const to = lines[i]!.startsWith(MOVE) ? lines[i++]!.slice(MOVE.length) : null;
    if (to !== null && !valid(to)) return null;
    const hunks: Hunk[] = [];
    for (let at = lines[i]!; at === "@@" || at.startsWith("@@ "); at = lines[i]!) {
      const read = hunkAt(lines, i);
      if (read === null) return null;
      hunks.push(read.hunk);
      i = read.next;
    }
    if (hunks.length === 0) return null;
    // A hunk with no line to find is an insertion: no Hunk says where it lands, so it stays unknown.
    const edit: Edit = hunks.some((h) => h.old.length === 0) ? { form: "unknown", cause: "patch-insertion" } : { form: "hunks", hunks };
    if (to === null) ops.push({ path, edit, from: null });
    else ops.push({ path, edit: { form: "delete" }, from: null }, { path: to, edit, from: path });
  }
  // The operations run in order, so a file named twice would be judged by neither half alone.
  return new Set(ops.map((o) => pathKey(o.path.normalize("NFD")))).size === ops.length ? ops : null;
}

function hunkAt(lines: string[], i: number): { hunk: Hunk; next: number } | null {
  const at = lines[i]!;
  const h: Hunk = { anchor: at === "@@" ? null : at.slice(3), old: [], neu: [], eof: false };
  if (h.anchor !== null && (h.anchor === "" || EDGE.test(h.anchor))) return null;
  for (i++; ; i++) {
    const l = lines[i]!;
    if (l === EOF) {
      h.eof = true;
      i++;
      break;
    }
    if (l === "" || l[0] === " ") {
      h.old.push(l.slice(1));
      h.neu.push(l.slice(1));
    } else if (l[0] === "-") h.old.push(l.slice(1));
    else if (l[0] === "+") h.neu.push(l.slice(1));
    else break;
  }
  if (h.old.length === 0 && h.neu.length === 0) return null;
  return { hunk: h, next: i };
}

function valid(path: string): boolean {
  return absolute(path) && !EDGE.test(path);
}

function optional(v: unknown): boolean {
  return v === undefined || typeof v === "string";
}
