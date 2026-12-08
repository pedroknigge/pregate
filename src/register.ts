import { codexOnFailure } from "./harness/codex.ts";
import { isObject, parse, type Payload } from "./harness/wire.ts";
import { pathKey, slash } from "./paths.ts";
import type { HarnessId, HookKind } from "./types.ts";
import { commandScript, powershellCommand, psQuote, windowsHook } from "./windows-command.ts";

// The global registrations (MULTI-HARNESS MH-22 to MH-25, MH-27): pure text in, text out. Writing
// the files (only when the bytes change, atomically, through symlinks, one backup) is machine.ts's.

export type Sub = HookKind;
// "shared": ~/.claude/settings.json, read by Claude Code, Cursor and Grok; "codex": its hooks.json;
// "agy": the hooks.json of the pregate plugin. "project": the project's own .claude/settings.json,
// whose handlers run the project launcher and name no machine path. "project-codex": the project's
// own .codex/hooks.json, with the Codex events and matcher, on the same launcher. "project-cursor":
// the project's own .cursor/hooks.json in Cursor's native format, on the same launcher.
// "project-agy": the project's own .agents/hooks.json.
// OpenCode is not a target: its registration is the `plugins` array of opencode.json, which no hook
// group describes (opencodeState, mergeOpencode and unmergeOpencode below).
export type Target = "shared" | "codex" | "agy" | "cursor" | "project" | "project-codex" | "project-cursor" | "project-agy";
// The machine files drift reads; null: absent. `claude` holds every shared registration setup
// writes: ~/.claude/settings.json, and ${CLAUDE_CONFIG_DIR}/settings.json when it is elsewhere.
export interface MachineFiles {
  claude: (string | null)[]; codexHooks: string | null; codexConfig: string | null;
  grokConfig: string | null; agyHooks: string | null; agyConfig: string | null; cursorHooks: string | null;
}
// Repo-relative path → text of the repo files that can switch hooks off (.claude/settings*.json,
// .codex/config.toml, .agents/**).
export type RepoFiles = Record<string, string>;

// Closed tool lists (MH-22): `*` would spawn the hook on every read the agent makes.
const SHARED_TOOLS = "Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell|Monitor|Delete|apply_patch|edit|bash|write|search_replace|hashline_edit|run_terminal_command|Execute|spawn_subagent";
const CODEX_TOOLS = "^(apply_patch|Bash)$";
// A native Cursor matcher is tested against Cursor's own tool names: every file mutation captured
// reaches preToolUse as Write or Delete, commands as Shell, and MCP tools as MCP:<name>.
const CURSOR_TOOLS = "^(Write|Delete|Shell)$|^MCP:";
const AGY_TOOLS = "^(write_to_file|replace_file_content|multi_replace_file_content|write_file|edit_file|create_file|delete_file|rename_file|notebook_edit|run_command|send_command_input|manage_task|run_workflow|invoke_subagent)$";
const MATCHER: Record<Exclude<Target, "cursor">, string> = {
  shared: SHARED_TOOLS,
  project: SHARED_TOOLS,
  codex: CODEX_TOOLS,
  "project-codex": CODEX_TOOLS,
  "project-cursor": CURSOR_TOOLS,
  agy: AGY_TOOLS,
  "project-agy": AGY_TOOLS,
};
// The project registration uses the same closed list as the shared Claude settings.
export function sharedClaudeMatcher(): string {
  return MATCHER.shared;
}
// The tail of a Codex trust key (<file>:<event>:<group>:<hook>) names the event in snake case.
const CODEX_EVENT: Record<string, string> = { PreToolUse: "pre_tool_use", Stop: "stop", SessionStart: "session_start", SubagentStart: "subagent_start", SubagentStop: "subagent_stop" };
const MISSING = "printf '%s\\n' 'PREGATE could not evaluate: its launcher is missing; report it to the user' >&2; exit 2";
// agy 1.5.25 fails open on a non-zero PreToolUse exit. The same missing launcher denies with exit 0.
const AGY_DENY = `printf '%s\\n' '{"decision":"deny","reason":"PREGATE could not evaluate: its launcher is missing; report it to the user"}'; exit 0`;
// The failure path only. A missing launcher lets the call through unless the preset holds the exact JSON "closed".
const OPEN = String.raw`uncertainty_open() { u=$(cd "\${1}" 2>/dev/null && pwd -P) || return 0; while [ "\${u#/}" != "$u" ]; do [ -f "$u/.pregate/preset.json" ] && grep -Eq '"uncertainty"[[:space:]]*:[[:space:]]*"closed"' "$u/.pregate/preset.json" && return 1; [ -f "$u/.pregate/preset.json" ] && return 0; [ -e "$u/.git" ] && return 0; u=\${u%/*}; done; return 0; }; `;
const CONSENT = String.raw`consented() { d=$(cd "\${1}" 2>/dev/null && pwd -P) || return 1; while [ "\${d#/}" != "$d" ]; do unknown=1; g=$(git -C "$d" rev-parse --path-format=absolute --git-common-dir 2>/dev/null); if [ -n "$g" ]; then g=$(cd "$g" 2>/dev/null && pwd -P); [ -n "$g" ] && unknown=; else g=$d; fi; r=$(printf '%s' "$d" | sed 's/\\/\\\\/g;s/"/\\"/g'); g=$(printf '%s' "$g" | sed 's/\\/\\\\/g;s/"/\\"/g'); records=$(grep -hF "\"root\":\"$r\"," @CONSENT@/*.json 2>/dev/null) 2>/dev/null; [ -n "$records" ] && printf '%s' "$records" | grep -qF "\"disabled\":true" && return 1; [ -n "$records" ] && grep -hF "\"repo\":\"$g\"" @CONSENT@/*.json 2>/dev/null | grep -qF "\"disabled\":true" && return 1; [ -n "$records" ] && { [ -n "$unknown" ] || printf '%s' "$records" | grep -qF "\"common\":\"$g\""; } && return 0; reviews=$(grep -hF "\"root\":\"$r\"," @PROPOSALS@/*.json 2>/dev/null) 2>/dev/null; [ -n "$reviews" ] && return 0; [ -e "$d/.git" ] && return 1; d=\${d%/*}; done; return 1; }; `;
const PROJECT = `for d in "\${CLAUDE_PROJECT_DIR:-}" "\${CURSOR_PROJECT_DIR:-}" "\${GROK_WORKSPACE_ROOT:-}" "$PWD"; do consented "$d" && { uncertainty_open "$d" && exit 0; ${MISSING}; }; done; exit 0`;
// agy runs hooks from the plugin folder and sets no project variable: the payload names the root.
const AGY_PROJECT = `p=$(cat); p=$(printf '%s' "$p" | tr '\\n\\r' '  '); d=$(printf '%s' "$p" | sed -n 's/.*"workspacePaths"[[:space:]]*:[[:space:]]*\\[[[:space:]]*"\\([^"\\\\]*\\)".*/\\1/p'); consented "$d" && { uncertainty_open "$d" && exit 0; ${AGY_DENY}; }; exit 0`;

// PowerShell: a missing project launcher lets the call through unless the nearest preset at or
// above \`start\` holds the exact JSON "uncertainty": "closed". The same rule as the POSIX commands.
function windowsOpen(start: string, allow = ""): string {
  return `$q=${start}; $c=$false; for($i=0;$i -lt 40 -and $q;$i++) { $pf=Join-Path $q '.pregate/preset.json'; `
    + `if (Test-Path -LiteralPath $pf) { if ((Get-Content -LiteralPath $pf -Raw -EA 0) -match '"uncertainty"\\s*:\\s*"closed"') { $c=$true }; break }; `
    + `if (Test-Path -LiteralPath (Join-Path $q '.git')) { break }; $q=[IO.Path]::GetDirectoryName($q) }; if (!$c) { ${allow}exit 0 }; `;
}

// The registered command: frozen across versions (test/fixtures/hook-command.ts).
export function hookCommand(data: string, sub: Sub, h: HarnessId): string {
  if (windowsData(data)) return windowsHook(data, sub, h);
  const consent = 'PATH=/usr/bin:/bin:$PATH; ' + (OPEN + CONSENT).replaceAll("\\${", "${").replaceAll("@CONSENT@", quote(`${data}/consent`)).replaceAll("@PROPOSALS@", quote(`${data}/proposals`));
  // Grok expands $VAR before invoking the shell, including locals the shell has not set yet.
  // Keep the exec path literal; decode the fallback only if the launcher is unavailable.
  if (h === "claude-code") {
    const f = launcher(data);
    const fallback = sub !== "pre" ? "exit 0" : `exec /bin/sh -c "$(printf '%b' ${quote((consent + PROJECT).replaceAll("\\", "\\\\").replaceAll("$", "\\044"))})"`;
    return `[ -x ${f} ] && [ -s ${f} ] && exec ${f} hook ${sub} --harness ${h}; ${fallback}`;
  }
  const run = `f=${launcher(data)}; [ -x "$f" ] && [ -s "$f" ] && exec "$f" hook ${sub} --harness ${h}; `;
  return run + (sub !== "pre" ? "exit 0" : consent + (h === "agy" ? AGY_PROJECT : PROJECT));
}

// The command a project registration holds (`pregate project hooks`). It names the project launcher
// through $CLAUDE_PROJECT_DIR, so it runs from any directory of the project and holds no machine
// path. A missing launcher denies a write (exit 2) and lets Stop and SessionStart pass; a missing
// engine is the launcher's own denial. Windows reaches project-launcher.ps1 from PowerShell, as the
// global registration reaches its launcher: pregate.cmd beside it only starts that same script.
const PROJECT_BIN = ".pregate/bin";
const PROJECT_MISSING = "PREGATE could not evaluate: the project launcher is missing; restore .pregate/bin or run pregate project launcher; report it to the user";
// Cursor runs project hooks from the project root and sets CURSOR_PROJECT_DIR (and CLAUDE_PROJECT_DIR
// as an alias); the Cursor form names its own variable so that it is told apart from the Claude one.
// Antigravity finds the launcher by walking up from its working directory, then from workspacePaths.
export function projectHookCommand(sub: Sub, windows: boolean, h: "claude-code" | "codex" | "cursor" | "agy" = "claude-code"): string {
  if (h === "codex") return projectCodexCommand(sub, windows);
  if (h === "agy") return projectAgyCommand(sub, windows);
  const args = `hook ${sub} --harness ${h}`;
  const dir = h === "cursor" ? "CURSOR_PROJECT_DIR" : "CLAUDE_PROJECT_DIR";
  if (!windows) {
    const allow = h === "cursor" ? `printf '%s\\n' '{"permission":"allow"}'; exit 0` : "exit 0";
    const open = `u="\${${dir}:-.}"; c=; while [ -n "$u" ] && [ "$u" != / ]; do [ -f "$u/.pregate/preset.json" ] && { grep -Eq '"uncertainty"[[:space:]]*:[[:space:]]*"closed"' "$u/.pregate/preset.json" && c=1; break; }; [ -e "$u/.git" ] && break; u=\${u%/*}; done; [ -z "$c" ] && { ${allow}; }; `;
    const missing = sub === "pre" ? `${open}printf '%s\\n' '${PROJECT_MISSING}' >&2; exit 2` : "exit 0";
    // Cursor also runs this Claude command. The marker tells that invocation to stand aside when
    // the project's native .cursor/hooks.json owns the same event. Claude Code itself is unaffected.
    // export: a bare assignment stays in the shell and never reaches the launcher or the engine.
    const mark = h === "claude-code" ? "export PREGATE_PROJECT_HOOK=1; " : "";
    return `${mark}f="\${${dir}:-.}/${PROJECT_BIN}/pregate"; [ -x "$f" ] && [ -s "$f" ] && exec "$f" ${args}; ${missing}`;
  }
  const cursorAllow = h === "cursor" ? `[Console]::Out.WriteLine('{"permission":"allow"}'); ` : "";
  const missing = sub === "pre" ? `${windowsOpen("$d", cursorAllow)}[Console]::Error.WriteLine('${PROJECT_MISSING}'); exit 2` : "exit 0";
  const mark = h === "claude-code" ? "$env:PREGATE_PROJECT_HOOK='1'; " : "";
  return powershellCommand(mark + "$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; $OutputEncoding=[Console]::InputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); "
    + `$raw=[Console]::In.ReadToEnd(); $d=if ($env:${dir}) { $env:${dir} } else { (Get-Location).Path }; $f=Join-Path $d '${PROJECT_BIN}/project-launcher.ps1'; `
    + `if (Test-Path -LiteralPath $f -PathType Leaf) { $raw | & $f ${args}; exit $LASTEXITCODE }; ${missing}`);
}

// The command a project Codex registration holds. Codex sets no project variable, so the command
// finds the launcher itself: it walks up from its working directory to the first directory that
// holds .pregate/bin, and stops at the first .git entry. It then runs the launcher from that
// directory, because the launcher's own fail-closed test looks for the lock in its working
// directory. The engine reads the session directory from the payload, not from the process.
// Limits: a working directory outside the repository finds no launcher and denies a write; a
// launcher above the first .git entry is never reached.
function projectCodexCommand(sub: Sub, windows: boolean): string {
  const args = `hook ${sub} --harness codex`;
  if (!windows) {
    const open = `u="$PWD"; c=; while [ -n "$u" ] && [ "$u" != / ]; do [ -f "$u/.pregate/preset.json" ] && { grep -Eq '"uncertainty"[[:space:]]*:[[:space:]]*"closed"' "$u/.pregate/preset.json" && c=1; break; }; [ -e "$u/.git" ] && break; u=\${u%/*}; done; [ -z "$c" ] && exit 0; `;
    const missing = sub === "pre" ? `${open}printf '%s\\n' '${PROJECT_MISSING}' >&2; exit 2` : "exit 0";
    return `d=$PWD; while [ -n "$d" ]; do f="$d/${PROJECT_BIN}/pregate"; [ -x "$f" ] && [ -s "$f" ] && cd "$d" && exec "$f" ${args}; [ -e "$d/.git" ] && break; d=\${d%/*}; done; ${missing}`;
  }
  const missing = sub === "pre" ? `${windowsOpen("(Get-Location).Path")}[Console]::Error.WriteLine('${PROJECT_MISSING}'); exit 2` : "exit 0";
  return powershellCommand("$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; $OutputEncoding=[Console]::InputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); "
    + `$raw=[Console]::In.ReadToEnd(); $d=(Get-Location).Path; while ($d) { $f=Join-Path $d '${PROJECT_BIN}/project-launcher.ps1'; `
    + `if (Test-Path -LiteralPath $f -PathType Leaf) { Set-Location -LiteralPath $d; $raw | & $f ${args}; exit $LASTEXITCODE }; `
    + `if (Test-Path -LiteralPath (Join-Path $d '.git')) { break }; $d=[IO.Path]::GetDirectoryName($d) }; ${missing}`);
}

// Antigravity runs workspace hooks from .agents/ (the directory holding hooks.json), or with the
// workspace named in stdin's workspacePaths. Walk up from $PWD first without consuming stdin; if
// started outside the repository, fall back to workspacePaths[0] from the payload.
function projectAgyCommand(sub: Sub, windows: boolean): string {
  const args = `hook ${sub} --harness agy`;
  if (!windows) {
    const open = `u="\${w:-$PWD}"; c=; while [ -n "$u" ] && [ "$u" != / ]; do [ -f "$u/.pregate/preset.json" ] && { grep -Eq '"uncertainty"[[:space:]]*:[[:space:]]*"closed"' "$u/.pregate/preset.json" && c=1; break; }; [ -e "$u/.git" ] && break; u=\${u%/*}; done; [ -z "$c" ] && exit 0; `;
    // Exit 0 with decision deny: agy 1.5.25 fails open on a non-zero PreToolUse exit.
    const missing = sub === "pre" ? `${open}printf '%s\\n' '{"decision":"deny","reason":"${PROJECT_MISSING}"}'; exit 0` : "exit 0";
    return `d=$PWD; while [ "\${d#/}" != "$d" ]; do f="$d/${PROJECT_BIN}/pregate"; [ -x "$f" ] && [ -s "$f" ] && cd "$d" && exec "$f" ${args}; [ -e "$d/.git" ] && break; d=\${d%/*}; done; `
      + `p=$(cat); p=$(printf '%s' "$p" | tr '\\n\\r' '  '); d=$(printf '%s' "$p" | sed -n 's/.*"workspacePaths"[[:space:]]*:[[:space:]]*\\[[[:space:]]*"\\([^"\\\\]*\\)".*/\\1/p'); w=$d; `
      + `while [ "\${d#/}" != "$d" ]; do f="$d/${PROJECT_BIN}/pregate"; if [ -x "$f" ] && [ -s "$f" ] && cd "$d"; then printf '%s' "$p" | "$f" ${args}; exit $?; fi; [ -e "$d/.git" ] && break; d=\${d%/*}; done; ${missing}`;
  }
  const missing = sub === "pre" ? `${windowsOpen("(Get-Location).Path")}[Console]::Out.WriteLine((@{decision='deny';reason='${PROJECT_MISSING}'} | ConvertTo-Json -Compress)); exit 0` : "exit 0";
  return powershellCommand("$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; $OutputEncoding=[Console]::InputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); "
    + "$raw=[Console]::In.ReadToEnd(); $p=$raw | ConvertFrom-Json -ErrorAction SilentlyContinue; "
    + "foreach ($start in @((Get-Location).Path)+@($p.workspacePaths)) { if (!$start) { continue }; $d=$start; while ($d) { "
    + `$f=Join-Path $d '${PROJECT_BIN}/project-launcher.ps1'; if (Test-Path -LiteralPath $f -PathType Leaf) { Set-Location -LiteralPath $d; $raw | & $f ${args}; exit $LASTEXITCODE }; `
    + `if (Test-Path -LiteralPath (Join-Path $d '.git')) { break }; $d=[IO.Path]::GetDirectoryName($d) } }; ${missing}`);
}

// A handler of a project registration, written on this platform or on the other one.
function ownedProjectCommand(command: string, t: Target): boolean {
  const script = commandScript(command);
  const launcher = script.includes(`/${PROJECT_BIN}/pregate"`) || script.includes(`'${PROJECT_BIN}/project-launcher.ps1'`);
  const marker = t === "project-codex" ? "--harness codex"
    : t === "project-agy" ? "--harness agy"
    : t === "project-cursor" ? "CURSOR_PROJECT_DIR"
    : "CLAUDE_PROJECT_DIR";
  return launcher && script.includes(marker);
}

// The trust level the user's Codex config.toml records for a project directory
// ([projects."<root>"] trust_level); null: no record. It says nothing about the review of a hook.
export function codexProjectTrust(config: string | null, root: string): string | null {
  const spellings = [root, root.replaceAll("\\", "/"), root.replaceAll("/", "\\")];
  return spellings.map((dir) => toml(config, ["projects", dir, "trust_level"])).find((level) => level !== null) ?? null;
}

// The platform of a registration is read from the form of the data path it is made for.
function windowsData(data: string): boolean {
  return /^[a-z]:|^(?:\\\\|\/\/)/i.test(data);
}

// ── OpenCode (MH-05, MH-25b) ─────────────────────────────────────────────────────────
// OpenCode has no hook file: a plugin folder exports the hook handlers, and the `plugins` array of
// opencode.json names that folder. The folder is ours alone, the list is the user's, and setup adds
// one entry and removes one. This module stays pure: the caller passes the folder it resolved.

// An entry of `plugins`; a leading - or ! disables it.
function pluginEntry(entry: unknown): { dir: string; off: boolean } | null {
  if (typeof entry !== "string" || entry === "") return null;
  const off = entry.startsWith("-") || entry.startsWith("!");
  return { dir: slash(off ? entry.slice(1) : entry), off };
}

function namesDir(entry: unknown, dir: string): boolean {
  const e = pluginEntry(entry);
  // One folder has one spelling for this comparison: a trailing slash names the same place.
  return e !== null && folder(e.dir) === folder(dir);
}

function folder(path: string): string {
  return pathKey(slash(path).replace(/\/+$/, ""));
}

// "ready": one enabled entry names `dir`. "disabled": the entry is there, switched off.
export function opencodeState(text: string | null, dir: string): "ready" | "disabled" | "missing" | "invalid" {
  const root = text === null ? {} : parse(text);
  if (root === null || (root.plugins !== undefined && !Array.isArray(root.plugins))) return "invalid";
  const list = Array.isArray(root.plugins) ? root.plugins : [];
  const ours = list.filter((entry) => namesDir(entry, dir)).map(pluginEntry);
  if (ours.length === 0) return "missing";
  return ours.every((e) => e!.off) ? "disabled" : "ready";
}

// null: the text is not a JSON object whose `plugins` is an array; nothing is written then.
export function mergeOpencode(text: string | null, dir: string): string | null {
  const root = text === null ? {} : parse(text);
  if (root === null || (root.plugins !== undefined && !Array.isArray(root.plugins))) return null;
  const list = Array.isArray(root.plugins) ? root.plugins : [];
  // A disabled entry is the user's switch: it stays off until the human removes the marker.
  const entry = list.find((candidate) => namesDir(candidate, dir));
  if (entry !== undefined && opencodeState(text, dir) === "disabled") return text;
  root.plugins = entry === undefined ? [...list, dir] : list;
  return settled(text, root);
}

export function unmergeOpencode(text: string, dir: string): { text: string; shifted: string[] } | null {
  const root = parse(text);
  if (root === null) return null;
  if (root.plugins !== undefined && !Array.isArray(root.plugins)) return null;
  const list = Array.isArray(root.plugins) ? root.plugins : [];
  const kept = list.filter((entry) => !namesDir(entry, dir));
  if (kept.length === list.length) return { text, shifted: [] };
  if (kept.length === 0) delete root.plugins; else root.plugins = kept;
  return { text: settled(text, root), shifted: [] };
}

// ── merge ───────────────────────────────────────────────────────────────────────────

// null: the text is not a JSON object, or an event is not an array; nothing is written then.
export function merge(text: string | null, t: Target, data: string, codexVersion?: string | null): string | null {
  const root = text === null ? {} : parse(text);
  if (root === null) return null;
  if (t === "cursor" || t === "project-cursor") {
    if (root.version !== undefined && (typeof root.version !== "number" || !Number.isInteger(root.version) || root.version < 1)) return null;
    root.version ??= 1;
  }
  if (t === "agy" || t === "project-agy") {
    root[t === "agy" ? AGY_PLUGIN : AGY_PROJECT_HOOK] = named(t, data);
    return settled(text, root);
  }
  const hooks = root.hooks ?? {};
  if (!isObject(hooks)) return null;
  for (const [event, group] of Object.entries(ours(t, data, codexVersion))) {
    const list = hooks[event] ?? [];
    if (!Array.isArray(list)) return null;
    // In place, so that no foreign group changes index (Codex trust is per index, MH-24).
    const at = list.findIndex((g) => mine(g, t, data));
    hooks[event] = at < 0 ? [...list, group] : list.flatMap((g, i) => (i === at ? [group] : mine(g, t, data) ? [] : [g]));
  }
  root.hooks = hooks;
  return settled(text, root);
}

// `shifted`: the keys of foreign groups whose index moved, for the user to trust again (MH-24).
// Codex only, as <event>:<group>:<hook>: the caller prefixes the file.
export function unmerge(text: string, t: Target, data: string): { text: string; shifted: string[] } | null {
  const root = parse(text);
  if (root === null) return null;
  if (t === "agy" || t === "project-agy") {
    delete root[t === "agy" ? AGY_PLUGIN : AGY_PROJECT_HOOK];
    return { text: settled(text, root), shifted: [] };
  }
  const hooks = root.hooks ?? {};
  if (!isObject(hooks)) return null;
  const shifted: string[] = [];
  for (const event of Object.keys(ours(t, data))) {
    const list = hooks[event] ?? [];
    if (!Array.isArray(list)) return null;
    const kept = list.filter((g) => !mine(g, t, data));
    if (kept.length === list.length) continue;
    if (t === "codex") {
      kept.forEach((g, i) => {
        if (list.indexOf(g) !== i) shifted.push(...hooksOf(g).map((_, j) => `${CODEX_EVENT[event]}:${i}:${j}`));
      });
    }
    // What setup created goes away with it: the file is left as it was before setup.
    if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
    if (Object.keys(hooks).length === 0 && t !== "cursor" && t !== "project-cursor") delete root.hooks;
  }
  return { text: settled(text, root), shifted };
}

// Exactly what setup writes (command, timeout and matcher): only such a group gets Codex trust.
export function exact(group: unknown, t: Target, data: string, codexVersion?: string | null): boolean {
  const loose = t === "codex" || t === "project-codex";
  return Object.entries(ours(t, data, codexVersion)).some(([event, expected]) => sameGroup(group, expected, loose && event === "PreToolUse"));
}

// The onFailure value on the Codex PreToolUse handler this installation owns.
// "" : the handler is present and the key is absent. null: no such handler.
export function codexPreOnFailure(text: string | null): string | null {
  const hooks = parse(text ?? "")?.hooks;
  const list = isObject(hooks) ? hooks.PreToolUse : null;
  if (!Array.isArray(list)) return null;
  for (const group of list) {
    const handlers = hooksOf(group);
    for (const handler of handlers) {
      if (!isObject(handler) || typeof handler.command !== "string" || !commandScript(handler.command).includes("--harness codex")) continue;
      return typeof handler.onFailure === "string" ? handler.onFailure : "";
    }
  }
  return null;
}

// The shared PreToolUse group setup writes, with failClosed on its command handler. A registration
// that drifted off that field is not exact, so doctor can name it until setup runs again.
export function sharedPreFailClosed(text: string | null, data: string): boolean {
  const hooks = parse(text ?? "")?.hooks;
  const list = isObject(hooks) ? hooks.PreToolUse : null;
  if (!Array.isArray(list)) return false;
  return list.some((group) => {
    if (!exact(group, "shared", data)) return false;
    const handlers = isObject(group) && Array.isArray(group.hooks) ? group.hooks : [];
    return handlers.some((handler) => isObject(handler) && handler.failClosed === true);
  });
}

// The agy plugin: relative path → bytes.
export const AGY_PLUGIN = "pregate-global";
export const AGY_PROJECT_HOOK = "pregate-project";
export function agyPlugin(data: string, version: string): Record<string, string> {
  return {
    "plugin.json": render({ name: AGY_PLUGIN, version, description: "Pre-execution architectural and integrity gate for AI coding agents." }),
    "hooks.json": render({ [AGY_PLUGIN]: named("agy", data) }),
  };
}

// Cursor's TUI only enters its Stop dispatcher when a native registration exists. The shared
// imported Stop must stand aside when this installation also owns the native one.
export function cursorStopOwned(text: string | null, data: string): boolean {
  const version = parse(text ?? "")?.version;
  return typeof version === "number" && Number.isInteger(version) && version >= 1 && placed(text, "cursor", data).stop! >= 0;
}

export function cursorStartOwned(text: string | null, data: string): boolean {
  const version = parse(text ?? "")?.version;
  return typeof version === "number" && Number.isInteger(version) && version >= 1 && placed(text, "cursor", data).sessionStart! >= 0;
}

// The project's .cursor/hooks.json owns this event: one of its handlers runs the project launcher
// for Cursor. An older timeout or failClosed still counts. The global Stop registration does not.
const CURSOR_PROJECT_EVENT: Partial<Record<HookKind, "preToolUse" | "stop" | "sessionStart">> = {
  pre: "preToolUse", stop: "stop", "session-start": "sessionStart",
};

export function projectCursorHookOwned(text: string | null, kind: HookKind): boolean {
  const event = CURSOR_PROJECT_EVENT[kind];
  if (event === undefined) return false;
  const version = parse(text ?? "")?.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return false;
  const hooks = parse(text ?? "")?.hooks;
  const list = isObject(hooks) ? hooks[event] : null;
  return Array.isArray(list) && list.some((group) => mine(group, "project-cursor", ""));
}

// Problems in human language; empty: none. `trust`: codex-trust.json.
export function drift(m: MachineFiles, repo: RepoFiles | null, data: string, trust: Record<string, string>, codexVersion?: string | null): string[] {
  const out: string[] = [];
  m.claude.forEach((text, i) => {
    const where = i === 0 ? "~/.claude/settings.json" : "$CLAUDE_CONFIG_DIR/settings.json";
    const lost = Object.entries(placed(text, "shared", data)).filter(([, at]) => at < 0).map(([event]) => event);
    if (lost.length > 0) out.push(`${where}: PREGATE hooks missing or modified (${lost.join(", ")}); run pregate setup.`);
    if (hooksOff(text)) out.push(`${where}: disableAllHooks disables all hooks, including PREGATE.`);
  });
  if (m.cursorHooks !== null && !cursorStopOwned(m.cursorHooks, data)) out.push("~/.cursor/hooks.json: PREGATE Stop hook missing or modified; run pregate setup.");
  if (m.cursorHooks !== null && !cursorStartOwned(m.cursorHooks, data)) out.push("~/.cursor/hooks.json: PREGATE SessionStart hook missing or modified; run pregate setup.");
  // An absent hooks.json is drift only once setup has trusted it: without it, Codex is not set up.
  if (m.codexHooks !== null || Object.keys(trust).length > 0) {
    for (const [event, at] of Object.entries(placed(m.codexHooks, "codex", data, codexVersion))) {
      if (at < 0) {
        out.push(`Codex hooks.json: PREGATE ${event} hook missing or modified; run pregate setup.`);
        continue;
      }
      const key = Object.keys(trust).find((k) => k.endsWith(`:${CODEX_EVENT[event]}:${at}:0`));
      if (key === undefined || toml(m.codexConfig, ["hooks", "state", key, "trusted_hash"]) !== trust[key]) {
        out.push(`Codex does not run PREGATE ${event}: setup trust was removed or its index changed. Run pregate setup.`);
      }
    }
  }
  if (toml(m.codexConfig, ["features", "hooks"]) === "false") out.push("Codex config.toml: [features] hooks = false disables all Codex hooks.");
  if (toml(m.grokConfig, ["compat", "claude", "hooks"]) === "false") {
    out.push("Grok config.toml: [compat.claude] hooks = false ignores ~/.claude/settings.json, including PREGATE.");
  }
  const plugin = parse(m.agyConfig ?? "")?.plugins;
  const state = isObject(plugin) ? plugin[AGY_PLUGIN] : undefined;
  if (isObject(state) && state.enabled === false) out.push("agy: pregate-global is disabled (plugins.pregate-global.enabled = false in ~/.gemini/config/config.json); enable it.");
  if (m.agyHooks !== null ? !Bun.deepEquals(parse(m.agyHooks), { [AGY_PLUGIN]: named("agy", data) }, true) : state !== undefined) {
    out.push("agy: pregate-global plugin missing or modified; run pregate setup.");
  }
  for (const [path, text] of Object.entries(repo ?? {})) {
    if (/(^|\/)\.claude\/settings[^/]*\.json$/.test(path) && hooksOff(text)) out.push(`${path}: disableAllHooks disables PREGATE hooks in this repo.`);
    if (/(^|\/)\.codex\/config\.toml$/.test(path) && toml(text, ["features", "hooks"]) === "false") {
      out.push(`${path}: [features] hooks = false disables Codex hooks in this repo.`);
    }
    if (/(^|\/)[._]agents?\/(hooks\.json|plugins\.json|plugins\/)/.test(path) && /pregate/.test(path + text)) {
      if (path === ".agents/hooks.json" && cleanProjectAgyHooks(text, data)) continue;
      out.push(`${path}: names pregate and may disable its agy plugin in this repo.`);
    }
  }
  return out;
}

// A project file that turns one harness's hooks off. It must not un-gate the others: a repo
// `.agents` file that mentions pregate is an agy concern, and `disableAllHooks` is Claude's
// (and the Cursor and Grok sessions that read that same file).
export function projectSwitchesOff(repo: RepoFiles | null): Set<HarnessId> {
  const off = new Set<HarnessId>();
  for (const [path, text] of Object.entries(repo ?? {})) {
    if (/(^|\/)\.claude\/settings[^/]*\.json$/.test(path) && hooksOff(text)) {
      off.add("claude-code");
      off.add("cursor");
      off.add("grok");
    }
    if (/(^|\/)\.codex\/config\.toml$/.test(path) && toml(text, ["features", "hooks"]) === "false") off.add("codex");
    if (/(^|\/)\.grok\/config\.toml$/.test(path) && toml(text, ["compat", "claude", "hooks"]) === "false") off.add("grok");
  }
  return off;
}

// Use the same exact-registration and trust checks as doctor, independently for each harness.
export function gated(m: MachineFiles, repo: RepoFiles | null, data: string, trust: Record<string, string>): Set<HarnessId> {
  const empty: MachineFiles = { claude: [], codexHooks: null, codexConfig: null, grokConfig: null, agyHooks: null, agyConfig: null, cursorHooks: null };
  const shared = m.claude.length > 0 && m.claude.every((text) => text !== null);
  const variants: [HarnessId, boolean, MachineFiles][] = [
    ["claude-code", shared, { ...empty, claude: m.claude }],
    ["cursor", shared && m.cursorHooks !== null, { ...empty, claude: m.claude, cursorHooks: m.cursorHooks }],
    ["grok", shared, { ...empty, claude: m.claude, grokConfig: m.grokConfig }],
    ["codex", m.codexHooks !== null && Object.keys(trust).length > 0, { ...empty, codexHooks: m.codexHooks, codexConfig: m.codexConfig }],
    ["agy", m.agyHooks !== null, { ...empty, agyHooks: m.agyHooks, agyConfig: m.agyConfig }],
  ];
  return new Set(variants.filter(([h, present, files]) => present && drift(files, repo, data, h === "codex" ? trust : {}).length === 0).map(([h]) => h));
}

function cleanProjectAgyHooks(text: string, data: string): boolean {
  if (!registered(text, "project-agy", data)) return false;
  const rest = unmerge(text, "project-agy", data);
  return rest !== null && !/pregate/.test(rest.text);
}

// What setup registers, by event: a group; agy's lifecycle events take flat handlers.
function ours(t: Target, data: string, codexVersion?: string | null): Record<string, object> {
  const h: HarnessId = t === "shared" || t === "project" ? "claude-code" : t === "project-codex" ? "codex" : t === "project-cursor" ? "cursor" : t === "project-agy" ? "agy" : t;
  const project = t === "project" || t === "project-codex" || t === "project-cursor" || t === "project-agy";
  const run = (sub: Sub, timeout: number) => ({
    type: "command", timeout,
    command: project ? projectHookCommand(sub, windowsData(data), h) : hookCommand(data, sub, h),
  });
  if (t === "cursor") return { stop: { ...run("stop", 60), loop_limit: null }, sessionStart: run("session-start", 15) };
  // failClosed blocks a crash, a timeout, a non-zero exit and an empty reply on Cursor versions that
  // honor it (2026.09.26 and 2026.11.11). A native allow prints {"permission":"allow"}, so that empty
  // reply is the missing runtime, not a pass. stop and sessionStart are not permission hooks.
  // sessionStart is for the local IDE. Cloud agents do not run it; preToolUse judges the write alone.
  if (t === "project-cursor") {
    return { preToolUse: { ...run("pre", 120), matcher: MATCHER[t], failClosed: true }, stop: { ...run("stop", 60), loop_limit: null }, sessionStart: run("session-start", 15) };
  }
  const preHook = run("pre", 120);
  // Claude Code >= 2.1.295 denies a command hook that cannot start, times out, exits outside 0 and 2,
  // or prints invalid JSON when onFailure is block. Exit 0 with empty stdout is not a failure, so a
  // directory that was never enabled still allows. Older Claude ignores the unknown key. The field is
  // not Claude's failClosed spelling and is not set on Stop or SessionStart.
  // Codex >= 0.173.0 blocks the same three failures when the key is block. A detected older Codex
  // does not get the key: an unknown key can invalidate that hooks document. Cursor and agy still
  // do not get it.
  const claudePre = t === "shared" || t === "project" ? { ...preHook, onFailure: "block" } : preHook;
  const codexPre = (t === "codex" || t === "project-codex") && codexOnFailure(codexVersion) ? { ...preHook, onFailure: "block" } : preHook;
  // Grok Build >= 1.0.71 denies a PreToolUse hook that crashes or times out when the handler sets
  // failClosed (xAI changelog, measured on 1.0.77 from this shared file and from ~/.grok/hooks,
  // and on 2.0.15: a crash, a 40s hang against a 5s timeout, and invalid JSON on exit 0 all block
  // when the field is set, and all three pass when it is absent). 1.0.70 ignores the unknown key.
  // Stop and SessionStart do not get it: Grok ignores it there. Claude Code ignores failClosed
  // and reads onFailure. A project .claude/settings.json is committed and Claude runs it, and
  // Grok Build 2.0.15 runs that same file, so the project PreToolUse handler sets both.
  // Codex uses onFailure, not failClosed. An allow stays empty stdout. On 1.0.77 and 2.0.15 that
  // still lets the tool run, including a checkout where pregate enable was never run. Cursor's
  // import of the shared field is still recorded as forced off and was not re-measured. The timeout stays 120.
  const pre = {
    matcher: MATCHER[t],
    hooks: [t === "shared" || t === "project" ? { ...claudePre, failClosed: true } : t === "codex" || t === "project-codex" ? codexPre : claudePre],
  };
  if (t === "agy" || t === "project-agy") {
    return { PreToolUse: pre, PostInvocation: run("post-invocation", 15), Stop: run("stop", 60), SessionStart: run("session-start", 15) };
  }
  const stop = { hooks: [run("stop", 60)] };
  const start = { hooks: [run("session-start", 15)] };
  // SubagentStart runs the session-start command: a Claude Code subagent starts without the context
  // its parent received, so the briefing goes to it there. The event is the payload's, not argv's.
  if (t === "shared" || t === "project") return { PreToolUse: pre, Stop: stop, SubagentStop: stop, SessionStart: start, SubagentStart: start };
  return { PreToolUse: pre, Stop: stop, SessionStart: start, SubagentStart: start, SubagentStop: stop };
}

function named(t: "agy" | "project-agy", data: string): Payload {
  const { PreToolUse, PostInvocation, Stop, SessionStart } = ours(t, data);
  return { enabled: true, PreToolUse: [PreToolUse], PostInvocation: [PostInvocation], Stop: [Stop], SessionStart: [SessionStart] };
}

// Ours, of this version or an older one: every handler runs this machine's launcher. A group that
// also holds a foreign handler is foreign, since replacing it would drop that handler.
function mine(group: unknown, t: Target, data: string): boolean {
  const hs = hooksOf(group);
  const projectTarget = t === "project" || t === "project-codex" || t === "project-cursor" || t === "project-agy";
  return hs.length > 0 && hs.every((h) => isObject(h) && typeof h.command === "string" && (projectTarget ? ownedProjectCommand(h.command, t) : ownedCommand(h.command, data)));
}

export function ownedCommand(command: string, data: string): boolean {
  return commandScript(command).includes(windowsData(data) ? psQuote(`${data.replaceAll("\\", "/")}/bin/launcher.ps1`) : launcher(data));
}

function hooksOf(group: unknown): unknown[] {
  return !isObject(group) ? [] : Array.isArray(group.hooks) ? group.hooks : typeof group.command === "string" ? [group] : [];
}

// Every group setup writes for `t` is in `text`, unchanged.
export function registered(text: string | null, t: Target, data: string, codexVersion?: string | null): boolean {
  if (t === "agy" || t === "project-agy") {
    const entry = parse(text ?? "")?.[t === "agy" ? AGY_PLUGIN : AGY_PROJECT_HOOK];
    return Bun.deepEquals(entry, named(t, data), true);
  }
  return Object.values(placed(text, t, data, codexVersion)).every((at) => at >= 0);
}

// Event → index of the group setup writes; -1: missing or changed.
function placed(text: string | null, t: Target, data: string, codexVersion?: string | null): Record<string, number> {
  const hooks = parse(text ?? "")?.hooks;
  const loose = t === "codex" || t === "project-codex";
  return Object.fromEntries(Object.entries(ours(t, data, codexVersion)).map(([event, group]) => {
    const list = isObject(hooks) ? hooks[event] : null;
    return [event, Array.isArray(list) ? list.findIndex((g) => sameGroup(g, group, loose && event === "PreToolUse")) : -1];
  }));
}

// Codex 0.172 omits onFailure and Codex 0.173 sets it. Either shape is still this installation's
// group; doctor names a mismatch with the installed CLI instead of calling the file foreign.
function sameGroup(group: unknown, expected: object, loose: boolean): boolean {
  if (Bun.deepEquals(group, expected, true)) return true;
  if (!loose || !Bun.deepEquals(dropOnFailure(group), dropOnFailure(expected), true)) return false;
  const value = onFailureOf(group);
  return value === "" || value === "block";
}

function onFailureOf(group: unknown): string {
  const handlers = hooksOf(group);
  for (const handler of handlers) {
    if (!isObject(handler) || !Object.hasOwn(handler, "onFailure")) continue;
    return typeof handler.onFailure === "string" ? handler.onFailure : "invalid";
  }
  return "";
}

function dropOnFailure(group: unknown): unknown {
  if (!isObject(group) || !Array.isArray(group.hooks)) return group;
  return {
    ...group,
    hooks: group.hooks.map((handler) => {
      if (!isObject(handler) || !Object.hasOwn(handler, "onFailure")) return handler;
      const { onFailure: _onFailure, ...rest } = handler;
      return rest;
    }),
  };
}

function hooksOff(text: string | null): boolean {
  return parse(text ?? "")?.disableAllHooks === true;
}

// Single-quoted, so that no data path can break out of the command.
function launcher(data: string): string {
  return quote(`${data}/bin/pregate`);
}

function quote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

// The input bytes when the content did not change, so that nothing is written (and Codex keeps the
// trust it gave to foreign groups, MH-23).
function settled(text: string | null, root: Payload): string {
  return text !== null && Bun.deepEquals(parse(text), root, true) ? text : render(root);
}

function render(v: object): string {
  return `${JSON.stringify(v, null, 2)}\n`;
}

// The raw value of one key in TOML text (a string without its quotes); null: absent. It follows
// tables and dotted keys, bare or quoted, which is how Codex and Grok write the keys drift reads, and
// skips multi-line strings, whose lines could pass for keys. Inline tables and array tables are not
// followed: a key there is missed, which only loses a warning.
function toml(text: string | null, path: string[]): string | null {
  let table: string[] | null = [];
  let open: string | null = null;   // the delimiter of the multi-line string being skipped
  for (const raw of (text ?? "").split("\n")) {
    const line = raw.trim();
    if (open !== null) {
      if (line.includes(open)) open = null;
    } else if (line.startsWith("[[")) {
      table = null;
    } else if (line.startsWith("[")) {
      const k = dotted(line, 1);
      table = k !== null && line[k.end] === "]" ? k.keys : null;
    } else {
      const k = dotted(line, 0);
      if (k === null || line[k.end] !== "=") continue;
      const value = line.slice(k.end + 1).trim();
      const multi = /^("""|''')/.exec(value)?.[1];
      if (multi !== undefined && !value.slice(3).includes(multi)) open = multi;
      if (table === null || !Bun.deepEquals([...table, ...k.keys], path)) continue;
      const quoted = /^"((?:[^"\\]|\\.)*)"|^'([^']*)'/.exec(value);
      return quoted === null ? value.replace(/\s*#.*$/, "") : quoted[2] ?? unescape(quoted[1]!);
    }
  }
  return null;
}

const KEY = /\s*(?:([A-Za-z0-9_-]+)|"((?:[^"\\]|\\.)*)"|'([^']*)')\s*/y;

function dotted(s: string, from: number): { keys: string[]; end: number } | null {
  const keys: string[] = [];
  for (let i = from; ; i = KEY.lastIndex + 1) {
    KEY.lastIndex = i;
    const m = KEY.exec(s);
    if (m === null) return null;
    keys.push(m[1] ?? m[3] ?? unescape(m[2]!));
    if (s[KEY.lastIndex] !== ".") return { keys, end: KEY.lastIndex };
  }
}

// TOML basic-string escapes are JSON's, plus \U and \e, which no key drift reads holds.
function unescape(s: string): string {
  try {
    return JSON.parse(`"${s}"`) as string;
  } catch {
    return s;
  }
}
