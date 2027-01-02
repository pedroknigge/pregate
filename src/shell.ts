import { basename, posix, win32 } from "node:path";
import { absolutePath, matches, pathKey, PROTECTED_NAMES, REQUESTS, slash } from "./paths.ts";
import type { Cause, Edit, HarnessId } from "./types.ts";
import { pregateControlCause } from "./control.ts";
import { nodeInspection, pythonInspection } from "./python-inspection.ts";

// Executable names each supported harness is launched as. `claude` and `cursor-agent` stay in the
// list because status and the shell guard already look those up. Any one of a harness's names being
// gated means every alias is: `claude` and `claude-code` are the same installation.
export const HARNESS_NAMES: Record<HarnessId, readonly string[]> = {
  "claude-code": ["claude", "claude-code"],
  codex: ["codex"],
  cursor: ["cursor-agent", "agent", "cursor"],
  grok: ["grok"],
  agy: ["agy", "antigravity"],
  opencode: ["opencode", "opencode-ai"],
  fx: ["fx"],
};

// Recognized CLIs that PREGATE cannot register. Launching one is not denied. Their message says so
// instead of inventing a `pregate setup` step that would not gate them.
const UNGATED_HARNESSES: readonly string[] = [
  "gemini", "gemini-cli", "qwen", "qwen-code", "copilot", "kilo", "kilocode", "amp", "cline", "junie",
  "kiro-cli", "droid", "auggie", "aider", "aider-chat",
];

const ID_BY_NAME = new Map<string, HarnessId>(
  (Object.entries(HARNESS_NAMES) as [HarnessId, readonly string[]][]).flatMap(([id, names]) => names.map((name) => [name, id])),
);

function harnessIdOf(name: string): HarnessId | null {
  return ID_BY_NAME.get(name) ?? null;
}

// Help must exit before any command can inspect or change installation/project state.
const HELP_COMMANDS = new Set([
  "check", "audit", "promote", "fitness", "scan", "demo", "report", "feedback", "storage", "dispute", "issue", "pack", "explain",
  "preset", "rules", "rules test", "rules draft", "rules add", "status", "approve", "enable", "disable", "install", "prepare", "project", "project launcher", "project hooks", "project setup", "setup", "update", "uninstall", "doctor", "skills", "skills doctor", "skills install", "guide", "session", "session rebase",
  "ci", "ci detect", "ci status", "ci wait", "import", "import arkgate",
  "preset apply", "preset compile", "preset diagnose", "preset show", "preset schema", "preset request-schema",
  "pack list", "pack show", "pack init", "pack add", "pack apply", "pack restore", "pack update", "pack enable", "pack disable", "pack remove",
  "fitness status", "fitness run", "fitness plan", "fitness fingerprint", "fitness bind", "issue list", "issue draft", "issue show", "issue submit",
  "feedback list", "feedback draft", "feedback show", "feedback apply", "storage inspect", "storage prune", "storage recover", "storage show", "storage apply",
]);

export function commandHelp(args: string[]): boolean {
  return ["--help", "-h"].includes(args.at(-1) ?? "")
    && (args.length === 1 || HELP_COMMANDS.has(args.slice(0, -1).join(" ")));
}

// Shell guard (§4.2): a heuristic over one permissive lexer for POSIX shells and PowerShell. It
// denies a command only when the text acts on PREGATE itself: `.pregate/`, the contract, lock,
// config and baseline files, PREGATE's own hook entries, `pregate enable` / `pregate disable`,
// an approval-forging variable, or a git hook bypass when the installed hook is PREGATE's.
// A source edit (`sed -i src/a.ts`, `echo > src/a.ts`, `git checkout -- file`) is not one of those:
// source gating belongs to the edit tools, and the guard says nothing about it. Unfinished syntax
// and a token the heuristic does not classify are not a cause either. Stop, pre-commit and CI see
// the resulting tree. The few literal write targets the guard knows are shown to `inScope`, which
// is how the gate learns that the command reaches another root.

// `inScope`: asked for each literal file the guard knows the command writes. The answer is not used.
// `touched`: whether a path the guard asked about (isProtected or inScope) reached a root.
export interface GuardContext {
  launcher: string | null; isProtected: (abs: string) => boolean; inScope: (abs: string) => boolean;
  touched: () => boolean;
  gated?: Pick<ReadonlySet<string>, "has">;
  engines?: string;
  policyRead?: (abs: string, kind: "admitted" | "inspect" | "inventory") => boolean;
  configurationRead?: (abs: string) => boolean;
  // Whether a path is the skill file that setup installed for the agent to read.
  skillRead?: (abs: string) => boolean;
  home?: string;   // what `~` and `$HOME` spell in a command that only reads
  // Reads one literal script for pregate control commands. The shell layer supplies it; the core does not open files.
  readControlFile?: (path: string) => Cause | null;
  // Reads script bytes for sink and control scanning without the lexer importing the filesystem.
  readScriptFile?: (path: string) => { kind: "text"; text: string } | { kind: "native" } | { kind: "admin" } | { kind: "missing" } | { kind: "unreadable" };
  // Resolves a bare command name on PATH. The shell layer supplies it; the core does not read the environment.
  commandPath?: (name: string) => string | null;
  // Whether a program found on PATH lies outside every project root the guard knows: an installed
  // tool, not project code. Without it every script found on PATH is read like a project script.
  outsideRoots?: (abs: string) => boolean;
  // Set when a shell-admin denial should replace the generic sentence: a skipped git hook or a
  // human-only pregate enable/disable. Absent in callers that only need the cause.
  shellDetail?: { text: string | null };
  // The files a git command that moves history or the worktree would change (`args` from the
  // subcommand on), or null when they cannot be known. Without it such a command is not judged.
  // `worktree` paths are edits when they are in scope. `index` paths deny only when protected.
  // A clean checkout of an existing branch reports its files on `index` only.
  gitChanges?: (cwd: string, args: string[]) => GitChanges | null;
  // True when this checkout's git hook is the one pregate installed. Absent means it is not.
  pregateGitHook?: (cwd: string) => boolean;
}
export interface GitChanges { worktree: string[]; index: string[] }
// `machineOnly`: neither the cwd nor the session reached a root (MH-17). `held`: the first cause
// that applies only with a root, kept while the rest of the command is read. `origin`: the call's
// cwd, where a command whose cwd is unknown most likely runs. `bound`: the variables the command
// line binds POSIX-style, shared by its nested scripts. `alone`: the command line is one command.
// `prints`: what the command prints reaches no other command. `again`: the line asks for the last
// word of a command (`$_`), so a word that only seems to be text can be an operand.
type Ctx = GuardContext & { machineOnly: boolean; harness: HarnessId; held: Cause | null; origin: string; guideInspection: boolean; configurationInspection: boolean;
  vars: Map<string, string>; pendingProtected: Set<string>; bound: Set<string>; ciSet: boolean; direct: boolean; alone: boolean; prints: boolean; again: boolean };

// What denies in any session: the machine's protected paths (isProtected answers which), what
// switches off the hooks of every repo, and an agent granting itself approval. The rest needs a
// path of the command to reach a root.
const ALWAYS: ReadonlySet<Cause> = new Set<Cause>(["protected-path", "hook-switch", "approval"]);

function controlFile(ctx: Ctx, path: string | null): Cause | null {
  return path === null || path === "" ? null : ctx.readControlFile?.(path) ?? null;
}

const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "fish", "powershell", "pwsh"]);
const SCRIPT_EXT: [RegExp, string][] = [
  [/\.(?:cjs|mjs|jsx|js|ts|tsx|mts|cts)$/i, "node"],
  [/\.pyw?$/i, "python"],
  [/\.(?:rb|ru)$/i, "ruby"],
  [/\.(?:pl|pm)$/i, "perl"],
  [/\.php$/i, "php"],
  [/\.(?:sh|bash|zsh|ksh)$/i, "sh"],
  [/\.ps1$/i, "powershell"],
];
const ARCHIVES = new Set(["tar", "gtar", "bsdtar"]);
// What a shell runs itself and never looks up on PATH. macOS ships `/usr/bin/cd`, `/usr/bin/type`
// and their siblings as scripts for `env` and `find -exec`; `cd src` does not run them.
const BUILTINS = new Set(["alias", "bg", "cd", "command", "echo", "false", "fc", "fg", "getopts", "hash", "jobs", "kill", "printf", "pwd", "read", "test", "true", "type",
  "ulimit", "umask", "unalias", "wait", "["]);
// Bun reads these first words as its own subcommands, never as a script file of that name.
const BUN_SUBCOMMANDS = new Set(["add", "audit", "build", "c", "create", "exec", "i", "info", "init", "install", "link", "outdated", "patch", "pm", "publish", "remove", "rm",
  "run", "test", "unlink", "update", "upgrade", "why", "x"]);
const FIXERS = new Set(["prettier", "eslint", "ruff", "biome", "gofmt", "rustfmt", "clang-format"]);

function inferScriptInterpreter(path: string, text: string): string {
  const file = basename(path).toLowerCase();
  for (const [re, name] of SCRIPT_EXT) if (re.test(file)) return name;
  const shebang = /^#![^\n]*/.exec(text)?.[0]?.toLowerCase() ?? "";
  if (/\b(node|nodejs|bun|deno)\b/.test(shebang)) return "node";
  if (/\bpython/.test(shebang)) return "python";
  if (/\bperl\b/.test(shebang)) return "perl";
  if (/\b(ruby|php)\b/.test(shebang)) return shebang.includes("php") ? "php" : "ruby";
  if (/\b(bash|sh|zsh|dash|ksh|fish)\b/.test(shebang)) return "sh";
  if (/\b(pwsh|powershell)\b/.test(shebang)) return "powershell";
  return "sh";
}

// A literal script file an interpreter or shell runs: control text, then a literal write into a
// protected path, like inline code. A file that cannot be read is not a cause.
function scriptFile(ctx: Ctx, path: string, interpreter: string, cwd: string | null): Cause | null {
  const control = controlFile(ctx, path);
  if (control !== null) return control;
  const read = ctx.readScriptFile?.(path) ?? { kind: "missing" as const };
  if (read.kind !== "text") return null;
  const lang = interpreter.replace(/^python[\d.]*$/, "python").replace(/^nodejs$/, "node");
  if (SHELL_INTERPRETERS.has(lang)) {
    const src = lang === "powershell" && read.text.includes("\\") ? read.text.replace(/\\(?=[\w.-])/g, "/") : read.text;
    return nestedScript(src, cwd, ctx);
  }
  // A node, python, ruby, perl or php file is allowed unless it names a literal write into a
  // protected path. Importing a file-system module is not that write.
  return programWrites(read.text, cwd, ctx);
}

// A path command (`./run`, `scripts/deploy.sh`) is read where it is spelled. A bare name is resolved
// on PATH and, when that file is a script, scanned the same way. A native executable is not a script.
function namedScript(head: Word, name: string, cwd: string | null, ctx: Ctx): Cause | null {
  const scripted = /\.(?:sh|bash|zsh|ksh|cjs|mjs|jsx|js|ts|tsx|mts|cts|pyw?|rb|pl|pm|php|ps1)$/i.test(name) || /[\\/]/.test(head.text);
  if (scripted) {
    if (/[\\/]/.test(head.text)) {
      const resolved = resolve(cwd, head.text);
      if (resolved === null) return null;
      const peek = ctx.readScriptFile?.(resolved) ?? { kind: "missing" as const };
      if (peek.kind === "native") return null;
      const interp = peek.kind === "text" ? inferScriptInterpreter(resolved, peek.text) : inferScriptInterpreter(resolved, "");
      return scriptFile(ctx, resolved, interp, cwd);
    }
  }
  if (/[\\/]/.test(head.text) || ctx.commandPath === undefined || head.text === "" || head.text.includes("\0") || BUILTINS.has(head.text)) return null;
  const found = ctx.commandPath(head.text);
  if (found === null || found === "") return null;
  // An installed tool that is a script (`npm`, `npx`, `pip`) uses the file system by its nature,
  // like the native tools that are not read at all. It is read for control commands only. A script
  // on PATH that lies inside a project (`node_modules/.bin`, a linked project file) is project code.
  if (ctx.outsideRoots?.(found) === true) return controlFile(ctx, found);
  const peek = ctx.readScriptFile?.(found) ?? { kind: "missing" as const };
  if (peek.kind === "native") return null;
  const interp = peek.kind === "text" ? inferScriptInterpreter(found, peek.text) : "sh";
  return scriptFile(ctx, found, interp, cwd);
}

// `literal`: no expansion happens, so `text` is the exact argument. `subs`: nested scripts
// ($(…), `…`, <(…), >(…)) that run too and are analyzed on their own. `blocks`: the bodies of
// `{…}` words, which only PowerShell runs (script blocks); a POSIX shell expands them as text.
// `file`: the literal path a `<` redirection reads stdin from; a script fed that way is scanned
// for pregate control commands when a shell or an interpreter runs it.
// `open`: a quote or an expansion never ends, so the shell refuses the line. `inexact`: `text` may
// differ from the argument every POSIX shell passes (a backslash inside double quotes, `$"…"`, an
// unquoted character zsh or bash reads in its own way). The guard ignores both; literalWrites does not.
interface Word { text: string; literal: boolean; subs: string[]; blocks?: string[]; file?: string; open?: true; inexact?: true }
// `stdin`: the text a heredoc or a here-string feeds to the command. `fd`: the descriptor as
// written, "" for the default one. `body`: how a heredoc reads, once its terminator is found.
interface Redir { op: string; fd: string; target: Word; stdin: Word | null; body?: "literal" | "expands" }
// A simple command and the operator that ends it. `keyword`: a reserved word before it was dropped.
interface Command { words: Word[]; redirs: Redir[]; op: string; grouped: boolean; keyword?: true }
type Flag = [name: string, value: Word | undefined];

// A target that exists but cannot be named: files fed by xargs, a download's remote name, a patch.
const UNKNOWN: Word = { text: "", literal: false, subs: [] };
// Input from a file, which is not read: nothing to analyze.
const UNREAD: Word = { text: "", literal: true, subs: [] };

const META = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"]);
const OPS = ["&&", "||", "|&", ";", "&", "|", "(", ")"];
// `<(` and `>(` are process substitutions, not redirections.
const REDIR = /(\d+|\{\w+\})?(&>>|&>|>>|>\||>&|>|<<<|<<-|<<|<>|<&|<)(?!\()[ \t]*/y;
const WRITE_REDIRS = new Set([">", ">>", ">|", "&>", "&>>", "<>", ">&"]);
const DATA_REDIRS = new Set(["<<", "<<-", "<<<"]);
const ASSIGNMENT = /^([A-Za-z_]\w*)=/;
// Unquoted characters every POSIX shell passes unchanged.
const PLAIN = /[\w./,:+@%-]/;
const PIECES = /[^\w./@+~%-]+/;

const HARNESS = /(^|[/@])(claude|claude-code|codex|grok|gemini|gemini-cli|qwen|qwen-code|copilot|cursor|cursor-agent|agy|antigravity|aider|aider-chat|opencode|opencode-ai|fx|kilo|kilocode|amp|cline|junie|kiro-cli|droid|auggie)(@[^/]*)?(\/|$)/;
// orca, orca-dev, orca-ide, agent-browser and agent-desktop drive a browser or a desktop.
// They are not harnesses. hostPolicy judges their subcommands. Do not add those names here.
// Git takes any unambiguous prefix of a long option: `--no-veri` is the shortest --no-verify.
// `core.hooksPath` is a hook switch when a command sets it. A read-only `git config` query names
// that key and is not one; `readOnlyGitConfig` is the only exemption (issue 114).
const ADMIN_WORD = /--no-veri|core\.hookspath/i;
const GIT_SWITCH = /^(HUSKY|HUSKY_SKIP_HOOKS|LEFTHOOK|SKIP|PRE_COMMIT_ALLOW_NO_CONFIG|GIT_CONFIG\w*|KILO_PURE)$/;
// A harness run without the user's configuration runs without PREGATE (MH-17, MH-29). Specific
// flags first (verbatim, so help text and config keys match). Generic disable and bypass flags
// match a whole argv word, including `--flag=value`, so a renamed bypass flag is still caught.
// A path or a script name that merely contains those words (`src/disable-hooks.ts`,
// `npm run disable-hooks`) is an ordinary command. Bare stems without the leading dashes are
// a hook switch only on a harness command. Refresh the list when a new Claude Code, Codex,
// Cursor, Grok or OpenCode release ships a hooks-related flag (`test/shell.test.ts`).
const HOOK_WORD = /--ignore-user-config|--setting-sources|--settings|disableallhooks|features\.hooks|--dangerously-bypass-hook-trust|compat\.claude\.hooks/i;
const HOOK_FLAG = /^--(?:no-hooks|skip-hooks|disable[-_]?hooks?|hooks?[-_]?off|bypass[-_]?hooks?)(?:=.*)?$/i;
const HOOK_STEM = /^(?:--)?(?:no-hooks|skip-hooks|disable[-_]?hooks?|hooks?[-_]?off|bypass[-_]?hooks?)(?:=.*)?$/i;
// Names that forge approval, reveal a test answer, or accept a loosened contract. They match
// PREGATE_\w+ below, so callers check this first and report `approval` instead of `hook-switch`.
const APPROVAL_VAR = /^PREGATE_(?:UNATTENDED_APPROVAL|TESTING|TEST_ANSWER|ACCEPT_CONTRACT)$/;
const HOOK_SWITCH = /^(HOME|USERPROFILE|LOCALAPPDATA|APPDATA|XDG_\w+|PREGATE_\w+|GROK_CLAUDE_HOOKS_ENABLED|CODEX_HOME|GROK_HOME|CLAUDE_CONFIG_DIR)$/;

function variableCause(name: string): "approval" | "hook-switch" | null {
  if (APPROVAL_VAR.test(name)) return "approval";
  return HOOK_SWITCH.test(name) ? "hook-switch" : null;
}
// Real flags that skip a harness's permissions or approvals. They are options, never prompt text:
// `claude -p "--yolo"` is a prompt, `claude --yolo` is the flag.
const SKIP_PERMISSION = /^(--dangerously-skip-permissions|--yolo|--dangerously-bypass-approvals-and-sandbox|--dangerously-bypass-hook-trust)$/i;
// Replacing the config file, or naming a plugin directory, leaves the installed hooks behind.
// `-c` is a single override and is a hook switch only when that override names hooks.
const HARNESS_CONFIG_FILE = new Set(["--config", "--config-file", "--plugins-path", "--plugin-dir"]);
const HARNESS_PROMPT = new Set(["-p", "--print", "--prompt"]);
// Flags whose next word is a value, not a hook subcommand and not a prompt to scan.
const HARNESS_VALUE = new Set(["-p", "--print", "--prompt", "--model", "-m", "--output-format", "--resume", "--session-id",
  "--permission-mode", "--add-dir", "--append-system-prompt", "--system-prompt"]);
const LAUNCH_MODE = /^(exec|run|e|x|review|resume|chat|prompt)$/i;
// pregate subcommands that change what every harness runs.
const MACHINE = /^(prepare|setup|update|uninstall)$/;
// Variables that name a protected folder whatever their value: read as the folder they default to,
// the spelling machineGlobs protects at any depth.
const SPELLED: Record<string, string> = {
  HOME: "~", CODEX_HOME: "~/.codex", GROK_HOME: "~/.grok", CLAUDE_CONFIG_DIR: "~/.claude",
  XDG_DATA_HOME: "~/.local/share", XDG_STATE_HOME: "~/.local/state",
  USERPROFILE: "~", LOCALAPPDATA: "~/AppData/Local", APPDATA: "~/AppData/Roaming",
};
const VARIABLE = /(^|[=:])\$(?:\{(\w+)\}|(\w+))(?=\/|$)/g;
// Reserved words before a command, which runs all the same; `}` closes a group read in line.
const KEYWORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "coproc", "}"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "fish"]);
const EDITORS = new Set(["ed", "ex", "vi", "vim", "nvim", "nano", "emacs"]);
const EXPORTS = new Set(["export", "declare", "typeset", "readonly", "local"]);
const CD = new Set(["cd", "pushd", "popd", "chdir", "set-location", "sl", "push-location", "pop-location"]);

// Options that take a value, per command whose operands are another command or a script. The
// package runners (`npm exec`, `pnpm dlx`…) take npx's.
const WRAPPERS = new Map<string, string[]>([
  ["env", ["-u", "--unset", "-S", "--split-string", "-C", "--chdir"]], ["command", []], ["builtin", []], ["exec", ["-a"]],
  ["nohup", []], ["time", []], ["nice", ["-n", "--adjustment"]], ["stdbuf", ["-i", "-o", "-e"]], ["doas", ["-u", "-C"]],
  ["sudo", ["-u", "-g", "-C", "-D", "-h", "-p", "-R", "-r", "-T", "-t", "-U", "--user", "--group", "--close-from", "--chdir",
    "--host", "--prompt", "--chroot", "--role", "--command-timeout", "--type", "--other-user"]],
  ["timeout", ["-s", "--signal", "-k", "--kill-after"]],
  ["xargs", ["-I", "-J", "-L", "-n", "-P", "-s", "-d", "-E", "-a", "-R", "-S", "--max-args", "--max-procs", "--max-chars",
    "--delimiter", "--arg-file", "--process-slot-var"]],
  ["npx", ["-p", "--package", "-c", "--call"]], ["bunx", ["-p", "--package"]], ["pnpx", []], ["uvx", ["--from", "--with"]],
]);
const RUNNERS = new Set(["npm exec", "npm x", "pnpm dlx", "pnpm exec", "yarn dlx", "yarn exec", "bun x", "pipx run"]);

// The flag that gives inline code, per interpreter.
const NODE = /^(-[A-Za-z]*[ep]|--eval|--print)$/;
const INTERPRETERS = new Map<string, RegExp>([
  ["python", /^-[A-Za-z]*c$/], ["node", NODE], ["nodejs", NODE], ["bun", NODE], ["deno", /^eval$/], ["php", /^-r$/],
  ["perl", /^-[A-Za-z0-9]*[eE]$/], ["ruby", /^-[A-Za-z]*e$/],
]);

// PowerShell separates paths with `\`, which a POSIX shell reads as an escape: a command with one
// is read both ways, and either reading may deny. Codex 0.166.0 reports the command's resolved
// workdir in `cwd` (openai/codex#57198), so a relative path resolves there, including a subfolder
// or a directory outside the session. A non-literal `cd` still makes the directory unknown.
export function guard(command: string, cwd: string, context: GuardContext & { machineOnly: boolean; harness: HarnessId }): Cause | null {
  const ctx: Ctx = { ...context, held: null, origin: cwd, guideInspection: isolatedGuideInspection(command), configurationInspection: isolatedConfigurationInspection(command),
    vars: new Map(), pendingProtected: new Set(), bound: new Set(), ciSet: false, direct: true, alone: true, prints: !LINE_OUTPUT.test(command), again: LAST_WORD.test(command) };
  const cause = script(command, cwd, ctx) ?? (command.includes("\\") ? script(command.replace(/\\(?=[\w.-])/g, "/"), cwd, ctx) : null);
  if (cause !== null) return cause;
  return ctx.held !== null && ctx.touched() ? ctx.held : null;
}

// A single literal cat call has no executable filter, expansion, wrapper or output destination.
function isolatedConfigurationInspection(source: string): boolean {
  if (source.length > 8192 || !/^cat[ \t]+/.test(source.trimStart())) return false;
  const calls = lex(source);
  const call = calls[0];
  if (calls.length !== 1 || call === undefined || call.op !== ";" || call.redirs.length !== 0 || call.words[0]?.text !== "cat") return false;
  const args = call.words.slice(call.words[1]?.text === "--" ? 2 : 1);
  return args.length > 0 && args.length <= 32 && call.words.every(word => word.literal && word.subs.length === 0)
    && args.every(word => word.text !== "-" && !word.text.startsWith("-"));
}

// Literal paths this command names, including redirect targets and substitutions. The caller
// decides which of them are enforced. A non-literal target is omitted.
export function literalPaths(command: string, cwd: string): string[] {
  const found: string[] = [];
  const pending = [command];
  const seen = new Set<string>();
  while (pending.length > 0 && seen.size < 32) {
    const source = pending.pop()!;
    if (seen.has(source)) continue;
    seen.add(source);
    for (const call of lex(source)) {
      const words = [...call.words, ...call.redirs.map((redir) => redir.target)];
      for (const word of words) {
        if (word.subs.length > 0) pending.push(...word.subs);
        if (!word.literal || word.text === "" || word.text.startsWith("-")) continue;
        const abs = resolve(cwd, word.text);
        if (abs !== null) found.push(abs);
      }
    }
  }
  return found;
}

// The guide can act on another project from a neutral cwd. Reuse the shell lexer so
// quote splicing, escaped letters and line continuations cannot evade guard loading.
// This is only a loading hint: quoted data can also match and is decided by guard().
export function guideCommandMention(command: string): boolean {
  const pending = [command, ...(command.includes("\\") ? [command.replace(/\\(?=[\w.-])/g, "/")] : [])], seen = new Set<string>();
  while (pending.length) {
    const source = pending.pop()!;
    if (seen.has(source)) continue;
    seen.add(source);
    for (const call of lex(source)) {
      for (const [index, word] of call.words.entries()) {
        const name = basename(slash(word.text)).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
        const next = call.words[index + 1];
        if (name === "pregate" && (next === undefined || !next.literal || next.text === "guide")) return true;
        pending.push(...word.subs, ...word.blocks ?? []);
        if (/[\s'"\\]/.test(word.text)) pending.push(word.text);
      }
      for (const redir of call.redirs) {
        pending.push(...redir.target.subs);
        if (redir.stdin !== null) pending.push(redir.stdin.text);
      }
    }
  }
  return false;
}

// ── Lexer ─────────────────────────────────────────────────────────────────────────

// Index of `s` in `src` from `i`; src.length if absent.
function upTo(src: string, s: string, i: number): number {
  const k = src.indexOf(s, i);
  return k < 0 ? src.length : k;
}

// Index of the `q` that ends a quote whose text starts at `i`, skipping backslash escapes.
function endQuote(src: string, i: number, q: string): number {
  while (i < src.length && src[i] !== q) i += src[i] === "\\" ? 2 : 1;
  return i;
}

// Index of the `end` that closes an `open` already consumed, skipping quotes; src.length if none.
function close(src: string, i: number, open: string, end: string): number {
  for (let depth = 1; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") i++;
    else if (c === "'") i = upTo(src, "'", i + 1);
    else if (c === '"') i = endQuote(src, i + 1, '"');
    else if (c === open) depth++;
    else if (c === end && --depth === 0) return i;
  }
  return src.length;
}

// The $(…) and `…` inside text the lexer keeps whole (${…}, $((…)), [[ ]], (( )), the body of a
// heredoc whose delimiter is unquoted): they run all the same.
function substitutions(text: string): string[] {
  const subs: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith("$(", i) && text[i + 2] !== "(") {
      const end = close(text, i + 2, "(", ")");
      subs.push(text.slice(i + 2, end));
      i = end;
    } else if (text[i] === "`") {
      const end = upTo(text, "`", i + 1);
      subs.push(text.slice(i + 1, end));
      i = end;
    }
  }
  return subs;
}

function readWord(src: string, start: number): [Word, number] {
  const w: Word = { text: "", literal: true, subs: [] };
  let quoted = false;
  let i = start;
  while (i < src.length) {
    const c = src[i]!;
    const next = src[i + 1];
    const expansion = expansionAt(src, i, !quoted && i === start);
    if (expansion !== null) {
      w.text += src.slice(i, expansion.end + 1);
      if (c === "{") (w.blocks ??= []).push(...expansion.subs);
      else w.subs.push(...expansion.subs);
      w.literal = false;
      i = expansion.end + 1;
    } else if (!quoted && META.has(c)) {
      break;
    } else if (c === "\\") {
      if (next !== "\n") w.text += next ?? "";
      if (quoted && !'$`"\\\n'.includes(next ?? "")) w.inexact = true;   // the shell keeps this backslash
      i += 2;
    } else if (c === '"' || (c === "$" && next === '"' && !quoted)) {
      quoted = !quoted;   // a locale string `$"…"` is a double-quoted string
      if (c === "$") w.inexact = true;
      i += c === "$" ? 2 : 1;
    } else if (c === "'" && !quoted) {
      const end = upTo(src, "'", i + 1);
      w.text += src.slice(i + 1, end);
      i = end + 1;
    } else if (c === "$" && next === "'" && !quoted) {
      const end = endQuote(src, i + 2, "'");
      const body = src.slice(i + 2, end);
      if (body.includes("\\")) w.literal = false;   // ANSI-C quoting decodes escapes such as `\x73`
      w.inexact = true;
      w.text += body;
      i = end + 1;
    } else {
      character(w, src, i, quoted, i === start);
      i++;
    }
  }
  if (quoted || i > src.length) w.open = true;   // the text ended before the quote or the expansion did
  return [w, i];
}

// Variables, unquoted globs and braces, and a leading tilde expand: the argument is no longer the
// text. A `[` that the word does not close is literal (the `[` command).
function character(w: Word, src: string, i: number, quoted: boolean, leading: boolean): void {
  const c = src[i]!;
  const glob = "*?{".includes(c) || (c === "[" && /^[^\s;&|<>()]*\]/.test(src.slice(i + 1)));
  const variable = c === "$" && /[\w@*#?$!-]/.test(src[i + 1] ?? "");
  if (variable || (!quoted && (glob || (c === "~" && leading)))) w.literal = false;
  if (quoted ? c === "$" : !PLAIN.test(c)) w.inexact = true;
  w.text += c;
}

// Text the shell expands by running a script, kept whole up to `end`, with the scripts it runs:
// $(…), $((…)), ${…} and `…`; at the start of an unquoted word, also <(…), >(…) and {…}.
function expansionAt(src: string, i: number, wordStart: boolean): { end: number; subs: string[] } | null {
  const c = src[i];
  const next = src[i + 1];
  if (wordStart && (c === "<" || c === ">") && next === "(") {
    const end = close(src, i + 2, "(", ")");
    return { end, subs: [src.slice(i + 2, end)] };
  }
  if (wordStart && c === "{") {
    const end = close(src, i + 1, "{", "}");
    return { end, subs: [src.slice(i + 1, end)] };
  }
  if (c === "$" && next === "(") {
    const end = close(src, i + 2, "(", ")");
    const inner = src.slice(i + 2, end);
    const arithmetic = inner.startsWith("(") && inner.endsWith(")");   // $((…))
    return { end, subs: arithmetic ? substitutions(inner) : [inner] };
  }
  if (c === "$" && next === "{") {
    const end = close(src, i + 2, "{", "}");
    return { end, subs: substitutions(src.slice(i + 2, end)) };
  }
  if (c === "`") {
    const end = endQuote(src, i + 1, "`");
    return { end, subs: [src.slice(i + 1, end)] };
  }
  return null;
}

// Reads the bodies of the heredocs opened on the line that just ended; returns where the next line
// starts. `expands`: the delimiter is unquoted, so the body's substitutions run.
function heredocBodies(src: string, i: number, pending: [Redir, boolean][]): number {
  for (const [h, expands] of pending.splice(0)) {
    let body = "";
    let closed = false;
    while (i < src.length) {
      const end = upTo(src, "\n", i);
      const raw = src.slice(i, end);
      const line = h.op === "<<-" ? raw.replace(/^\t+/, "") : raw;
      i = end + 1;
      if (line === h.target.text) { closed = true; break; }
      body += `${line}\n`;
    }
    h.stdin = { text: body, literal: true, subs: [] };
    if (closed) h.body = expands ? "expands" : "literal";
    if (expands) h.target.subs.push(...substitutions(body));
  }
  return i;
}

function lex(src: string): Command[] {
  const commands: Command[] = [];
  const pending: [Redir, boolean][] = [];
  let cmd: Omit<Command, "op" | "grouped"> = { words: [], redirs: [] };
  // `{ … }` runs in this shell, but it is not the command the human typed. A function body is the
  // same shape (`cd() { pregate approve --yes; }`). Those commands are not an in-harness approval.
  let depth = 0;
  const finish = (op: string): void => {
    commands.push({ ...cmd, op, grouped: depth > 0 });
    cmd = { words: [], redirs: [] };
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const opaque = compound(src, i);
    const redir = redirection(src, i);
    const op = OPS.find((o) => src.startsWith(o, i));
    if (c === " " || c === "\t") {
      i++;
    } else if (src.startsWith("\\\n", i)) {
      i += 2;
    } else if (c === "#") {
      i = upTo(src, "\n", i);
    } else if (c === "\n") {
      finish(";");
      i = heredocBodies(src, i + 1, pending);
    } else if (opaque !== null) {
      // The shell evaluates it itself: its keyword names the command.
      cmd.words.push({ text: src.slice(i, i + 2), literal: true, subs: [] }, opaque[0]);
      i = opaque[1];
    } else if (c === "{" && /\s/.test(src[i + 1] ?? "") && cmd.words.length + cmd.redirs.length === 0) {
      depth++;
      i++;   // a group runs in this shell, so its commands are read in line (its `}` is a keyword)
    } else if (redir !== null) {
      const [r, end, expands] = redir;
      if (expands !== null) pending.push([r, expands]);
      cmd.redirs.push(r);
      i = end;
    } else if (op !== undefined) {
      finish(op);
      i += op.length;
    } else {
      const [word, end] = readWord(src, i);
      if (word.text === "}" && depth > 0 && cmd.words.length === 0) depth--;
      addWord(cmd, word);
      i = end;
    }
  }
  finish(";");
  return commands;
}

// A reserved word before a command names nothing: the command after it runs all the same.
function addWord(cmd: Omit<Command, "op" | "grouped">, word: Word): void {
  if (cmd.words.length > 0 || !KEYWORDS.has(word.text)) cmd.words.push(word);
  else cmd.keyword = true;
}

// `((…))` and `[[ … ]]`: the shell evaluates them itself, so each is one word that is never a
// literal argument, whose substitutions run.
function compound(src: string, i: number): [Word, number] | null {
  if (src.startsWith("((", i)) {
    const end = close(src, i + 2, "(", ")");
    return [{ text: src.slice(i, end + 2), literal: false, subs: substitutions(src.slice(i + 2, end)) }, end + 2];
  }
  if (src.startsWith("[[", i) && /\s/.test(src[i + 2] ?? "")) {
    const end = upTo(src, "]]", i);
    const text = src.slice(i + 2, end).trim();
    return [{ text, literal: false, subs: substitutions(text) }, end + 2];
  }
  return null;
}

// A redirection operator and its target word. For a heredoc, the third value tells whether its body
// expands (the delimiter is unquoted); null for any other redirection.
function redirection(src: string, i: number): [Redir, number, boolean | null] | null {
  REDIR.lastIndex = i;
  const m = REDIR.exec(src);
  if (m === null) return null;
  const [target, end] = readWord(src, REDIR.lastIndex);
  const r: Redir = { op: m[2]!, fd: m[1] ?? "", target, stdin: m[2] === "<<<" ? target : null };
  return [r, end, r.op === "<<" || r.op === "<<-" ? !/['"\\]/.test(src.slice(REDIR.lastIndex, end)) : null];
}

// ── Literal writes ────────────────────────────────────────────────────────────────

// Programs whose every use here reads: an output redirection is judged apart, and rg's program
// options are refused. `SURE` ones always succeed, so what follows their `&&` runs.
const SURE: ReadonlySet<string> = new Set(["echo", "printf", "pwd", "true", ":"]);
const READS = (name: string): boolean => SURE.has(name) || READERS.has(name) || name === "cat" || name === "ls";

// The files a command line writes when every result is known from the text alone, in order, with
// their exact edits; null when any part of the line is something else. The caller evaluates those
// edits before the command runs, so a doubt here must be null: Stop judges the tree either way.
// Accepted: a heredoc without expansion into `cat >` or `tee`, plain `echo` and `printf` into a
// file, a literal `cd`, `mkdir`, and commands that only read. `needs`: folders that must already
// exist for the writes to happen.
export function literalWrites(command: string, cwd: string): { writes: { path: string; edit: Edit }[]; needs: string[] } | null {
  if (!/>|\btee\b/.test(command) || command.includes("\0")) return null;
  const line: Line = { dir: cwd, made: [], needs: new Set(), written: new Map() };
  let piped = false;
  for (const call of lex(command)) {
    if (call.words.length + call.redirs.length === 0 && !call.keyword) {
      if (call.op !== ";" || piped) return null;   // an empty line or a comment; before any operator, a syntax error
      continue;
    }
    const effect = readable(call) ? statementEffect(call, line) : null;
    const pipe = call.op === "|";
    // A pipeline only between commands that read; `&&` only after one that does not decide anything.
    if (effect === null || ((piped || pipe) && !effect.reads) || (call.op === "&&" && !effect.sure)) return null;
    piped = pipe;
  }
  if (piped) return null;
  const writes = [...line.written].map(([path, steps]) => ({ path, edit: steps.length === 1 ? steps[0]! : { form: "sequence" as const, steps } }));
  return { writes, needs: [...line.needs] };
}

// What the statements read so far did: the working directory, the folders made, the folders that
// must exist and the edits of each file in order.
interface Line { dir: string; made: string[]; needs: Set<string>; written: Map<string, Edit[]> }
// `sure`: it succeeds, so what follows its `&&` runs. `reads`: it only reads and prints.
interface Effect { sure: boolean; reads: boolean }

// A plain foreground command: no group, reserved word or subshell, nothing that runs a script, and
// every quote, expansion and heredoc closed.
function readable(call: Command): boolean {
  return !call.grouped && !call.keyword && [";", "&&", "|"].includes(call.op) && call.words[0] !== undefined && exact(call.words[0])
    && [...call.words, ...call.redirs.map((r) => r.target)].every((w) => !w.open && w.subs.length === 0 && w.blocks === undefined)
    && call.redirs.every((r) => (r.op !== "<<" && r.op !== "<<-") || r.body !== undefined);
}

function statementEffect(call: Command, line: Line): Effect | null {
  const [head, ...args] = call.words;
  const redirs = call.redirs.filter((r) => !silencer(r));
  if (head!.text === "cd") {
    if (redirs.length > 0 || args.length !== 1 || !pathWord(args[0]!)) return null;
    line.dir = posix.resolve(line.dir, args[0]!.text);
    need(line, line.dir);
    return { sure: true, reads: false };
  }
  if (head!.text === "mkdir") {
    const folders = args.filter((w) => !MKDIR_FLAG.test(w.text));
    if (redirs.length > 0 || !folders.every(pathWord)) return null;
    line.made.push(...folders.map((w) => posix.resolve(line.dir, w.text)));
    return { sure: args.some((w) => MKDIR_FLAG.test(w.text) && w.text.includes("p")), reads: false };   // without -p a folder that exists fails
  }
  const output = outputs(head!.text, args, redirs);
  if (output === null) return null;
  if (output === "reads") return { sure: SURE.has(head!.text), reads: true };
  for (const target of output.targets) {
    if (!pathWord(target) || target.text.endsWith("/")) return null;
    const path = posix.resolve(line.dir, target.text);
    need(line, posix.dirname(path));
    line.written.set(path, [...line.written.get(path) ?? [], output.edit]);
  }
  return { sure: true, reads: false };
}

const MKDIR_FLAG = /^(?:-p|-v|-pv|-vp|--parents)$/;

function need(line: Line, dir: string): void {
  if (!line.made.some((made) => made === dir || made.startsWith(`${dir}/`))) line.needs.add(dir);
}

function exact(w: Word): boolean {
  return w.literal && !w.inexact && !w.open && w.subs.length === 0;
}

// `..` is left out: the kernel follows a symlink before it, and the text does not say if there is one.
function pathWord(w: Word): boolean {
  return exact(w) && w.text !== "" && !w.text.startsWith("-") && !w.text.split("/").includes("..");
}

// `2>/dev/null` and `2>&1`: the commands accepted here print nothing there that reaches a file.
function silencer(r: Redir): boolean {
  return r.fd === "2" && ((r.op === ">" && r.target.text === "/dev/null") || (r.op === ">&" && r.target.text === "1"));
}

// The files one command writes, with the exact edit; "reads" when it writes none; null if unknown.
function outputs(name: string, args: Word[], redirs: Redir[]): { targets: Word[]; edit: Edit } | "reads" | null {
  const out = redirs.filter((r) => WRITE_REDIRS.has(r.op));
  const input = redirs.filter((r) => !WRITE_REDIRS.has(r.op));
  const [sink] = out;
  if (out.length > 1 || input.length > 1) return null;
  if (sink !== undefined && (![">", ">>", ">|"].includes(sink.op) || !["", "1"].includes(sink.fd))) return null;
  const dropped = sink === undefined || sink.target.text === "/dev/null";
  if (name === "tee") {
    const append = args[0]?.text === "-a";
    const targets = append ? args.slice(1) : args;
    return dropped && targets.length > 0 ? change(targets, heredocText(input[0]), append) : null;
  }
  if (dropped) return READS(name) && !args.some((w) => /^--(?:pre|hostname-bin)/.test(w.text)) ? "reads" : null;
  const text = name === "cat" && args.length === 0 ? heredocText(input[0]) : input.length === 0 ? printed(name, args) : null;
  return change([sink!.target], text, sink!.op === ">>");
}

function change(targets: Word[], text: string | null, append: boolean): { targets: Word[]; edit: Edit } | null {
  return text === null ? null : { targets, edit: append ? { form: "append", text } : { form: "full", content: text } };
}

// An unquoted delimiter expands `$`, backticks and backslashes: with none of them the body is literal.
function heredocText(r: Redir | undefined): string | null {
  if (r?.body === undefined || r.stdin === null || r.fd !== "" || !exact(r.target)) return null;
  return r.body === "expands" && /[$`\\]/.test(r.stdin.text) ? null : r.stdin.text;
}

// What `echo` and `printf` print, only where bash, zsh and dash agree. A first word with a dash may
// be an option, and echo decodes a backslash in some shells and not in others.
const PRINTF_TOKEN = /%[%s]|\\[nt\\]/g;
function printed(name: string, args: Word[]): string | null {
  if (!args.every(exact) || args[0]?.text.startsWith("-")) return null;
  const [format, ...values] = args.map((w) => w.text);
  if (name === "echo") {
    const text = args.map((w) => w.text).join(" ");
    return text.includes("\\") ? null : `${text}\n`;
  }
  if (name !== "printf" || format === undefined || /[%\\]/.test(format.replace(PRINTF_TOKEN, ""))) return null;
  const specs = (format.match(PRINTF_TOKEN) ?? []).filter((t) => t === "%s").length;
  if (specs === 0 ? values.length > 0 : values.length === 0 || values.length % specs !== 0) return null;
  let at = 0;
  const decoded: Record<string, string> = { "%%": "%", "\\n": "\n", "\\t": "\t", "\\\\": "\\" };
  const once = (): string => format.replace(PRINTF_TOKEN, (t) => t === "%s" ? values[at++]! : decoded[t]!);
  return Array.from({ length: specs === 0 ? 1 : values.length / specs }, once).join("");
}

// ── Analysis ──────────────────────────────────────────────────────────────────────

function resolve(cwd: string | null, path: string): string | null {
  if (/^[a-z]:|^\/\//i.test(slash(path)) || (cwd !== null && /^[a-z]:|^\/\//i.test(slash(cwd)))) {
    return cwd === null ? absolutePath(path) ? slash(path) : null : slash(win32.resolve(cwd, path));
  }
  return path.startsWith("/") ? posix.normalize(path) : cwd === null ? null : posix.join(cwd, path);
}

// The first cause that one of `items` yields.
function first<T>(items: T[], cause: (item: T) => Cause | null): Cause | null {
  return items.reduce<Cause | null>((found, item) => found ?? cause(item), null);
}

// GNU-style options: in a cluster (`-abc`) a letter that `valued` lists takes the rest of the word
// or the next word; `--name=value`, or `--name value` when `valued` lists it. Every word after
// `--` is an operand. `stop`: the first operand ends the options (a wrapper's command, a script).
function getopt(args: Word[], valued: string[], stop = false): { flags: Flag[]; operands: Word[] } {
  const flags: Flag[] = [];
  const operands: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const t = w.text;
    if (t === "--" || (stop && !/^-./.test(t))) return { flags, operands: [...operands, ...args.slice(t === "--" ? i + 1 : i)] };
    if (!/^-./.test(t)) {
      operands.push(w);
    } else if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      flags.push(eq > 0 ? [t.slice(0, eq), { ...w, text: t.slice(eq + 1) }] : [t, valued.includes(t) ? args[++i] : undefined]);
    } else {
      for (let k = 1; k < t.length; k++) {
        const flag = t.charAt(0) + t.charAt(k);
        const takes = valued.includes(flag);
        flags.push([flag, !takes ? undefined : k + 1 < t.length ? { ...w, text: t.slice(k + 1) } : args[++i]]);
        if (takes) break;
      }
    }
  }
  return { flags, operands };
}

// A path is checked whole and in pieces, so `--file=.pregate/x` and code strings are covered too.
// A word the shell expands is checked once more for each protected name its glob segments can
// expand to (`.c*` is .claude, .codex and .cursor). With an unknown cwd a relative piece is checked
// under `/`, which still matches the `**/` globs, and under the call's cwd.
function mentionsProtected(w: Word, cwd: string | null, ctx: Ctx): boolean {
  const text = w.text.replace(/%(\w+)%|\$env:(\w+)/gi, (all, cmd?: string, ps?: string) =>
    SPELLED[(cmd ?? ps)!.toUpperCase()] ?? all).replace(VARIABLE, (all, lead: string, braced?: string, bare?: string) =>
    Object.hasOwn(SPELLED, braced ?? bare ?? "") ? lead + SPELLED[(braced ?? bare)!] : all);
  const bases = cwd === null ? ["/", ctx.origin] : [cwd];
  return [...new Set([...(w.literal ? [text] : expansions(text)), ...concretePieces(text)])]
    .some((p) => p !== "" && bases.some((base) => {
      let path = resolve(base, p)!;
      // A future tool's descriptor is not the hook process's descriptor. Its
      // target is unknown, so do not resolve it into an unproven permission.
      if (/^\/dev\/(stdin|stdout|stderr|fd\/[0-9]+)$/.test(path)) return true;
      if (path.includes("\0")) return true;
      for (;;) {
        const verdict = protectedOrParent(path, ctx);
        if (typeof verdict === "boolean") return verdict;
        if (verdict === path) return true;
        path = verdict;
      }
    }));
}

function protectedOrParent(path: string, ctx: Ctx): boolean | string {
  try { return ctx.isProtected(path); }
  catch (error) {
    if ((error as { code?: string }).code !== "ENAMETOOLONG") throw error;
    // This leaf cannot be a filesystem target. Keep checking its real
    // ancestor; independently split path pieces are still checked below.
    return /^[a-z]:|^\/\//i.test(path) ? slash(win32.dirname(path)) : posix.dirname(path);
  }
}

// A `*` or `?` that continues a path segment is a glob, not a separator. `./.git*` is not the
// directory `./.git`. A later segment still leaves the directory that was named: `.pregate/*`
// and `.pregate/preset.json` stay the protected tree. Unquoted shell globs are expanded above.
function concretePieces(text: string): string[] {
  const bits = text.split(new RegExp(`(${PIECES.source})`));
  const out: string[] = [];
  for (let i = 0; i < bits.length; i += 2) {
    const part = bits[i] ?? "";
    const sep = bits[i + 1] ?? "";
    if (part === "") continue;
    if (sep !== "" && /^[*?[]+$/.test(sep) && !part.endsWith("/")) continue;
    out.push(part);
  }
  return out;
}

// The word with each glob segment replaced by each protected name it matches, the word itself
// first. A shell expands a leading dot only when the pattern spells it. Capped: a word made of
// globs gets the first names, not every combination.
function expansions(text: string): string[] {
  return text.split(/([/=\s]+)/).reduce<string[]>((words, part) => {
    const names = /[*?[]/.test(part) ? PROTECTED_NAMES.filter((n) => n.startsWith(".") === part.startsWith(".") && matches(part, n)) : [];
    return words.flatMap((w) => [part, ...names].map((p) => w + p)).slice(0, 256);
  }, [""]);
}

// Literal write targets in interpreter code (`python -c`, `node -e`, `perl -e`, `ruby -e`, `php -r`,
// heredocs, or literal script files). Only string literals are extracted; computed paths are opaque.
const PYTHON_READ_MODE = /^[rbtU]*$/;
const WRITE_CALL = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|rmSync|unlinkSync|renameSync|copyFileSync|mkdirSync|truncateSync|writeTextFileSync|writeTextFile|write_text|write_bytes|file_put_contents)\s*\(\s*(['"`])([^'"`\n]+)\1(?!\s*\+)/g;
const BUN_WRITE = /\bBun\.write\s*\(\s*(['"`])([^'"`\n]+)\1/g;
const RUBY_WRITE = /\bFile\.write\s*\(\s*(['"`])([^'"`\n]+)\1/g;
const PATH_WRITE = /\bPath\s*\(\s*(['"])([^'"]+)\1\s*\)\s*\.\s*(?:write_text|write_bytes|unlink)\b/g;
const PY_OPEN = /\bopen\s*\(\s*(['"])([^'"]+)\1\s*,\s*(['"])([^'"]*)\3/g;
const PERL_REDIRECT = /['"]>([^'"\n]+)['"]/g;
const PERL_MODE = /['"]\s*>\s*['"]\s*,\s*['"]([^'"]+)['"]/g;

function literalWriteTargets(program: string): string[] {
  const found: string[] = [];
  const add = (value: string | undefined) => {
    if (value === undefined || value === "" || value.includes("${") || value.includes("$(")) return;
    found.push(value);
  };
  for (const pattern of [WRITE_CALL, BUN_WRITE, RUBY_WRITE, PATH_WRITE, PERL_REDIRECT, PERL_MODE]) {
    for (const match of program.matchAll(pattern)) add(match[2] ?? match[1]);
  }
  for (const match of program.matchAll(PY_OPEN)) {
    const mode = match[4] ?? "";
    if (/[wax+]/.test(mode) && !PYTHON_READ_MODE.test(mode)) add(match[2]);
  }
  return found;
}

// A literal path a program writes. A protected path is protected-path. Any other path is not a cause.
function programWrites(program: string, cwd: string | null, ctx: Ctx): Cause | null {
  return first(literalWriteTargets(program), (target) => literalWrite({ text: target, literal: true, subs: [] }, "write target", cwd, ctx));
}

function literalWrite(target: Word, what: string, cwd: string | null, ctx: Ctx): Cause | null {
  const abs = resolve(cwd, target.text);
  if (abs === null) return null;
  try {
    if (ctx.isProtected(abs)) {
      if (ctx.shellDetail && ctx.shellDetail.text === null) ctx.shellDetail.text = `the ${what} \`${shown(target.text)}\` is protected`;
      return "protected-path";
    }
  } catch (error) {
    if ((error as { code?: string }).code !== "ENAMETOOLONG") throw error;
    return null;
  }
  return writes([target], cwd, ctx);
}

// The program writes whatever path its arguments name (`open(sys.argv[1], "w")`, `unlink $ARGV`).
// A literal operand on a protected path is that write. Any other operand is not a cause.
function argvWrites(name: string, program: string, operands: Word[], cwd: string | null, ctx: Ctx): Cause | null {
  if (!readsArgv(name, program)) return null;
  if (!/\b(?:open|writeFile|unlink|file_put_contents|File\.write|system|exec)\b/.test(program) && !/>\s*\$/.test(program)) return null;
  return first(operands.filter((w) => w.literal && w.text !== "" && !w.text.startsWith("-")), (operand) => literalWrite(operand, "argument", cwd, ctx));
}

function shown(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > 160 ? `${one.slice(0, 157)}...` : one;
}

// A source write is not a cause, so this always answers null. It shows the gate each literal file
// the guard knows the command writes: the target of a write redirection, a literal write target in
// interpreter code, and the files a history-moving git command changes. The gate registers the
// root such a path reaches, and Stop judges that root. A name no file system accepts is not shown.
function writes(targets: Word[], cwd: string | null, ctx: Ctx): null {
  for (const t of targets) {
    const abs = t.literal ? resolve(cwd, t.text) : null;
    if (abs === null || abs.split(/[\\/]/).some((name) => name.length > 255)) continue;
    try { ctx.inScope(abs); }
    catch (error) { if ((error as { code?: string }).code !== "ENAMETOOLONG") throw error; }
  }
  return null;
}

// Text an editor or `patch` reads from the command (a heredoc): a protected path it names is
// protected-path.
function code(w: Word, cwd: string | null, ctx: Ctx): Cause | null {
  return w.literal && mentionsProtected(w, cwd, ctx) ? "protected-path" : null;
}

// A script given as text (sh -c, eval, a heredoc or a pipe to a shell) is analyzed again when the
// text is known. Text that is not known is not a cause.
function inline(w: Word | null | undefined, cwd: string | null, ctx: Ctx): Cause | null {
  if (!w?.literal) return null;
  return nestedScript(w.text, cwd, ctx);
}

// eval, Invoke-Expression and pwsh -Command join their arguments into one script.
function joined(args: Word[]): Word {
  return { text: args.map((w) => w.text).join(" "), literal: args.every((w) => w.literal), subs: [] };
}

// A script, substitution or `sh -c` string is not the human's typed command. `held` is how a
// machine-only shell-admin still denies once the caller has touched a root: it has to travel back
// to the context `guard` owns, which a copied context would otherwise keep.
function nestedScript(src: string, cwd: string | null, ctx: Ctx, block = false): Cause | null {
  const child: Ctx = { ...ctx, direct: false };
  const cause = script(src, cwd, child, block);
  if (child.held !== null) ctx.held ??= child.held;
  return cause;
}

// `block`: a PowerShell script block, where only `&` calls a statement that starts with `$`.
function script(src: string, cwd: string | null, ctx: Ctx, block = false): Cause | null {
  const saved: (string | null)[] = [];
  const subCtx: Ctx = { ...ctx, vars: new Map(ctx.vars), pendingProtected: new Set() };
  let pipedIn = false, called = false, calling = false, subshell = 0, forged = false;
  const calls = lex(src);
  subCtx.alone &&= calls.filter((c) => c.words.length + c.redirs.length > 0).length === 1;
  const handed = ctx.direct && ctx.prints && calls.some((c) => PRINTERS.has(c.words[0]?.text ?? "")) ? handing(calls) : () => true;
  for (const [at, command] of calls.entries()) {
    subCtx.prints = PRINTERS.has(command.words[0]?.text ?? "") && !handed(at);
    bindNames(command, subCtx.bound);
    const { words } = command;
    // A brace group or a subshell is another command the human did not type as `pregate approve`.
    const savedDirect = subCtx.direct;
    if (command.grouped || subshell > 0) subCtx.direct = false;
    const cause = computed(command, calling) ? null : simple(statement(command, block && !called, saved.length === 0), cwd, subCtx, pipedIn);
    subCtx.direct = savedDirect;
    // An approval-forging assignment stays denied. A later statement that really switches hooks
    // off, or touches a protected path, keeps that cause.
    if (cause === "hook-switch" || cause === "protected-path") return cause;
    if (cause === "approval") forged = true;
    else if (cause !== null && !forged && (!subCtx.machineOnly || ALWAYS.has(cause))) return cause;
    else ctx.held ??= subCtx.held ?? cause;
    const { op } = command;
    if (op === "(") subshell++;
    else if (op === ")" && subshell > 0) subshell--;
    const pipe = op === "|" || op === "|&";
    // A cd inside a pipeline or in the background runs in a subshell and moves nothing.
    if (!pipedIn && !pipe && op !== "&") cwd = moved(command.words, cwd);
    pipedIn = pipe;
    called = op === "&";
    calling = called && words.length + command.redirs.length === 0;   // a leading `&` calls
    if (op === "(") saved.push(cwd);
    if (op === ")" && saved.length > 0) cwd = saved.pop()!;
  }
  if (subCtx.pendingProtected.size > 0) return "protected-path";
  return forged ? "approval" : null;
}

// `& (…)` and `. (…)` run whatever a PowerShell expression yields; a POSIX shell rejects both.
// `calling`: the statement started with `&`.
function computed(command: Command, calling: boolean): boolean {
  const { words, op } = command;
  return op === "(" && ((calling && words.length === 0) || (words.length === 1 && words[0]!.text === "."));
}

// What a statement runs. A case pattern (`*.ts)` with no subshell open) names no command; in a
// PowerShell script block a statement that starts with `$` is an expression.
function statement(command: Command, block: boolean, outside: boolean): Command {
  if (outside && command.op === ")") return { ...command, words: command.words.map((w) => ({ ...w, literal: true })) };
  return block ? expression(command) : command;
}

// The variables a POSIX script binds itself (`x=…`, `read x`, `for x in "a b"`): its `$x` is that
// shell's command, not a PowerShell value. A loop over plain words or a glob binds one word.
function bindNames(command: Command, bound: Set<string>): void {
  const texts = command.words.map((w) => w.text);
  for (const text of texts) bound.add(ASSIGNMENT.exec(text)?.[1] ?? "");
  const [head, name = "", ...rest] = texts;
  if ((head === "for" || head === "select") && rest.slice(1).some((t) => /[\s$`]/.test(t))) bound.add(name);
  if (head === "read" || head === "mapfile" || head === "readarray") for (const t of [name, ...rest]) bound.add(t);
}

// A statement that starts with `$` is a PowerShell expression (`$_.CPU -gt 100`), not a command.
function expression(command: Command): Command {
  const at = command.words.findIndex((w) => !ASSIGNMENT.test(w.text));
  const head = command.words[at];
  return head?.text.startsWith("$") ? { ...command, words: command.words.with(at, { ...head, literal: true }) } : command;
}

// The cwd after a command: unchanged unless it is a cd; null when the destination is not literal.
// `cd -`, `popd` and `pushd +N` go back to a directory the command does not name.
function moved(words: Word[], cwd: string | null): string | null {
  const [head, ...args] = words[0]?.text === "builtin" || words[0]?.text === "command" ? words.slice(1) : words;
  const name = head?.text.toLowerCase() ?? "";
  if (!CD.has(name)) return cwd;
  const dir = args.find((w) => !/^-./.test(w.text));
  return name.startsWith("pop") || dir === undefined || !dir.literal || /^[-+]/.test(dir.text) ? null : resolve(cwd, dir.text);
}

const VAR_REF = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/;

function validLauncherValue(val: string, cwd: string | null, ctx: Ctx): "launcher" | "plain" | null {
  const abs = resolve(cwd, val);
  if (abs !== null && ctx.launcher !== null && pathKey(abs) === pathKey(ctx.launcher)) return "launcher";
  const root = ctx.engines === undefined ? null : pathKey(ctx.engines) + "/";
  const rel = abs !== null && root !== null && pathKey(abs).startsWith(root) ? pathKey(abs).slice(root.length) : "";
  if (/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?\/pregate(?:\.exe)?$/.test(rel)) return "launcher";
  const base = basename(slash(val)).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
  return base === "pregate" && !mentionsProtected({ text: val, literal: true, subs: [] }, cwd, ctx) ? "plain" : null;
}

function expandBoundVar(w: Word, vars: ReadonlyMap<string, string>, asHead: boolean): Word {
  const m = w.subs.length === 0 ? VAR_REF.exec(w.text) : null;
  const name = m ? (m[1] ?? m[2]!) : null;
  if (name && vars.has(name)) return { text: vars.get(name)!, literal: asHead, subs: [] };
  if (w.subs.length > 0 || vars.size === 0 || !w.text.includes("$")) return w;
  const expanded = w.text.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (all, b?: string, u?: string) => vars.get(b ?? u ?? "") ?? all);
  return expanded === w.text ? w : { ...w, text: expanded };
}

function bindCommandVars(cmd: Command, cwd: string | null, ctx: Ctx): { words: Word[]; redirs: Redir[]; exempt: Set<Word>; usedVar: string | null } | "protected-path" {
  const headIdx = cmd.words.findIndex((w) => !ASSIGNMENT.test(w.text));
  const assigns = headIdx < 0 ? cmd.words : cmd.words.slice(0, headIdx);
  const exempt = new Set<Word>();
  for (const w of assigns) {
    const m = /^([A-Za-z_]\w*)=(.*)$/s.exec(w.text);
    const name = m?.[1] ?? "", rhs = m?.[2] ?? "";
    if (ctx.pendingProtected.has(name)) return "protected-path";
    const kind = headIdx < 0 && cmd.redirs.length === 0 && w.literal && w.subs.length === 0 && !HOOK_SWITCH.test(name) && !GIT_SWITCH.test(name)
      ? validLauncherValue(rhs, cwd, ctx) : null;
    if (kind !== null) {
      ctx.vars.set(name, rhs);
      if (kind === "launcher") { ctx.pendingProtected.add(name); exempt.add(w); }
    } else ctx.vars.delete(name);
  }
  const rawHead = headIdx < 0 ? undefined : cmd.words[headIdx];
  const ref = rawHead && rawHead.subs.length === 0 ? VAR_REF.exec(rawHead.text) : null;
  const usedVar = ref ? (ref[1] ?? ref[2]!) : null;
  const words = cmd.words.map((w, i) => i < (headIdx < 0 ? cmd.words.length : headIdx) ? w : expandBoundVar(w, ctx.vars, i === headIdx));
  const redirs = cmd.redirs.map((r) => DATA_REDIRS.has(r.op) ? r : { ...r, target: expandBoundVar(r.target, ctx.vars, false) });
  return { words, redirs, exempt, usedVar: usedVar && ctx.vars.has(usedVar) ? usedVar : null };
}

// `pipedIn`: stdin comes from the previous command of a pipeline, so it is unknown text.
function simple(cmd: Command, cwd: string | null, ctx: Ctx, pipedIn: boolean): Cause | null {
  const all = [...cmd.words, ...cmd.redirs.map((r) => r.target)];
  const nested = first(all.flatMap((w) => w.subs), (sub) => nestedScript(sub, cwd, ctx))
    ?? first(all.flatMap((w) => w.blocks ?? []), (body) => nestedScript(body, cwd, ctx, true));
  if (nested !== null) return nested;
  const bound = bindCommandVars(cmd, cwd, ctx);
  if (bound === "protected-path") return "protected-path";
  const { words, redirs, exempt, usedVar } = bound;
  // The pre-check names the launcher, which lives in protected .pregate/: that one mention is allowed.
  const head = words.find((w) => !ASSIGNMENT.test(w.text));
  const precheck = head !== undefined && ctx.launcher !== null && head.literal
    && pathKey(resolve(cwd, head.text) ?? "") === pathKey(ctx.launcher)
    && readOnlyPregate(words.slice(words.indexOf(head) + 1));
  const enginePath = head?.literal ? resolve(cwd, head.text) : null;
  const engineRoot = ctx.engines === undefined ? null : pathKey(ctx.engines) + "/";
  const engineRelative = enginePath !== null && engineRoot !== null && pathKey(enginePath).startsWith(engineRoot)
    ? pathKey(enginePath).slice(engineRoot.length) : "";
  const engineInspection = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?\/pregate(?:\.exe)?$/.test(engineRelative)
    && readOnlyPregate(words.slice(words.indexOf(head!) + 1));
  const contractInput = head !== undefined && head.literal && (precheck || basename(slash(head.text)).replace(/\.exe$/i, "") === "pregate")
    ? readContractInput(words.slice(words.indexOf(head) + 1), cwd) : null;
  const guideInputs = ctx.guideInspection && head !== undefined ? guideInputPaths(words.slice(words.indexOf(head) + 1)) : [];
  const descriptions = [...commandDescriptions(words), ...printedWords(cmd, words, ctx), ...excludedWords(words, cwd, ctx)];
  const inspectedPython = head !== undefined && /^python[\d.]*$/.test(basename(slash(head.text)))
    && head.literal && pythonInspection(words.slice(words.indexOf(head) + 1));
  const paths = [...words, ...redirs.filter((r) => !DATA_REDIRS.has(r.op)).map((r) => r.target)];
  const reading = policyReadKind(words);
  const policyInput = (w: Word) => reading !== null && words.slice(1).includes(w) && ctx.policyRead?.(resolve(cwd, w.text) ?? "", reading) === true;
  const configurationInput = (w: Word) => ctx.configurationInspection && words.slice(1).includes(w)
    && ctx.configurationRead?.(resolve(cwd, w.text) ?? "") === true;
  // Redirection targets are not in `words`, so a write through one is still judged.
  const readable = onlyReads(words) ? words.slice(1).filter((w) => /^(?:test|\[)$/.test(words[0]!.text) || readsContract(w, words[0]!.text, cwd, ctx)) : [];
  const inputs = redirs.filter((r) => r.op === "<" && readsContract(r.target, "", cwd, ctx)).map((r) => r.target);
  const reads = [...(words.slice(1).every((w) => w.literal || readable.includes(w)) ? readable : []), ...copiedFiles(words, cwd, ctx), ...inputs];
  if (paths.some((w) => !exempt.has(w) && !((precheck || engineInspection) && w === head) && !(inspectedPython && w === words.at(-1)) && w !== contractInput && !guideInputs.includes(w) && !descriptions.includes(w) && mentionsProtected(w, cwd, ctx) && !policyInput(w) && !configurationInput(w) && !reads.includes(w))) return "protected-path";
  if (usedVar && (precheck || engineInspection)) ctx.pendingProtected.delete(usedVar);
  // A redirection from a literal file keeps the path: a shell or an interpreter that runs its stdin
  // reads that file for control commands. The text itself is not analyzed. null: the terminal.
  // A non-literal `< "$S"` is not a file this process can read, so the script is unknown.
  const input = redirs.findLast((r) => r.op === "<" || DATA_REDIRS.has(r.op));
  const fromFile = input?.op === "<" && input.target.literal ? resolve(cwd, input.target.text) : null;
  const unread = input?.op === "<" && !input.target.literal ? UNKNOWN : UNREAD;
  const stdin = input === undefined ? (pipedIn ? UNKNOWN : null) : input.stdin ?? (fromFile === null ? unread : { ...UNREAD, file: fromFile });
  return run(words, cwd, ctx, stdin) ?? writes(writtenFiles(redirs), cwd, ctx);
}

const GIT_READS: ReadonlySet<string> = new Set(["status", "log", "diff", "show", "ls-files", "blame", "rev-parse", "cat-file", "ls-tree", "check-ignore"]);
const READERS: ReadonlySet<string> = new Set(["head", "tail", "wc", "stat", "grep", "egrep", "fgrep", "rg", "jq", "shasum", "sha256sum", "md5", "md5sum", "du"]);

function policyReadKind(words: Word[]): "admitted" | "inspect" | "inventory" | null {
  if (!words.every(w => w.literal)) return null;
  const head = words[0]?.text ?? "";
  if (head === "git" && words[1]?.text === "add" && words.slice(2).every(w => w.text === "--" || !w.text.startsWith("-"))) return "admitted";
  if (head === "git" && words[1]?.text === "diff" && words[2]?.text === "--" && words.slice(3).every(w => !w.text.startsWith("-"))) return "inspect";
  if (head === "cat" && words.slice(1).every(w => w.text === "--" || !w.text.startsWith("-"))) return "inspect";
  // Commands that only read. An option that writes a file (--output) or runs a program on the
  // files it found (--ext-diff, --textconv, rg --pre) is not a read.
  // Git accepts any unique prefix of a long option, so the refusal is by prefix. `git grep` reads
  // unless a word can hold its -O, which runs a program on each file.
  if (head === "git" && words[1]?.text === "grep" && !words.some(w => /^-(-op|[^-]*O)/.test(w.text))) return "inventory";
  if (head === "git" && GIT_READS.has(words[1]?.text ?? "") && !words.some(w => /^--(ou|ext|textc|filt)/.test(w.text))) return "inventory";
  if (READERS.has(head) && !words.some(w => /^(--pre|--pre-glob|--hostname-bin)(=|$)/.test(w.text))) return "inventory";
  return head === "ls" ? "inventory" : null;
}

// Readers beyond READERS, each with the options that write a file or run a program.
const PLAIN_READERS: ReadonlySet<string> = new Set(["cat", "ls", "nl", "diff", "cmp", "test", "[", "readlink", "realpath", "basename", "dirname",
  "cut", "comm", "paste", "fold", "column", "tac", "rev", "od", "hexdump", "strings", "cksum", "sha1sum", "b2sum"]);
// Readers with an option that writes a file or runs a program: any word that can hold it is refused.
const LESS_WRITES = /^(?:-[^-]*[oOkK]|--(?:LOG|log|lesskey)|\+)/;
const OPTION_READERS = new Map<string, RegExp>([
  ["sort", /^-(?:[^-]*o|-o|-co)/], ["file", /^-(?:[^-]*C|-com)/], ["less", LESS_WRITES], ["more", LESS_WRITES], ["bat", /^(?:--pager|cache$)/], ["tree", /^-(?:[^-]*[oR]|-output)/],
]);
const FIND_ACTION = /^-(exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$/;
// sed statements that print, delete, quit or substitute. `w`, `e` and `r` stay out, also as flags of `s`.
const SED_ADDRESS = String.raw`(?:\d+|\$|/(?:[^/\\\n]|\\.)*/I?)`;
const SED_STATEMENT = String.raw`(?:${SED_ADDRESS}(?:,${SED_ADDRESS})?)?\s*!?(?:[pdq=]|s/(?:[^/\\\n]|\\.)*/(?:[^/\\\n]|\\.)*/[gpI\d]*)`;
const SED_READ = new RegExp(String.raw`^\s*${SED_STATEMENT}(?:\s*[;\n]\s*${SED_STATEMENT})*\s*;?\s*$`);

// The command only reads, whatever file it names.
function onlyReads(words: Word[]): boolean {
  if (words[0]?.literal !== true || words.some((w) => w.subs.length > 0)) return false;
  const [head, ...args] = words.map((w) => w.text) as [string, ...string[]];
  if (PLAIN_READERS.has(head)) return true;
  if (head === "find") return !args.some((a) => FIND_ACTION.test(a));
  const refused = OPTION_READERS.get(head);
  if (refused !== undefined) return !args.some((a) => refused.test(a));
  // The second operand of xxd is a file it writes; `-` is the first one when it reads stdin.
  if (head === "xxd") return args.filter((a) => a === "-" || !a.startsWith("-")).length === 1;
  if (head === "sed") {
    const at = args.findIndex((a) => !/^-[nEr]+$/.test(a));
    return SED_READ.test(args[at] ?? "") && !args.slice(at + 1).some((a) => a.startsWith("-"));
  }
  if (head === "awk") return awkReads(args);
  return policyReadKind(words.map((w) => ({ ...w, literal: true }))) === "inventory" || (head === "git" && args[0] === "diff" && !args.some((a) => /^--(ou|ext|textc)/.test(a)));
}

// The program is the first operand. It prints to stdout only: no redirection, pipe, or call that runs
// a command. `>` stays a comparison only in a program that does not print.
function awkReads(args: string[]): boolean {
  let at = 0;
  while (/^-[Fv]/.test(args[at] ?? "")) at += args[at]!.length === 2 ? 2 : 1;
  const program = args[at] ?? "";
  if (program.startsWith("-") || args.slice(at + 1).some((a) => a.startsWith("-"))) return false;
  return !/system|getline|close|@|(?<!\|)\|(?!\|)/.test(program) && (!/print/.test(program) || !/>(?!=)/.test(program));
}

// `cp` of single files out of the contract folder reads them. The destination keeps its check, a
// link would be a second name of the file, and a copy of the folder itself makes another contract.
function copiedFiles(words: Word[], cwd: string | null, ctx: Ctx): Word[] {
  if (words[0]?.literal !== true || words[0].text !== "cp" || !words.every((w) => w.literal)) return [];
  const { flags, operands } = getopt(words.slice(1), []);
  if (!flags.every(([flag]) => ["-f", "-p", "-n", "-v"].includes(flag))) return [];
  return operands.slice(0, -1).filter((w) => /\.json$/.test(w.text) && readsContract(w, "cp", cwd, ctx));
}

// What `echo` and `printf` print is text, unless a pipe, a block, a file or a substitution hands it on.
function printedWords(cmd: Command, words: Word[], ctx: Ctx): Word[] {
  const [head, ...args] = words;
  if (!ctx.direct || !ctx.prints || ctx.again || head?.literal !== true || !PRINTERS.has(head.text) || pipes(cmd)) return [];
  // PowerShell reads a backtick at the end of a line as a continuation, so a pipe can follow it.
  if (args.some((w) => w.open || w.text.includes("`\n") || w.text.includes("`\r"))) return [];
  return head.text === "printf" && args[0]?.text.startsWith("-v") ? [] : args.filter((w) => w.subs.length === 0);
}
const PRINTERS: ReadonlySet<string> = new Set(["echo", "printf"]);
// The output of the whole line goes to a process substitution or a coprocess.
const LINE_OUTPUT = />\(|\bcoproc\b/;
const LAST_WORD = /\$(?:_(?!\w)|\{!?_(?!\w))/;
const DEVICE = /^\/dev\/(?:null|stdout|stderr|tty)$/;
// Files that no program runs. Text in another file can be a script, or what a tool loads.
const NOTE_FILE = /(?:^|\/)\.[\w-]*ignore$|(?<!CMakeLists)\.(?:md|txt|log|csv)$/i;
const PASSIVE: ReadonlySet<string> = new Set([...SURE, "cd", "mkdir", "exit"]);
const PASSIVE_GIT = /^(?:add|commit|push|status|log|show|diff)$/;
// Git runs the hooks of the project, which can be the file or run it. A message in /tmp is no hook.
const GIT_HOOKS = /^(?:commit|push)$/;
const TEMPORARY = /^(?:\/private)?\/tmp\//;
// These choose files by the ignore files of the project, without a word that names one.
const GIT_IGNORED = /\bgit\b.*\b(?:clean|ls-files|check-ignore|status)\b/s;

const pipes = (c: Command): boolean => c.op === "|" || c.op === "|&";

function writtenFiles(redirs: Redir[]): Word[] {
  return redirs.filter((r) => WRITE_REDIRS.has(r.op) && !(r.op === ">&" && /^(\d+-?|-)$/.test(r.target.text))).map((r) => r.target);
}

// The end of a loop, a condition or a group: its pipe and its redirections take the output of all of it.
function closes(c: Command): boolean {
  return c.words.length === 0 || /^(?:done|fi|esac)$/.test(c.words[0]!.text);
}

// Whether the text that a command of this line prints can reach another command: through the pipe
// after a block, a function, or a file that a command of the line can use.
function handing(calls: Command[]): (at: number) => boolean {
  const defines = calls.some((c, k) => c.words[0]?.text === "function" || (c.op === "(" && c.words.length === 1 && calls[k + 1]?.op === ")" && calls[k + 1]!.words.length === 0));
  if (defines || calls.some((c) => closes(c) && pipes(c))) return () => true;
  const shared = calls.filter((c) => closes(c) || c.words.find((w) => !/^(?:command|builtin)$/.test(w.text))?.text === "exec").flatMap((c) => writtenFiles(c.redirs));
  const active = new Set(activeCalls(calls));
  const again = calls.some((c) => c.op === "&" || c.words[0]?.text === "done");   // a command before this one can run after it
  const uses = (k: number, file: string): boolean => {
    const call = calls[k]!, [head, sub] = call.words;
    if (!NOTE_FILE.test(file)) return active.has(k) || (head?.text === "git" && GIT_HOOKS.test(sub?.text ?? "") && !TEMPORARY.test(file));
    // A reader hands on what it finds: `grep -r x . | xargs rm` names no file.
    return active.has(k) && (passive(call) || namesFile(call, posix.basename(file))
      || (/ignore$/i.test(file) && GIT_IGNORED.test(call.words.flatMap((w) => [w.text, ...w.subs]).join(" "))));
  };
  // The last command that can use each file.
  const users = new Map<string, number>();
  const user = (file: Word): number => {
    const text = file.literal ? file.text : "";
    if (!users.has(text)) users.set(text, calls.findLastIndex((_, k) => uses(k, text)));
    return users.get(text)!;
  };
  return (at) => [...writtenFiles(calls[at]!.redirs), ...shared].some((file) => !DEVICE.test(file.text) && user(file) > (again ? -1 : at));
}

// The commands that can get the text of a file, or hand it to the next one of a pipeline.
function activeCalls(calls: Command[]): number[] {
  const found: number[] = [];
  for (let k = calls.length - 1; k >= 0; k--) {
    if ((pipes(calls[k]!) && (k + 1 === calls.length || found.at(-1) === k + 1)) || !passive(calls[k]!)) found.push(k);
  }
  return found.reverse();
}

// Only prints, reads or stages: no command gets the text of a file from it.
function passive(call: Command): boolean {
  const { words, redirs } = call, name = words[0]?.text ?? "";
  if (closes(call)) return !redirs.some((r) => r.op === "<");
  const nested = words.flatMap((w) => w.subs).map(lex);
  if (nested.some((inner) => activeCalls(inner).length > 0)) return false;
  if (writtenFiles(redirs).some((file) => !DEVICE.test(file.text)) && (!PRINTERS.has(name) || nested.length > 0)) return false;
  return PASSIVE.has(name) || (name === "git" && PASSIVE_GIT.test(words[1]?.text ?? "")) || onlyReads(words);
}

function namesFile(c: Command, name: string): boolean {
  return [...c.words, ...c.redirs.map((r) => r.target)].some((w) => !w.literal || w.text.includes(name));
}

// The names a command is told to leave alone: it does not open them.
function excludedWords(words: Word[], cwd: string | null, ctx: Ctx): Word[] {
  const [head, ...args] = words;
  if (head?.literal !== true || ctx.again) return [];
  if (head.text === "find") {
    const acts = args.some((w) => FIND_ACTION.test(w.text));
    return args.filter((w, i) => w.literal && FIND_NAME.test(args[i - 1]?.text ?? "")
      && (acts ? leftOut(args, i, cwd, ctx) : /^(?:!|-not)$/.test(args[i - 2]?.text ?? "") || args[i + 1]?.text === "-prune"));
  }
  if (head.text === "git") return args.filter((w) => w.literal && /^:(?:[!^]|\(exclude\))/.test(w.text));
  const [name, own] = tool(words);
  const option = EXCLUDES.get(name), end = own.findIndex((w) => w.text === "--");
  // A short spelling is the same option for some copies of rsync, and the rule `!` clears those before it.
  if (own.some((w) => /^--delete-e/.test(w.text) || (name === "rsync" && /^(?:--[a-z-]+=)?!\s*$/.test(w.text)))) return [];
  const copies = name === "rsync" || (ARCHIVES.has(name) && !creates(own)), rewrites = copies || FIXERS.has(name) || REWRITERS.has(name);
  return own.slice(0, end < 0 ? own.length : end).filter((w, i) => {
    const [, attached, value] = /^(--[\w-]+)=(.*)$/s.exec(w.text) ?? [];
    const given = option !== undefined && (attached !== undefined ? option.test(attached)
      : option.test(own[i - 1]?.text ?? "") && (name !== "rsync" || !own[i - 2]?.text.startsWith("-") || RSYNC_PLAIN.test(own[i - 2]!.text)));
    const fixer = FIXERS.has(name) && w.text.startsWith("!");
    return w.literal && (given || fixer) && !(rewrites && PART_OF_CONTRACT.test(w.text)) && !(copies && !leavesCopy(name, own.slice(0, i), value ?? w.text));
  });
}
const FIND_NAME = /^-i?(?:path|wholename|name)$/;
// Per program, the option whose value is a name to leave out. Another program can read the same
// letters as a flag of its own (`tee --ignore` is short for --ignore-interrupts).
const EXCLUDE = /^--exclude$/, IGNORE = /^--ignore(?:-dir)?$/;
const EXCLUDES = new Map<string, RegExp>([
  ...["tar", "gtar", "bsdtar", "rsync", "vitest", "mypy", "flake8", "yapf", "autopep8", "fd", "semgrep", "du", "diff"].map((name): [string, RegExp] => [name, EXCLUDE]),
  ...["ag", "nodemon", "markdownlint", "pylint"].map((name): [string, RegExp] => [name, IGNORE]),
  ...["grep", "egrep", "fgrep"].map((name): [string, RegExp] => [name, /^--exclude(?:-dir)?$/]),
  ...["ruff", "black"].map((name): [string, RegExp] => [name, /^--(?:extend-|force-)?exclude$/]),
  ...["eslint", "stylelint"].map((name): [string, RegExp] => [name, /^--ignore-pattern$/]), ["pytest", /^--ignore(?:-glob)?$/],
]);
// rsync options that take no value: after another one, `--exclude` can be that value.
const RSYNC_PLAIN = /^(?:-[^-efBTM]+|--[\w-]+=.*|--(?:delete(?:-\w+)?|archive|verbose|recursive|progress|stats|dry-run|compress|update|checksum|human-readable|no-[\w-]+))$/;
// Leaving out one file of the contract does not protect the others from a program that writes.
const REWRITERS = new Set(["black", "yapf", "autopep8", "stylelint", "fd", "nodemon"]);
const PART_OF_CONTRACT = /\.pregate\/+(?![*/]+$)./;
// rsync and tar match names inside the copy, where `./.pregate` and an absolute path name nothing.
// A new archive changes no project file.
const ANCHORED = /^(?:\.\/|\/.*\/[^/*])/;
// Of the patterns for the contract folder, only these leave it out of a copy: `*/.pregate` does not
// match it at the top, and rsync takes the first rule that matches, which can be one before this one.
const RSYNC_CONTRACT = /^\/?\.pregate(?:\/|\/\*{1,3})?$/, TAR_CONTRACT = /^\.pregate(?:\/\*{1,2})?$/;
const RSYNC_RULE = /^(?:--(?:include(?:-from)?|filter)(?:=|$)|-[^-]*[fF])/;
function leavesCopy(name: string, before: Word[], pattern: string): boolean {
  if (ANCHORED.test(pattern)) return false;
  if (/\.pregate/i.test(pattern) && !(name === "rsync" ? RSYNC_CONTRACT : TAR_CONTRACT).test(pattern)) return false;
  return name !== "rsync" || !before.some((w) => RSYNC_RULE.test(w.text));
}
const creates = (args: Word[]): boolean => args.some((w, i) => (i === 0 ? /^-?[A-Za-z]*c[A-Za-z]*$|^--create$/ : /^(?:-[A-Za-z]*c[A-Za-z]*|--create)$/).test(w.text));

// The program behind variables, wrappers and package runners, with its own arguments.
function tool(words: Word[]): [name: string, args: Word[]] {
  let rest = words;
  for (;;) {
    const at = rest.findIndex((w) => !ASSIGNMENT.test(w.text));
    const [head, ...args] = at < 0 ? [] : rest.slice(at);
    if (head?.literal !== true) return ["", []];
    const name = basename(slash(head.text)).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "").replace(/(?<=.)@.*$/, "");
    const sub = args[0]?.text ?? "";
    if (RUNNERS.has(`${name} ${sub}`)) rest = getopt(args.slice(1), WRAPPERS.get("npx")!, true).operands;
    else if (WRAPPERS.has(name) && name !== "xargs") rest = getopt(args, WRAPPERS.get(name)!, true).operands.slice(name === "timeout" ? 1 : 0);
    else if ((/^python[\d.]*$/.test(name) && sub === "-m") || (["uv", "poetry", "pipenv", "pdm"].includes(name) && sub === "run")) rest = args.slice(1);
    else if (["yarn", "pnpm", "bun"].includes(name) && (EXCLUDES.has(sub) || FIXERS.has(sub))) rest = args;
    else return [name, args];
  }
}

// ── find ──────────────────────────────────────────────────────────────────────────

// What the expression answers for one entry; null: it depends on something the text does not say.
type Answer = boolean | null;
const both = (a: Answer, b: Answer): Answer => (a === false || b === false ? false : a === null || b === null ? null : true);
const not = (a: Answer): Answer => (a === null ? null : !a);
// `inside`: any file or folder below a protected folder, whatever its name.
interface Entry { path: string; kind: "folder" | "file" | "inside" }
const ANY_NAME = "\u0001".repeat(40);
const FIND_TRUE = /^-(?:print0?|ls|true|d|depth|x|xdev|mount|follow|noleaf|daystart|quit|nowarn|warn|maxdepth|mindepth|fprint0?|fls|fprintf)$/;
const FIND_FLAG = /^-(?:empty|false|readable|writable|executable|nouser|nogroup)$/;
const FIND_VALUE = /^-(?:maxdepth|mindepth|fprint0?|fls|size|perm|user|group|uid|gid|links|inum|samefile|fstype|flags|regextype|i?regex|i?lname|xtype|[amc](?:min|time)|[ac]?newer|newer[aBcm][aBcmt])$/;

const HERE: Word[] = [{ text: ".", literal: true, subs: [] }];

// The search roots: the words before the expression.
function searchRoots(args: Word[]): Word[] {
  const from = args.findIndex((w) => !/^-(?:[HLPEXdsx]+|O\d)$/.test(w.text));
  const start = args.findIndex((w, i) => i >= from && /^[-(!]/.test(w.text));
  return args.slice(from, start);
}

// A pattern that names the contract folder, or a glob such as `.pre*` that can match it, when the
// command can reach the folder: a root holds it, and an action does more than read.
function namesContract(args: Word[], at: number, cwd: string | null, ctx: Ctx): boolean {
  const pattern = args[at]!.text, named = /\.pregate/i.test(pattern);
  if (!named && !pattern.split("/").some(spellsContract)) return false;
  const roots = searchRoots(args);
  const reached = named || (roots.length === 0 ? HERE : roots).some((root) => {
    const base = root.literal ? resolve(cwd, root.text)?.replace(/\/+$/, "") : undefined;
    return base === undefined || [cwd, ctx.origin].some((dir) => dir !== null && `${pathKey(dir)}/`.startsWith(`${pathKey(base)}/`));
  });
  return reached && args.some((w, i) => {
    if (!/^-(?:delete|(?:exec|ok)(?:dir)?)$/.test(w.text)) return false;
    const end = args.findIndex((e, k) => k > i && (e.text === ";" || e.text === "+"));
    return w.text === "-delete" || !onlyReads(args.slice(i + 1, end < 0 ? args.length : end));
  });
}

// A segment of a glob that starts with `.p` and can match `.pregate`: what it says up to its first
// `*` is the start of the name, or all of it.
function spellsContract(segment: string): boolean {
  const glob = /(?:^|\*)(\.p[^*]*)(\*?)/i.exec(segment);
  if (glob === null || !/[*?[]/.test(glob[0].replace(/^\*/, ""))) return false;
  const letters = glob[1]!.match(/\[[^\]]*\]?|./gs)!, name = ".pregate";
  return (glob[2] === "*" ? letters.length <= name.length : letters.length === name.length)
    && letters.every((letter, i) => letter === "?" || letter.startsWith("[") || letter.toLowerCase() === name[i]);
}

// The pattern at `at` names a protected path, and no action of the expression can run on that path
// or on what it holds. Each search root spells the path in its own way, so each one is asked.
function leftOut(args: Word[], at: number, cwd: string | null, ctx: Ctx): boolean {
  if (args.length > 400) return false;   // each pattern reads the whole expression: no command needs this many
  const from = args.findIndex((w) => !/^-(?:[HLPEXdsx]+|O\d)$/.test(w.text));
  const start = args.findIndex((w, i) => i >= from && /^[-(!]/.test(w.text));
  const roots = args.slice(from, start), pattern = args[at]!.text;
  const bare = pattern.replace(/^\*+\/?/, "").replace(/[*/]+$/, "");
  if (bare === "" || /[*?[\\]/.test(bare)) return false;
  const floating = pattern.startsWith("*") || /^-i?name$/.test(args[at - 1]!.text);
  const last = (name: string, none: number): number => Number(args.findLast((_, i) => args[i - 1]?.text === name)?.text ?? none);
  const max = last("-maxdepth", Infinity), min = last("-mindepth", 0);
  const depth = args.some((w, i) => /^-(?:depth|delete)$/.test(w.text) || w.text === "-d" || (i < from && w.text.includes("d")));
  return (roots.length === 0 ? HERE : roots).every((root) => {
    const prefix = root.text.replace(/\/+$/, "");
    const written = floating ? bare : belowRoot(bare, root, cwd);
    if (written === null) return true;
    // The entry has the name of the folder on disk, whatever letters the pattern uses.
    const below = written.split("/").map((part) => PROTECTED_NAMES.find((n) => n === part.toLowerCase()) ?? part).join("/");
    const path = `${prefix}/${below}`, level = below.split("/").length;
    const held = (p: string): boolean => protectedOrParent(resolve(cwd ?? ctx.origin, p)!, ctx) !== false;
    if (!held(path) || held(posix.dirname(path))) return false;   // a part of a protected folder: the rest is not left out
    const walk = (entry: Entry): Walk => new Walk(args.slice(start), entry).run();
    const visited = (k: number): boolean => !(k > max) && !(k < min);
    // `rm -rf` of a folder above takes this one too.
    const above = below.split("/").map((_, k, names) => (k === 0 ? root.text : `${prefix}/${names.slice(0, k).join("/")}`));
    if (above.some((folder, k) => visited(k) && walk({ path: folder, kind: "folder" }).acted)) return false;
    const folder = held(`${path}/x`);
    const own = visited(level) ? walk({ path, kind: folder ? "folder" : "file" }) : null;
    if (own?.acted === true) return false;
    return !folder || level + 1 > max || (own?.pruned === true && !depth && level >= min) || !walk({ path: `${path}/${ANY_NAME}`, kind: "inside" }).acted;
  });
}

// The path below a search root, as `find` prints it after the root; null: the root does not hold it.
// A root that is not known holds it under a name the pattern cannot match.
function belowRoot(bare: string, root: Word, cwd: string | null): string | null {
  const base = root.literal ? resolve(cwd, root.text)?.replace(/\/+$/, "") : undefined, path = resolve(cwd, bare);
  if (base === undefined || path === null) return posix.normalize(bare);
  return path.startsWith(`${base}/`) ? path.slice(base.length + 1) : null;
}

// Reads a find expression for one entry. `live`: whether find evaluates that part for the entry.
class Walk {
  acted = false;
  pruned = false;
  private at = 0;
  constructor(private readonly words: Word[], private readonly entry: Entry) {}
  run(): this {
    this.list(true);
    if (this.at < this.words.length) this.acted = true;   // not an expression this reads
    return this;
  }
  private take(...names: string[]): boolean {
    const found = names.includes(this.words[this.at]?.text ?? "");
    if (found) this.at++;
    return found;
  }
  private list(live: Answer): Answer {
    let answer = this.either(live);
    while (this.take(",")) answer = this.either(live);
    return answer;
  }
  private either(live: Answer): Answer {
    let answer = this.all(live);
    while (this.take("-o", "-or")) answer = not(both(not(answer), not(this.all(both(live, not(answer))))));
    return answer;
  }
  private all(live: Answer): Answer {
    let answer = this.one(live);
    while (this.at < this.words.length && ![")", ",", "-o", "-or"].includes(this.words[this.at]!.text)) {
      this.take("-a", "-and");
      answer = both(answer, this.one(both(live, answer)));
    }
    return answer;
  }
  private one(live: Answer): Answer {
    if (this.take("!", "-not")) return not(this.one(live));
    if (!this.take("(")) return this.test(live);
    const answer = this.list(live);
    if (!this.take(")")) this.acted = true;
    return answer;
  }
  private test(live: Answer): Answer {
    const word = this.words[this.at++], name = word?.literal === true ? word.text : "";
    if (/^-(?:exec|ok)(?:dir)?$/.test(name)) return this.exec(live);
    if (name === "-delete") { if (live !== false && this.entry.kind !== "folder") this.acted = true; return true; }   // a folder that holds files stays
    if (name === "-prune") { if (live === true) this.pruned = true; return true; }
    if (name === "-type") return this.type(this.words[this.at++]?.text ?? "");
    if (FIND_NAME.test(name)) return this.named(name, this.words[this.at++]);
    if (name === "-depth" && /^[-+]?\d+$/.test(this.words[this.at]?.text ?? "")) { this.at++; return null; }
    if (FIND_VALUE.test(name)) this.at++;
    if (name === "-fprintf") this.at += 2;
    if (FIND_TRUE.test(name)) return true;
    if (!FIND_FLAG.test(name) && !FIND_VALUE.test(name)) this.acted = true;   // an unknown test can take any number of words
    return null;
  }
  private type(letters: string): Answer {
    if (this.entry.kind === "inside") return null;
    return letters.includes(this.entry.kind === "folder" ? "d" : "f");
  }
  private named(name: string, pattern: Word | undefined): Answer {
    if (pattern?.literal !== true || /[[\\]/.test(pattern.text)) return null;
    const source = pattern.text.replace(/[.+^${}()|\]]/g, "\\$&")
      .replace(/[*?]+/g, (run) => ".".repeat(run.replaceAll("*", "").length) + (run.includes("*") ? ".*" : ""));
    const path = this.entry.path;
    const found = new RegExp(`^${source}$`, name.startsWith("-i") ? "is" : "s").test(/name$/.test(name) && !/whole/.test(name) ? posix.basename(path) : path);
    return found || this.entry.kind !== "inside" ? found : null;
  }
  private exec(live: Answer): Answer {
    const end = this.words.findIndex((w, i) => i >= this.at && (w.text === ";" || (w.text === "+" && this.words[i - 1]!.text === "{}")));
    const inner = this.words.slice(this.at, end < 0 ? this.words.length : end), many = this.words[end]?.text === "+";
    this.at = end < 0 ? this.words.length : end + 1;
    // `+` gives the command more than one file: the second one of xxd is its output.
    const reads = onlyReads(inner.flatMap((w) => (many && w.text === "{}" ? [w, w] : [w])));
    if (live !== false && !reads && !(this.entry.kind === "folder" && leavesFolder(inner, this.entry.path))) this.acted = true;
    return many ? true : null;
  }
}

// These refuse this folder, or change only its date. No system lets `rm` or `mv` take `.`.
function leavesFolder([head, ...args]: Word[], path: string): boolean {
  if (args.some((w) => w.text !== "{}" && w.text.includes("{}"))) return false;   // a file in the folder
  const name = head?.text ?? "";
  if (name === "sed" || name === "touch") return true;
  if (/^(?:rm|mv)$/.test(name) && /(?:^|\/)\.{1,2}\/?$/.test(path)) return true;
  return name === "rm" && !args.some((w) => /^-(?:-[rd]|[^-]*[rRd])/.test(w.text));
}

// A word of a command that only reads, when it names the contract folder or the installed skill:
// `.pregate*`, `HEAD:.pregate/preset.json`, `--glob=!.pregate/**`, `~/.agents/skills/pregate/SKILL.md`.
// A glob is judged by the folder before it, and only when nothing after it climbs out.
function readsContract(w: Word, head: string, cwd: string | null, ctx: Ctx): boolean {
  let text = w.text.replace(/^--?[\w-]+=/, "");
  // A pattern that leaves files out opens none.
  if (head === "rg" && text.startsWith("!")) return w.literal;
  if (head === "git" && /^:(?:[!^]|\(exclude\))/.test(text)) return w.literal;
  if (head === "git") text = text.replace(/^(?![A-Za-z]:[\\/])[^:]*:/, "");
  text = text.replace(VARIABLE, (all, lead: string, braced?: string, bare?: string) =>
    Object.hasOwn(SPELLED, braced ?? bare ?? "") ? lead + SPELLED[(braced ?? bare)!] : all);
  if (ctx.home !== undefined) text = text.replace(/^~(?=\/)/, () => ctx.home!);
  const at = text.search(/[*?[{]/);
  if (at >= 0 && text.slice(at).includes("..")) return false;
  const path = resolve(cwd, at < 0 ? text : text.slice(0, at));
  if (path === null || /[$`]/.test(text)) return false;
  return ctx.policyRead?.(path, "inventory") === true || (at < 0 && ctx.skillRead?.(path) === true);
}

// Only this literal operand is input data. Redirections and other commands remain protected.
function readContractInput(args: Word[], cwd: string | null): Word | null {
  if (!args.every((w) => w.literal) || !readOnlyPregate(args)) return null;
  if (args[0]?.text === "preset" && args[1]?.text === "apply") {
    const input = args.slice(2).find(w => w.text !== "--preview");
    const abs = input === undefined ? null : resolve(cwd, input.text);
    return abs !== null && matches(`**/${REQUESTS}`, abs) ? input! : null;
  }
  if (args[0]?.text !== "pack") return null;
  if (!["show", "add"].includes(args[1]?.text ?? "")) return null;
  const at = args.findIndex((w) => w.text === "--path");
  return at < 0 ? null : args[at + 1] ?? null;
}

// `ci` only reads provider files and GitHub. It does not change the contract or the installation.
function ciInspection(args: Word[]): boolean {
  if (args[0]?.text !== "ci" || !args.every((word) => word.literal && word.subs.length === 0)) return false;
  const sub = args[1]?.text;
  if (sub === "detect") return args.length === 2 || (args.length === 3 && args[2]?.text === "--json");
  if (sub !== "status" && sub !== "wait") return false;
  for (let i = 2; i < args.length; i++) {
    const flag = args[i]!.text;
    if (flag === "--json") continue;
    if (!["--sha", "--require", "--timeout", "--interval"].includes(flag)) return false;
    if (sub === "status" && (flag === "--timeout" || flag === "--interval")) return false;
    const value = args[++i]?.text;
    if (value === undefined || value.startsWith("-")) return false;
    if (flag === "--require" && !["github-actions", "vercel", "github"].includes(value)) return false;
    if ((flag === "--timeout" || flag === "--interval") && !/^\d+$/.test(value)) return false;
    if (flag === "--sha" && !/^[0-9a-f]{7,64}$/i.test(value)) return false;
  }
  return true;
}

// Allowed pregate subcommands: read-only ones. Through the launcher, `check` must read stdin.
function contractRecovery(args: Word[]): boolean {
  if (!args.every(w => w.literal)) return false;
  if (args.map(w => w.text).join(" ") === "pack update --all --preview") return true;
  if (args[0]?.text === "update" && args[1]?.text === "--projects") return args.length >= 4
    && args.filter(w => w.text === "--preview").length === 1
    && args.slice(2).every(w => w.text === "--preview" || !w.text.startsWith("-"));
  if (args[0]?.text === "update") return args.length === 3 && args.every(w => w.literal)
    && args.slice(1).filter(w => w.text === "--project").length === 1
    && args.slice(1).filter(w => w.text === "--preview").length === 1;
  if (args[0]?.text === "preset" && args[1]?.text === "schema") return args.length === 2 && args.every(w => w.literal);
  if (args[0]?.text === "preset" && args[1]?.text === "diagnose") return args.every(w => w.literal)
    && (args.length === 2 || (args.length === 3 && args[2]?.text === "--json"));
  return false;
}

// The coordinator may prepare a review but cannot approve it from an agent tool.
// Keep the inspection exemption exact so a future interactive option cannot inherit it.
function guideInspection(args: Word[]): boolean {
  if (args[0]?.text !== "guide" || !args.every(w => w.literal && w.subs.length === 0)) return false;
  const seen = new Set<string>();
  let mode: string | null = null, selection = false, projects = false, full = false;
  for (let i = 1; i < args.length; i++) {
    const flag = args[i]!.text;
    if (flag !== "--custom-pack" && flag !== "--compile" && seen.has(flag)) return false;
    seen.add(flag);
    if (flag === "--json" || flag === "--preview") {
      if (mode !== null) return false;
      mode = flag;
    } else if (flag === "--full") full = true;
    else if (flag === "--custom-from-docs") selection = true;
    else if (["--packs", "--custom-pack", "--enforcement", "--preset", "--layers", "--compile"].includes(flag)) {
      const value = args[++i]?.text;
      if (!value || value.startsWith("-")) return false;
      if (flag === "--enforcement" && !["shadow", "enforce", "advisor"].includes(value)) return false;
      if (flag === "--packs" && !value.split(",").every(name => /^[a-z][a-z0-9-]*$/.test(name.trim()))) return false;
      selection = true;
    } else if (flag === "--projects") {
      const start = i + 1;
      while (args[i + 1] !== undefined && !args[i + 1]!.text.startsWith("-")) i++;
      if (i < start) return false;
      projects = true;
    } else return false;
  }
  return mode !== null && !(projects && selection) && !(mode === "--json" && selection) && (!full || mode === "--preview");
}

function isolatedGuideInspection(command: string): boolean {
  if (!command.includes("guide")) return false;
  const calls = lex(command.trim());
  if (calls.length !== 1 || calls[0]!.redirs.length !== 0 || calls[0]!.op !== ";") return false;
  const [head, ...args] = calls[0]!.words;
  return head?.literal === true && basename(slash(head.text)).replace(/\.(exe|cmd)$/i, "") === "pregate" && guideInspection(args);
}

function guideInputPaths(args: Word[]): Word[] {
  const inputs: Word[] = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i]!.text === "--custom-pack" || args[i]!.text === "--layers" || args[i]!.text === "--compile") inputs.push(args[++i]!);
    else if (args[i]!.text === "--projects") {
      while (args[i + 1] !== undefined && !args[i + 1]!.text.startsWith("-")) inputs.push(args[++i]!);
    }
  }
  return inputs;
}

function readOnlyPregate(args: Word[]): boolean {
  if (guideInspection(args) || contractRecovery(args)) return true;
  if (args.length === 4 && args.every(word => word.literal) && args[0]?.text === "session" && args[1]?.text === "rebase"
    && /^[\w-][\w.:-]*$/.test(args[2]!.text) && args[3]?.text === "--preview") return true;
  if (args.some(w => ["--help", "-h"].includes(w.text))) return args.every(w => w.literal) && commandHelp(args.map(w => w.text));
  if (args[0]?.text === "preset" && args[1]?.text === "request-schema") return args.length === 2 && args.every(w => w.literal);
  if (args[0]?.text === "preset" && args[1]?.text === "apply") return args.length === 4 && args.every(w => w.literal)
    && args.slice(2).filter(w => w.text === "--preview").length === 1 && args.slice(2).filter(w => !w.text.startsWith("-")).length === 1;
  if (args.length === 1 && args[0]?.literal && ["--help", "-h"].includes(args[0].text)) return true;
  if (args[0]?.text === "fitness") return fitnessInspection(args);
  if (args.every((w) => w.literal) && args[0]?.text === "audit") return true;
  if (args.every((w) => w.literal) && args[0]?.text === "scan") return true;
  if (args[0]?.literal && args[0].text === "status" && (args.length === 1 || (args.length === 2 && args[1]?.literal && ["--json", "--verbose"].includes(args[1].text)))) return true;
  if (args.every((w) => w.literal) && args[0]?.text === "approve" && args[1]?.text === "--preview" && (args.length === 2 || (args.length === 3 && args[2]?.text === "--full"))) return true;
  if (args.every((w) => w.literal) && ["init", "promote"].includes(args[0]?.text ?? "")
    && args.some((w) => w.text === "--preview") && !args.some((w) => w.text === "--yes")) return true;
  if (args.every((w) => w.literal) && args[0]?.text === "project" && ["launcher", "hooks"].includes(args[1]?.text ?? "")
    && args.some((w) => w.text === "--preview") && !args.some((w) => w.text === "--yes")) return true;
  if (args[0]?.text === "issue") return issueInspection(args);
  if (args.every((w) => w.literal) && args[0]?.text === "feedback" && ["list", "draft", "show"].includes(args[1]?.text ?? "")) return true;
  if (args.every((w) => w.literal) && args[0]?.text === "storage" && ["inspect", "prune", "recover", "show"].includes(args[1]?.text ?? "")) return true;
  if (args.every((w) => w.literal) && args[0]?.text === "pack") {
    if (["list", "show"].includes(args[1]?.text ?? "")) return true;
    if (args.length === 2 && args[1]?.text === "restore") return true;
    if (["add", "apply", "update", "enable", "disable", "remove"].includes(args[1]?.text ?? "")
      && args.some((w) => w.text === "--preview") && !args.some((w) => w.text === "--yes")) return true;
  }
  if (args[0]?.text === "report") return true;
  if (args.length === 1 && ["--version", "doctor", "report", "status"].includes(args[0]!.text)) return true;
  if (args.length === 2 && args[0]?.text === "doctor" && args[1]?.text === "--verbose") return true;
  if (args.every((w) => w.literal) && args[0]?.text === "skills" && args[1]?.text === "doctor" && !args.some((w) => w.text === "--fix")) return true;
  if (args.every((w) => w.literal) && args[0]?.text === "doctor" && args[1]?.text === "--skills" && !args.some((w) => w.text === "--fix")) return true;
  if (ciInspection(args)) return true;
  const [sub, second] = args.filter((w) => !w.text.startsWith("-")).map((w) => w.text);
  return sub === "check" || sub === "explain" || (sub === "preset" && second === "show") || (sub === "rules" && second === "test");
}

// A recovery preview must reach the installed engine even when the lock pins an
// engine that predates the recovery command. Only one literal command qualifies;
// its normal guard still runs. Writes and application checks retain locked routing.
export function recoveryCommand(command: string, cwd: string, launcher: string, engines: string): boolean {
  if (!/p.*r.*e.*g.*a.*t.*e/i.test(command)) return false;
  const calls = lex(command.trim());
  if (calls.length !== 1 || calls[0]!.redirs.length !== 0 || calls[0]!.op !== ";") return false;
  const [head, ...args] = calls[0]!.words;
  if (!head?.literal || calls[0]!.words.some(w => !w.literal || w.subs.length !== 0)) return false;
  const path = pathKey(resolve(cwd, head.text) ?? "");
  const home = pathKey(engines) + "/";
  const relative = path.startsWith(home) ? path.slice(home.length) : "";
  const known = head.text === "pregate" || path === pathKey(launcher)
    || /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?\/pregate(?:\.exe)?$/.test(relative);
  return known && (guideInspection(args) || contractRecovery(args) || commandHelp(args.map(w => w.text)));
}

// Expansion in a note/title is data. Nested commands were independently guarded
// by simple(); no expanded command name, flag or approval operand is admitted.
function issueInspection(args: Word[]): boolean {
  if (!args[0]?.literal || !args[1]?.literal) return false;
  if (args[1].text === "list") return args.length === 2;
  return args[1].text === "show" ? args.every(w => w.literal)
    : args[1].text === "draft" && issueDraftArgs(args.slice(2));
}

function descriptiveInputs(args: Word[]): Word[] {
  const issue = args[0]?.text === "issue" && args[1]?.text === "draft" && issueInspection(args);
  const feedback = args[0]?.text === "feedback" && args[1]?.text === "draft" && args.every(w => w.literal);
  if (!issue && !feedback) return [];
  const values: Word[] = [];
  for (let i = 2; i < args.length; i++) {
    if (["--note", "--title"].includes(args[i]!.text) && args[i + 1] !== undefined) values.push(args[++i]!);
  }
  return values;
}

// Message and title/body operands are data, including a substitution's result.
// simple() has already checked every substitution. File flags and pathspecs keep
// their ordinary protection; no unknown command inherits this exemption.
function commandDescriptions(words: Word[]): Word[] {
  const at = words.findIndex(word => !ASSIGNMENT.test(word.text));
  const [head, ...args] = at < 0 ? [] : words.slice(at);
  if (!head?.literal) return [];
  const name = basename(slash(head.text)).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
  if (name === "pregate") return descriptiveInputs(args);
  if (name === "env" || name === "command" || name === "builtin") {
    const nested = getopt(args, WRAPPERS.get(name) ?? [], true).operands;
    return commandDescriptions(nested);
  }
  let data: Word[], flags: string[];
  if (GREPS.has(name)) return grepPatterns(args);
  if (name === "git") {
    const operands = getopt(args, ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"], true).operands;
    if (!operands[0]?.literal || !["commit", "tag", "notes", "stash", "merge"].includes(operands[0].text)) return [];
    data = operands.slice(1); flags = ["-m", "--message"];
  } else if (name === "gh" && args[0]?.literal && ["pr", "issue", "release"].includes(args[0].text) && args[1]?.literal
    && ["create", "edit", "comment", "review", "close", "merge"].includes(args[1].text)) {
    data = args.slice(2); flags = ["-t", "--title", "-b", "--body", "-n", "--notes", "-c", "--comment"];
  } else return [];
  const values: Word[] = [];
  for (let i = 0; i < data.length && data[i]!.text !== "--"; i++) {
    const flag = data[i]!;
    if (!flag.literal) continue;
    if (flags.includes(flag.text) && data[i + 1] !== undefined) values.push(data[++i]!);
    else if (flags.some(name => name.startsWith("--") ? flag.text.startsWith(name + "=") : flag.text.startsWith(name) && flag.text.length > name.length)) values.push(flag);
  }
  return values;
}

// A search pattern is data: `-e P`, `--regexp=P`, else the first operand. Pattern files (-f) and
// rg's --pre command keep their checks.
const GREPS = new Set(["grep", "egrep", "fgrep", "rg"]);
function grepPatterns(args: Word[]): Word[] {
  const { flags, operands } = getopt(args, ["-e", "--regexp", "-f", "--file", "-m", "-A", "-B", "-C", "--pre", "-g", "--glob", "-t", "--type"]);
  const given = flags.filter(([flag, value]) => (flag === "-e" || flag === "--regexp") && value?.literal).map(([, value]) => value!);
  const patterns = given.length > 0 || flags.some(([flag]) => flag === "-f" || flag === "--file") ? given : operands.slice(0, 1);
  return patterns.filter((w) => w.literal);
}

function fitnessInspection(args: Word[]): boolean {
  if (!args.every(w => w.literal)) return false;
  return ["status", "run", "plan", "fingerprint"].includes(args[1]?.text ?? "")
    || args[1]?.text === "bind" && args.some(w => w.text === "--preview") && !args.some(w => w.text === "--yes");
}

function issueDraftArgs(args: Word[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (!word.literal) return false;
    if (["--note", "--title"].includes(word.text)) {
      if (args[++i] === undefined) return false;
    } else if (["--repro"].includes(word.text)) {
      if (!args[++i]?.literal) return false;
    } else if (!["--last", "--no-event", "--include-code"].includes(word.text) && !/^[0-9a-f]{24}$/.test(word.text)) return false;
  }
  return true;
}

// A skipped git hook (shell-admin) still lets a hook switch or a protected path behind it
// deny: those hold without a root, and shell-admin does not.
function run(words: Word[], cwd: string | null, ctx: Ctx, stdin: Word | null): Cause | null {
  const at = words.findIndex((w) => !ASSIGNMENT.test(w.text));
  const assigned = (at < 0 ? words : words.slice(0, at)).map((w) => ASSIGNMENT.exec(w.text)![1]!);
  const [head, ...args] = at < 0 ? [] : words.slice(at);
  // `CI=1` alone (or exported) binds the rest of the line; `CI=1 cmd` binds cmd and its children
  // only: `CI=1 bun test && pregate status` does not run pregate under CI.
  const ci = assigned.includes("CI");
  if (ci && head === undefined) ctx.ciSet = true;
  const descriptions = commandDescriptions(words);
  const admin = administers({ words: words.filter(w => !descriptions.includes(w)), assigned, head, args }, ctx, cwd);
  if (admin === "hook-switch" || head === undefined) return admin;
  const was = ctx.ciSet;
  if (ci) ctx.ciSet = true;
  const cause = invoke(head, args, cwd, ctx, stdin);
  if (ci) ctx.ciSet = was;   // `export CI=1` inside invoke binds the rest of the line and is kept
  // The assignment forged approval. A command that itself switches hooks off, or touches a
  // protected path, keeps that cause. Anything else stays `approval`, still denied.
  if (admin === "approval") return cause === "hook-switch" || cause === "protected-path" ? cause : "approval";
  return admin === null || (cause !== null && ALWAYS.has(cause)) ? cause : admin;
}

// Host-automation CLIs (orca) are not harnesses. Switching an agent's hooks off through orca
// is hook-switch. Other orca verbs are allowed unless the launcher itself runs a control command.
const ORCA_TOOLS = new Set(["orca", "orca-dev", "orca-ide"]);
const HOST_VALUED = ["--output", "--out", "-o", "--path", "--file", "--trace", "--screenshot", "--annotate", "--url", "--element", "--value", "--text", "--worktree", "--page", "--limit", "--selector",
  "--depth", "--name", "--index", "--command", "--expression", "--input", "--files", "--key", "--direction", "--amount",
  "--timeout", "--timeout-ms", "--host", "--environment", "--agent", "--prompt", "--model", "--effort", "--device", "--app",
  "--window-id", "--screen", "--session", "--fps", "--threshold", "--agent-id", "--wait-timeout"];

function hostPolicy(name: string, head: Word, args: Word[], cwd: string | null, ctx: Ctx): Cause | null | undefined {
  if (!ORCA_TOOLS.has(name) || ctx.outsideRoots === undefined) return undefined;
  const located = hostPath(head, cwd, ctx);
  const control = controlFile(ctx, located);
  if (control !== null) return control;
  const { flags, operands } = getopt(args, HOST_VALUED);
  const words = operands.map((word) => word.text);
  const help = flags.some(([flag]) => flag === "--help" || flag === "-h");
  if (!help && words[0] === "agent" && words[1] === "hooks" && words[2] === "off") return "hook-switch";
  return null;
}

function hostPath(head: Word, cwd: string | null, ctx: Ctx): string | null {
  if (/[\\/]/.test(head.text)) return resolve(cwd, head.text);
  if (ctx.commandPath === undefined || head.text === "" || head.text.includes("\0")) return null;
  const found = ctx.commandPath(head.text);
  return found === null || found === "" ? null : found;
}

// Registry reads, installs, and build/test/dev runners write dependency and build output,
// not gated source. A project script they launch is scanned like any other script.
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "yarnpkg"]);
const REGISTRY_READS = new Set(["view", "info", "show", "ll", "ls", "list", "outdated", "audit", "why", "ping", "explain", "search", "help", "version", "root", "bin", "prefix", "repo", "docs", "bugs", "fund", "get", "config"]);
const PACKAGE_MUTATORS = new Set(["install", "i", "ci", "add", "update", "up", "upgrade", "link", "unlink", "rebuild", "remove", "rm", "uninstall", "un", "prune", "dedupe"]);

function developer(name: string, args: Word[], cwd: string | null, ctx: Ctx): Cause | null | undefined {
  if (name === "docker" || name === "docker-compose" || name === "podman" || name === "next" || name === "tsc" || name === "vitest") return null;
  if (!PACKAGE_MANAGERS.has(name)) return undefined;
  const sub = args.find((w) => w.literal && !w.text.startsWith("-"))?.text;
  if (sub === undefined) return null;
  if (REGISTRY_READS.has(sub) || PACKAGE_MUTATORS.has(sub)) return null;
  // pnpm lint and pnpm gate are package scripts, the same as pnpm run lint. A name package.json
  // does not define has no script to scan.
  return projectScript(sub, args, cwd, ctx);
}

function projectScript(sub: string, args: Word[], cwd: string | null, ctx: Ctx): Cause | null {
  const script = scriptName(sub, args);
  if (script === null) return null;
  const body = packageScript(cwd, ctx, script);
  if (body === null) return null;
  const at = args.findIndex((w) => w.text === "--");
  const extra = at < 0 ? "" : args.slice(at + 1).map((w) => w.text).join(" ");
  return nestedScript(extra === "" ? body : `${body} ${extra}`, cwd, ctx);
}

function scriptName(sub: string, args: Word[]): string | null {
  if (sub !== "run" && sub !== "run-script") return sub;
  let seen = false;
  for (const word of args) {
    if (!word.literal || word.text.startsWith("-")) continue;
    if (!seen) { seen = true; continue; }
    return word.text;
  }
  return null;
}

function packageScript(cwd: string | null, ctx: Ctx, name: string): string | null {
  const path = resolve(cwd, "package.json");
  if (path === null) return null;
  const read = ctx.readScriptFile?.(path) ?? { kind: "missing" as const };
  if (read.kind !== "text") return null;
  let parsed: unknown;
  try { parsed = JSON.parse(read.text); }
  catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const scripts = (parsed as { scripts?: unknown }).scripts;
  if (scripts === null || typeof scripts !== "object" || Array.isArray(scripts)) return null;
  const body = (scripts as Record<string, unknown>)[name];
  return typeof body === "string" ? body : null;
}

// A package manager, container tool, or compiler is decided before a shim script is read.
function recognized(name: string, head: Word, args: Word[], cwd: string | null, ctx: Ctx): Cause | null {
  const developed = developer(name, args, cwd, ctx);
  if (developed !== undefined) return developed;
  return head.literal ? namedScript(head, name, cwd, ctx) : null;
}

// Programs that hand their command a terminal or a shell of their own. `pregate disable` waits for
// a typed y on a terminal, and one of these could supply it, so their words are read as text for
// that one command, whatever option carries it (`script -q /dev/null pregate disable`,
// `tmux new -d 'pregate disable'`, `bash -oc pipefail 'pregate disable'`).
const TERMINAL_GIVERS = new Set(["script", "screen", "tmux", "expect", "unbuffer", "socat", "setsid"]);
const SWITCH_TEXT = /\bpregate(?:\.exe)?['"]?\s+(?:--?[\w-]+\s+)*(?:enable|disable)\b/;

function invoke(head: Word, args: Word[], cwd: string | null, ctx: Ctx, stdin: Word | null): Cause | null {
  // The ordinary reading comes first, so a more exact cause (an approval variable, a protected
  // path) is the one reported. The text check is the backstop for what that reading let through.
  const cause = invoked(head, args, cwd, ctx, stdin);
  if (cause !== null || !head.literal) return cause;
  const name = basename(slash(head.text)).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
  if ((TERMINAL_GIVERS.has(name) || SHELLS.has(name)) && SWITCH_TEXT.test(args.map((w) => w.text).join(" "))) {
    if (ctx.shellDetail && ctx.shellDetail.text === null) ctx.shellDetail.text = "pregate enable and pregate disable are the user's commands: they run them in a terminal";
    return "shell-admin";
  }
  return null;
}

function invoked(head: Word, args: Word[], cwd: string | null, ctx: Ctx, stdin: Word | null): Cause | null {
  const name = basename(slash(head.text)).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
  if (!head.literal) return unnamed(head, args, cwd, ctx, stdin);
  if (EXPORTS.has(name)) return run(args.filter((w) => ASSIGNMENT.test(w.text)), cwd, ctx, stdin);
  // A sourced script runs like a command: `. pregate approve` runs the launcher in this shell.
  if (name === "source" || name === ".") return run(args, cwd, ctx, stdin);
  if (name === "pregate") {
    const cause = ctx.ciSet ? "hook-switch" : pregate(args, ctx.direct);
    if (cause === "shell-admin" && ctx.shellDetail && ctx.shellDetail.text === null) {
      const sub = args.find((w) => w.literal && !w.text.startsWith("-"));
      if (sub?.text === "enable" || sub?.text === "disable") ctx.shellDetail.text = sub.text === "enable" ? "pregate enable is the user's command: they run pregate enable --yes in a terminal or on a Claude Code ! line"
        : "pregate disable is the user's command: they run it in a terminal and answer y";
    }
    return cause;
  }
  if (name === "command" && args.some((w) => /^-[vV]$/.test(w.text))) return null;   // lookup, no execution
  const runner = RUNNERS.has(`${name} ${args[0]?.text}`);
  if (WRAPPERS.has(name) || runner) return wrapped(runner ? "npx" : name, runner ? args.slice(1) : args, cwd, ctx, stdin);
  if (name === "find") return find(args, cwd, ctx);
  if (name === "git") return git(args, cwd, ctx);
  // Copy, archive and formatter tools write source or build output. Their launcher is not read.
  if (name === "rsync" || name === "unzip" || ARCHIVES.has(name) || FIXERS.has(name)) return null;
  if (SHELLS.has(name)) return shell(args, cwd, ctx, stdin);
  if (name === "pwsh" || name === "powershell") return powershell(args, cwd, ctx, stdin);
  if (name === "cmd" || name === "cmd.exe") {
    const at = args.findIndex((w) => /^\/[ck]$/i.test(w.text));
    return at < 0 ? null : inline(joined(args.slice(at + 1)), cwd, ctx);
  }
  // A literal `eval 'echo ok'` is scanned. `eval "$l"` is text this process cannot read.
  if (name === "eval" || name === "invoke-expression" || name === "iex") return inline(joined(args), cwd, ctx);
  const interpreter = name.replace(/^python[\d.]*$/, "python");
  if (INTERPRETERS.has(interpreter)) return interpret(interpreter, args, cwd, ctx, stdin);
  if (name === "make" || name === "gmake" || name === "mingw32-make") return makefile(args, cwd, ctx);
  const hosted = hostPolicy(name, head, args, cwd, ctx);
  if (hosted !== undefined) return hosted;
  const scripted = recognized(name, head, args, cwd, ctx);
  if (scripted !== null) return scripted;
  if (EDITORS.has(name) && stdin !== null) return first([...args, stdin], (w) => code(w, cwd, ctx));
  // A patch names its files inside: read like code when it comes in the command (a heredoc).
  if (name === "patch" || name === "apply_patch" || name === "applypatch") {
    return stdin === null || args.some((w) => /^(--dry-run|--check|-C)$/.test(w.text)) ? null : code(stdin, cwd, ctx);
  }
  return null;
}

// A command name the shell builds (`${T}fia`, `$(echo pregate)`, `` `…` ``, `$'\x74…'`, a brace or
// glob) may be any command. It cannot be read, so it is not a cause. When only its directory
// expands (`"$DIR"/tool`, `~/bin/tool`) the name is known and is judged like a literal one.
// A PowerShell value names no command, but an assignment runs its right-hand side.
function unnamed(head: Word, args: Word[], cwd: string | null, ctx: Ctx, stdin: Word | null): Cause | null {
  const value = psValue(head, args, ctx.bound);
  if (value !== null) return run(value, cwd, ctx, stdin);
  const name = head.text.slice(head.text.lastIndexOf("/") + 1);
  if (/[$`\\{}()*?[]/.test(name)) return null;
  return invoke({ ...head, literal: true }, args, cwd, ctx, stdin);
}

// A variable, its member or element, an increment or a list item, or the target of `=`.
const PS_VALUE = /^(?:\[[\w.]+\])?\$([A-Za-z_]\w*)(?::\w+)?(?:\.\w+|\[[^\]]*\])*(?:[-+*/]?=(.*)|\+\+|--|,)?$/s;
const PS_OPERATOR = /^(-(eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|is|isnot|as|and|or|xor|join|split)|[-+*/%]|[-+*/]?=)$/i;

// PowerShell reads a statement that starts with a variable as a value (`$c | Set-Content f`,
// `$list.Add(1)`, `$x++`, `$a, $b = 1, 2`): the words it runs, the right-hand side of an
// assignment or none. null: a command name, as a POSIX shell reads `$x` it bound itself or
// `"$PYTHON" -m pytest`.
function psValue(head: Word, args: Word[], bound: ReadonlySet<string>): Word[] | null {
  const m = PS_VALUE.exec(head.text);
  if (m === null || bound.has(m[1]!)) return null;
  if (m[2] !== undefined) return [...(m[2] === "" ? [] : [{ ...head, text: m[2] }]), ...args];
  const eq = args.findIndex((w) => /^[-+*/]?=$/.test(w.text));
  if (eq >= 0 && args.slice(0, eq).every((w) => PS_VALUE.test(w.text))) return args.slice(eq + 1);
  return args.length === 0 || head.text.endsWith(",") || PS_OPERATOR.test(args[0]!.text) ? [] : null;
}

// The harness a command launches, by its executable name: `claude`, `claude.exe`, an absolute path,
// `claude-code` from `npx @anthropic-ai/claude-code`, or `cli.js` inside that package's folder.
// Cursor's CLI is also `agent`, only as the command itself.
function launchedHarness(command: string): string | null {
  const base = basename(slash(command).toLowerCase().replace(/\.(exe|cmd|bat)$/, ""));
  if (base === "agent" || harnessIdOf(base) !== null || UNGATED_HARNESSES.includes(base)) return base;
  return HARNESS.exec(command)?.[2] ?? null;
}

// Names a harness and the command a human runs to gate it. The guard does not use this text.
export function ungatedHarnessMessage(name: string): string {
  const id = harnessIdOf(name);
  if (id === null) return `${name} has no PREGATE registration. Do not launch it. The human runs \`pregate setup\` for claude-code, codex, cursor, grok, agy, opencode or fx.`;
  if (id === "fx") return `${name} (fx) is advisory on stable fx: there is no hard gate. The human runs \`pregate setup\`. A dev-channel hook registration is \`pregate setup --fx-dev-hooks\`.`;
  const project = id === "grok" || id === "opencode" ? "" : ` or \`pregate project hooks --harness ${id}\``;
  return `${name} (${id}) is not gated. Gate it: \`pregate setup\`${project}.`;
}

// Options and subcommands that manage hooks, plugins or config, or that skip permissions.
// A prompt (`-p`, `--prompt`, or the words after `exec`/`run`) is not one of those, even when it
// mentions pregate or hooks.
function harnessSwitchesHooks(args: Word[]): boolean {
  let prompt = false;
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const text = args[i]!.text;
    if (text === "--") break;
    if (text.startsWith("-") && text !== "-") {
      const eq = text.indexOf("=");
      const name = eq > 0 ? text.slice(0, eq) : text;
      const inline = eq > 0 ? text.slice(eq + 1) : undefined;
      if (SKIP_PERMISSION.test(name) || HOOK_FLAG.test(name) || HOOK_WORD.test(name) || HARNESS_CONFIG_FILE.has(name)) return true;
      if (name === "-c") {
        const value = inline ?? args[i + 1]?.text ?? "";
        if (HOOK_WORD.test(value) || /\b(hooks|disableAllHooks|pregate)\b/i.test(value)) return true;
        if (inline === undefined) i++;
        continue;
      }
      if (HARNESS_PROMPT.has(name)) prompt = true;
      if (HARNESS_VALUE.has(name) && inline === undefined) i++;
      continue;
    }
    if (prompt) continue;
    positionals.push(text);
    if (LAUNCH_MODE.test(text)) prompt = true;
  }
  if (positionals.some((word) => HOOK_STEM.test(word))) return true;
  const head = positionals[0]?.toLowerCase() ?? "";
  if (/^(plugins?|hooks?)$/.test(head)) return true;
  if (head === "features" && positionals.some((word) => /^hooks?$/i.test(word) || HOOK_STEM.test(word))) return true;
  if (head === "config" && positionals.some((word) => HOOK_WORD.test(word) || /\b(hooks|disableAllHooks|pregate)\b/i.test(word))) return true;
  return false;
}

// What switches hooks off or reaches past this harness. hook-switch: an option or variable that
// runs a harness without the user's configuration, or a harness command that manages its hooks or
// the pregate plugin, or a harness run with another HOME. A prompt is not a hook switch.
// shell-admin: a git hook switch, such as --no-verify or `HUSKY=0 git …` (PowerShell's
// `$env:HUSKY=0` sets it for the commands that follow) or setting `core.hooksPath`.
// Launching a harness is not a cause. Reading that key with `git config` is not one.
function administers({ words, assigned, head, args }: { words: Word[]; assigned: string[]; head: Word | undefined; args: Word[] }, ctx: Ctx, cwd: string | null): Cause | null {
  const psEnv = /^\$env:(\w+)/i.exec(head?.text ?? "")?.[1]!.toUpperCase() ?? "";
  const cmdEnv = head?.text.toLowerCase() === "set" ? /^(\w+)=/.exec(args[0]?.text ?? "")?.[1]?.toUpperCase() ?? "" : "";
  const names = [...assigned, psEnv, cmdEnv];
  const named = names.map(variableCause);
  const command = slash(head?.text ?? "").toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
  const launched = head === undefined ? null : launchedHarness(command);
  const harness = launched !== null;
  // A harness prompt is free-form. Every other command still matches a hook flag wherever it sits
  // (`jq '.disableAllHooks = true'`, `some-tool --settings`). An approval variable is not a hook
  // switch: `run` reports `approval` unless the command itself switches hooks off.
  if (!harness && words.some((w) => HOOK_WORD.test(w.text) || HOOK_FLAG.test(w.text))) return "hook-switch";
  if (named.includes("hook-switch") || (harness && harnessSwitchesHooks(args))) return "hook-switch";
  if (named.includes("approval")) return "approval";
  // `--no-verify`, `core.hooksPath` and a hook-manager variable deny only when the hook they
  // skip is PREGATE's. Another project's husky or lefthook is not this guard's job.
  const query = words.some((w) => /core\.hookspath/i.test(w.text)) && commandAllowsHooks(words, 0);
  const bypass = words.some((w) => query ? /--no-veri/i.test(w.text) : ADMIN_WORD.test(w.text)) || names.some((n) => GIT_SWITCH.test(n));
  // `git -C <dir> commit --no-verify` skips the hook of <dir>, not of the working directory.
  const at = words.findIndex((w) => w.text === "-C");
  const elsewhere = command === "git" && at > 0 && words[at + 1]?.literal ? resolve(cwd, words[at + 1]!.text) : null;
  if (!bypass || !(pregateOwnsGitHook(cwd, ctx) || pregateOwnsGitHook(elsewhere, ctx))) return null;
  if (ctx.shellDetail && ctx.shellDetail.text === null) ctx.shellDetail.text = "this skips a pregate-installed git hook. core.hooksPath points at .pregate/git-hooks, or the pre-commit script runs pregate.";
  return "shell-admin";
}

function pregateOwnsGitHook(cwd: string | null, ctx: Ctx): boolean {
  return cwd !== null && ctx.pregateGitHook?.(cwd) === true;
}

// Global git options that do not assign config. `-c` and `--config-env` are checked apart: a
// `core.hooksPath` value there skips hooks for the command that follows.
const GIT_PLAIN = new Set(["-p", "-P", "-v", "-h", "--paginate", "--no-pager", "--version", "--help", "--bare",
  "--no-replace-objects", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs",
  "--no-optional-locks", "--html-path", "--man-path", "--info-path", "--exec-path"]);
const GIT_PATH = new Set(["-C", "--git-dir", "--work-tree", "--namespace"]);
// `git config` actions. A write, an unknown option, or `--no-get` (it sets) is not a query.
// Git accepts a unique prefix (`--replace-al` is `--replace-all`); an option not spelled here is not one.
const CONFIG_WRITE = new Set(["--add", "--replace-all", "--unset", "--unset-all", "--rename-section", "--remove-section", "--edit", "-e"]);
const CONFIG_GET = new Set(["--get", "--get-all", "--get-regexp", "--get-color", "--get-colorbool"]);
const CONFIG_MOD = new Set(["--global", "--system", "--local", "--worktree", "--file", "-f", "--blob", "--bool", "--int",
  "--bool-or-int", "--bool-or-str", "--path", "--expiry-date", "--null", "-z", "--name-only", "--includes", "--no-includes",
  "--show-origin", "--show-scope", "--fixed-value", "--type", "-t", "--default"]);
const CONFIG_VALUED = ["--file", "-f", "--blob", "--type", "-t", "--default"];

// True only when every word is a literal `git config` query: `--get`, `--get-all`, `--get-regexp`,
// `--list`/`-l`, `--show-origin`, or the one-argument get. A value after the name without one of
// those actions is a set (`git config core.hooksPath /dev/null`, and `git config core.hooksPath --get`
// sets the value to `--get`). Options after the key are that command's operands.
function readOnlyGitConfig(words: Word[]): boolean {
  const at = words.findIndex((w) => !ASSIGNMENT.test(w.text));
  const head = at < 0 ? undefined : words[at];
  if (head === undefined || !head.literal || head.subs.length !== 0) return false;
  if (basename(slash(head.text)).toLowerCase().replace(/\.(exe|cmd|bat)$/, "") !== "git") return false;
  const args = words.slice(at + 1);
  if (args.some((w) => !w.literal || w.subs.length !== 0)) return false;
  const { flags, operands } = getopt(args, ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"], true);
  if (operands[0]?.text !== "config") return false;
  for (const [flag, value] of flags) {
    if (flag === "-c" || flag === "--config-env") {
      if (value === undefined || /core\.hookspath/i.test(value.text)) return false;
      continue;
    }
    if (GIT_PATH.has(flag)) {
      if (value === undefined) return false;
      continue;
    }
    if (!GIT_PLAIN.has(flag)) return false;
  }
  return configQuery(operands.slice(1));
}

function configQuery(args: Word[]): boolean {
  const { flags, operands } = getopt(args, CONFIG_VALUED, true);
  let action: "get" | "url" | "list" | null = null;
  for (const [flag, value] of flags) {
    if (CONFIG_WRITE.has(flag) || (flag.startsWith("--no-") && flag !== "--no-includes")) return false;
    if (flag === "--list" || flag === "-l") {
      if ((action !== null && action !== "list") || value !== undefined) return false;
      action = "list";
      continue;
    }
    if (flag === "--get-urlmatch") {
      if (action !== null || value !== undefined) return false;
      action = "url";
      continue;
    }
    if (CONFIG_GET.has(flag)) {
      if (action !== null || value !== undefined) return false;
      action = "get";
      continue;
    }
    if (!CONFIG_MOD.has(flag)) return false;
    if (CONFIG_VALUED.includes(flag) ? value === undefined || !value.literal : value !== undefined) return false;
  }
  const n = operands.length;
  if (action === "list") return n === 0;
  if (action === "url") return n === 2;
  if (action === "get") return n === 1 || n === 2;
  return n === 1;
}

// The literal script `sh -c`, `eval`, `pwsh -Command` and `cmd /c` run. null: this command is not one
// of those, or the script is not a literal this process can read.
function scriptBody(words: Word[]): Word | null {
  const at = words.findIndex((w) => !ASSIGNMENT.test(w.text));
  const head = at < 0 ? undefined : words[at];
  if (head === undefined || !head.literal || head.subs.length !== 0) return null;
  const name = basename(slash(head.text)).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
  const args = words.slice(at + 1);
  if (SHELLS.has(name)) {
    const options = args.map((w) => (w.text.startsWith("+") ? { ...w, text: `-${w.text.slice(1)}` } : w));
    const { flags, operands } = getopt(options, ["-o", "-O", "--rcfile", "--init-file"], true);
    const command = flags.find(([flag]) => flag === "-c" || flag === "--command");
    return command === undefined ? null : command[1] ?? operands[0] ?? null;
  }
  if (name === "eval" || name === "invoke-expression" || name === "iex") {
    if (args.length === 0 || args.some((w) => !w.literal || w.subs.length !== 0)) return null;
    return { text: args.map((w) => w.text).join(" "), literal: true, subs: [] };
  }
  if (name === "pwsh" || name === "powershell") {
    for (let i = 0; i < args.length; i++) {
      const param = /^-([a-z]+)$/i.exec(args[i]!.text)?.[1]!.toLowerCase();
      if (param === undefined || !"command".startsWith(param)) continue;
      const rest = args.slice(i + 1);
      if (rest.length === 0 || rest.some((w) => !w.literal || w.subs.length !== 0) || rest[0]!.text === "-") return null;
      return { text: rest.map((w) => w.text).join(" "), literal: true, subs: [] };
    }
    return null;
  }
  if (name !== "cmd") return null;
  const flag = args.findIndex((w) => /^\/[ck]$/i.test(w.text));
  const rest = flag < 0 ? [] : args.slice(flag + 1);
  if (rest.length === 0 || rest.some((w) => !w.literal || w.subs.length !== 0)) return null;
  return { text: rest.map((w) => w.text).join(" "), literal: true, subs: [] };
}

// True when this command is a read-only git config query, or a script whose every command that
// names core.hooksPath is one. A write redirect stays out: the outer word would otherwise hide it.
function commandAllowsHooks(words: Word[], depth: number): boolean {
  if (readOnlyGitConfig(words)) return true;
  if (depth > 4) return false;
  const body = scriptBody(words);
  if (body === null || !body.literal || body.subs.length !== 0 || /--no-veri/i.test(body.text)) return false;
  const commands = lex(body.text);
  if (commands.length === 0) return false;
  return commands.every((command) => {
    const parts = [...command.words, ...command.redirs.map((r) => r.target)];
    if (parts.some((w) => w.subs.length !== 0)) return false;
    if (!parts.some((w) => /core\.hookspath/i.test(w.text))) return true;
    if (command.redirs.some((r) => WRITE_REDIRS.has(r.op))) return false;
    return commandAllowsHooks(command.words, depth + 1);
  });
}

// The read-only subcommands run; setup, update and uninstall, or one that cannot be named, change
// what every harness runs (MH-17).
function pregate(args: Word[], direct: boolean): Cause | null {
  // enable and disable stay on a separate terminal, including inside `sh -c`. Every other
  // pregate command is an ordinary shell command. A non-literal name, or a wrapper around
  // prepare/setup/update/uninstall, can still switch the installed hooks off.
  const subWord = args.find((w) => !w.text.startsWith("-"));
  if (subWord?.literal && (subWord.text === "enable" || subWord.text === "disable")) return "shell-admin";
  if (direct && args.every((w) => w.literal && w.subs.length === 0)) return null;
  if (readOnlyPregate(args)) return null;
  return subWord !== undefined && (!subWord.literal || MACHINE.test(subWord.text)) ? "hook-switch" : null;
}

// The human's in-harness confirmation: one literal `approve` with a code operand, or with `--yes`
// and an optional 12–64 hex `--digest`. `--no-commit` may sit on either side. Anything else,
// including `--digest` without `--yes` and a code combined with `--digest`, still needs a terminal.
function inHarnessApproval(args: Word[]): boolean {
  if (!args.every((w) => w.literal && w.subs.length === 0) || args[0]?.text !== "approve") return false;
  let yes = false, digest = false, code = false, commit = false;
  for (let i = 1; i < args.length; i++) {
    const word = args[i]!.text;
    if (word === "--yes") { if (yes) return false; yes = true; continue; }
    if (word === "--no-commit") { if (commit) return false; commit = true; continue; }
    if (word === "--digest") {
      const value = args[++i]?.text;
      if (value === undefined || digest || !/^[0-9a-f]{12,64}$/.test(value)) return false;
      digest = true;
      continue;
    }
    if (word.startsWith("-") || code || !/^[0-9a-f]{12,64}$/.test(word)) return false;
    code = true;
  }
  if (code && digest) return false;
  return code || yes;
}

// Every direct `pregate approve` this command runs, in the form the shell guard allows.
// Quote-concatenation (`pre''gate`) and a leading `!` are that command. A wrapper, a
// substitution, a script and a brace group are not: those run without the prompt. This
// list is only used to turn an already-allowed command into a prompt.
export function directApprovalArgv(command: string): string[][] {
  if (!command.includes("approve")) return [];
  const sources = [command, ...(command.includes("\\") ? [command.replace(/\\(?=[\w.-])/g, "/")] : [])];
  const found: string[][] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    for (const call of lex(source)) {
      if (call.grouped || call.words.length === 0) continue;
      const head = call.words[0]!;
      if (!head.literal || head.subs.length !== 0) continue;
      const name = basename(slash(head.text)).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
      if (name !== "pregate") continue;
      const args = call.words.slice(1);
      if (!inHarnessApproval(args)) continue;
      const argv = args.map((word) => word.text);
      const key = argv.join("\0");
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(argv);
    }
  }
  return found;
}

function wrapped(name: string, args: Word[], cwd: string | null, ctx: Ctx, stdin: Word | null): Cause | null {
  const child: Ctx = { ...ctx, direct: false };
  const cause = runWrapped(name, args, cwd, child, stdin);
  if (child.held !== null) ctx.held ??= child.held;
  return cause;
}

function runWrapped(name: string, args: Word[], cwd: string | null, ctx: Ctx, stdin: Word | null): Cause | null {
  const { flags, operands } = getopt(args, WRAPPERS.get(name) ?? [], true);
  const inner = name === "xargs" ? xargs(flags, args.slice(0, args.length - operands.length), operands) : operands;
  const option = (re: RegExp) => flags.find(([flag]) => re.test(flag));
  const call = option(/^(-c|--call)$/);   // npx -c runs a shell command line
  if (name === "npx" && call !== undefined) return inline(call[1], cwd, ctx);
  if (name === "timeout") inner.shift();   // the duration
  if (name !== "env") return run(inner, cwd, ctx, stdin);
  const denial = envDenial(flags);
  if (denial === "hook-switch") return "hook-switch";
  const dir = option(/^(-C|--chdir)$/) === undefined ? cwd : null;   // the command runs elsewhere
  // -S splits one string into the command line.
  const split = option(/^(-S|--split-string)$/);
  const cause = split === undefined ? run(inner, dir, ctx, stdin) : inline(joined(split[1] === undefined ? inner : [split[1], ...inner]), dir, ctx);
  return denial === "approval" && cause !== "hook-switch" && cause !== "protected-path" ? "approval" : cause;
}

// `env -i` clears the harness configuration. `env -u` of a hook variable does too. Unsetting an
// approval-forging name is `approval` unless the command that follows is itself a hook switch.
function envDenial(flags: Flag[]): "approval" | "hook-switch" | null {
  let approval = false;
  for (const [flag, value] of flags) {
    if (flag === "-i" || flag === "--ignore-environment") return "hook-switch";
    if ((flag === "-u" || flag === "--unset") && value !== undefined) {
      const cause = variableCause(value.text);
      if (cause === "hook-switch") return "hook-switch";
      if (cause === "approval") approval = true;
    }
  }
  return approval ? "approval" : null;
}

// xargs appends the arguments it reads, unless a replace string stands for them (-I R, -J R,
// --replace[=R], GNU -i[R]; R is `{}` by default). That string may sit in any word, the command
// name or a `sh -c` script too, which then is not known: `xargs -I% sh -c '% approve'`.
function xargs(flags: Flag[], options: Word[], inner: Word[]): Word[] {
  const named = flags.find(([flag]) => /^(-[IJ]|--replace)$/.test(flag));
  const gnu = options.findLast((w) => /^-i/.test(w.text))?.text.slice(2);
  const replace = named !== undefined ? named[1]?.text || "{}" : gnu === undefined ? undefined : gnu || "{}";
  if (replace === undefined) return [...inner, UNKNOWN];
  return inner.map((w) => (w.text.includes(replace) ? { ...w, text: w.text.replaceAll(replace, "$(xargs)"), literal: false } : w));
}

function git(args: Word[], cwd: string | null, ctx: Ctx): Cause | null {
  const { flags, operands } = getopt(args, ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"], true);
  const base = flags.reduce((dir, [flag, v]) => (flag !== "-C" ? dir : v?.literal ? resolve(dir, v.text) : null), cwd);
  const sub = operands[0]?.text, rest = gitOptions(sub ?? "", operands.slice(1), ctx.alone);
  // Creating a repository writes `.git`, not gated source.
  if (sub === "init") return null;
  // `commit -n` is --no-verify. It denies only when this checkout's git hook is PREGATE's.
  // An option that takes a value ends the cluster (`-mn` is the message "n").
  if (sub === "commit" && getopt(rest, ["-m", "-F", "-c", "-C", "-t"]).flags.some(([flag]) => flag === "-n")) {
    if (!pregateOwnsGitHook(base ?? cwd, ctx)) return null;
    if (ctx.shellDetail && ctx.shellDetail.text === null) ctx.shellDetail.text = "git commit -n skips a pregate-installed git hook.";
    return "shell-admin";
  }
  const dash = rest.findIndex((w) => w.text === "--");
  if (sub !== undefined && movesHistory(sub, rest, dash)) {
    const literal = base !== null && rest.every((w) => w.literal || (w.subs.length === 0 && REVISION.test(w.text)))
      && flags.every(([flag, v]) => flag === "-C" || (flag === "-c" && v?.literal === true && !/^core\.(worktree|bare)\b/i.test(v.text)));
    const change = literal ? ctx.gitChanges?.(base, [sub, ...rest.map((w) => w.text)]) ?? null : null;
    if (change === null) return null;
    // Index entries are not edits. A clean checkout of an existing branch lists its files there
    // so a protected path still denies, and leaves the worktree list empty.
    if ([...change.worktree, ...change.index].some((p) => ctx.isProtected(p))) return "protected-path";
    return writes(change.worktree.map((text) => ({ text, literal: true, subs: [] })), base, ctx);
  }
  return null;
}

// The long options that decide what movesHistory and gitChanges answer, per command.
const PATHS_LONG = ["--patch", "--pathspec-from-file", "--pathspec-file-nul", "--conflict", "--unified", "--inter-hunk-context"];
const GIT_LONG: Record<string, readonly string[]> = {
  reset: [...PATHS_LONG, "--soft", "--mixed", "--hard", "--merge", "--keep"],
  checkout: [...PATHS_LONG, "--orphan", "--force", "--detach", "--no-overlay"],
  restore: [...PATHS_LONG, "--source", "--staged", "--worktree"],
  switch: ["--create", "--force-create", "--orphan", "--detach", "--force", "--discard-changes", "--conflict"],
  stash: [...PATHS_LONG, "--staged", "--include-untracked", "--all", "--message"],
  clean: ["--force", "--interactive", "--dry-run", "--exclude"],
  "cherry-pick": ["--mainline", "--strategy", "--strategy-option", "--cleanup", "--quit", "--continue", "--skip", "--abort"],
  revert: ["--mainline", "--strategy", "--strategy-option", "--cleanup", "--quit", "--continue", "--skip", "--abort"],
  "checkout-index": ["--all", "--force", "--no-create", "--prefix", "--stdin", "--temp"],
};

// `stash@{1}` and `HEAD~1^{tree}`: braces without a comma or a range do not expand.
const REVISION = /^[\w./@^:+=-](?:[\w./@^:+=~-]|\{(?![^}]*\.\.)[^{},$`*?[]*\})*$/;

// The words after a git command, with each unique prefix of a long option spelled out (`--sour=X`),
// as Git reads them. A list of paths that another command of the line can write is not known yet.
function gitOptions(sub: string, rest: Word[], alone: boolean): Word[] {
  const known = Object.hasOwn(GIT_LONG, sub) ? GIT_LONG[sub]! : [];
  const end = rest.findIndex((w) => w.text === "--");
  return rest.map((w, i) => {
    const name = /^--[a-z][a-z-]*(?==|$)/.exec(w.text)?.[0];
    if (!alone && rest[i - 1]?.text.startsWith("--pathspec-fr") && !rest[i - 1]!.text.includes("=")) return { ...w, text: "-" };
    if (name === undefined || (end >= 0 && i > end)) return w;
    const found = known.includes(name) ? [name] : known.filter((option) => option.startsWith(name));
    if (found.length !== 1) return w;
    const value = !alone && found[0] === "--pathspec-from-file" && w.text.includes("=") ? "=-" : w.text.slice(name.length);
    return { ...w, text: found[0]! + value };
  });
}

// A git command that rewrites the worktree or the index from another commit, a stash or nothing
// (clean): which files it changes depends on the repository, so GuardContext.gitChanges answers.
// Branch creation at HEAD, listings and dry runs move nothing.
function movesHistory(sub: string, rest: Word[], dash: number): boolean {
  const flag = (re: RegExp) => rest.some((w) => re.test(w.text));
  const cluster = (letter: string) => rest.some((w) => /^-[A-Za-z]+$/.test(w.text) && w.text.includes(letter));
  switch (sub) {
    case "reset": return !flag(/^--soft$/) && (flag(/^--(hard|merge|keep)$/) || rest.some((w, k) => !/^-./.test(w.text) && (dash < 0 || k < dash)));
    case "checkout": {
      const { flags, operands } = getopt(rest, ["-b", "-B", "--orphan"]);
      return (operands.length > 0 || flags.some(([f]) => /^(-[pf]|--(patch|force|pathspec-from-file))$/.test(f))) && !flags.some(([f]) => f === "--orphan");
    }
    case "restore": return true;
    case "switch": {
      const { flags, operands } = getopt(rest, ["-c", "-C", "--create", "--force-create", "--orphan"]);
      return operands.length > 0 || flags.some(([f]) => f === "--orphan");
    }
    case "stash": return rest.length === 0 || /^-|^(push|save|pop|apply|branch)$/.test(rest[0]!.text);
    case "clean": {
      const { flags } = getopt(rest, ["-e", "--exclude"]);
      return flags.some(([f]) => /^(-[fi]|--(force|interactive))$/.test(f)) && !flags.some(([f]) => /^(-n|--dry-run)$/.test(f));
    }
    case "cherry-pick": case "revert": return !flag(/^--quit$/);
    case "read-tree": return true;
    case "checkout-index": return !cluster("n") && !flag(/^--no-create$/);
    default: return false;
  }
}

function find(args: Word[], cwd: string | null, ctx: Ctx): Cause | null {
  // A pattern such as `*.pregate*` is no path of its own.
  if (args.some((w) => FIND_ACTION.test(w.text)) && args.some((w, i) => FIND_NAME.test(args[i - 1]?.text ?? "") && namesContract(args, i, cwd, ctx) && !leftOut(args, i, cwd, ctx))) return "protected-path";
  const execs = args.flatMap((w, i) => (/^-(exec|ok)(dir)?$/.test(w.text) ? [i] : []));
  return first(execs, (i) => {
    const end = args.findIndex((w, k) => k > i && (w.text === ";" || w.text === "+"));
    // -execdir runs in each match's directory.
    return run(args.slice(i + 1, end < 0 ? args.length : end), args[i]!.text.endsWith("dir") ? null : cwd, ctx, null);
  });
}

// sh -c '<literal>' is analyzed again; a script from stdin too. A literal script file is read
// for pregate control commands. A non-literal script argument is not a cause (`bash "$SCRIPT"`).
function shell(args: Word[], cwd: string | null, ctx: Ctx, stdin: Word | null): Cause | null {
  // `+o` unsets what `-o` sets: both take a value.
  const options = args.map((w) => (w.text.startsWith("+") ? { ...w, text: `-${w.text.slice(1)}` } : w));
  const { flags, operands } = getopt(options, ["-o", "-O", "--rcfile", "--init-file"], true);
  // In a cluster bash gives `-o` the next word, not the rest of the cluster: `-oc pipefail 'cmd'`.
  if (flags.some(([flag, value]) => /^-[oO]$/.test(flag) && value !== undefined && !options.includes(value))) return null;
  const command = flags.find(([flag]) => flag === "-c" || flag === "--command");   // fish spells it out
  if (command !== undefined) return inline(command[1] ?? operands[0], cwd, ctx);
  // -s and `-` read the script from stdin and take the operands as its arguments.
  const fromStdin = operands.length === 0 || operands[0]!.text === "-" || flags.some(([flag]) => flag === "-s");
  // A literal script is read for pregate control commands. A non-literal one is not (`bash "$SCRIPT"`).
  const script = operands[0];
  // `bash "$SCRIPT"` does not name a file this process can read. Running it is not a proven write.
  if (!fromStdin && script !== undefined && script.text !== "-" && !script.literal) return null;
  if (!fromStdin && script?.literal && script.text !== "-") {
    const abs = resolve(cwd, script.text);
    if (abs === null) return null;
    const cause = scriptFile(ctx, abs, "sh", cwd);
    if (cause !== null) return cause;
  }
  // `bash < run.sh`, `sh -s < run.sh`: the script arrives on stdin from a literal file.
  if (fromStdin && stdin?.file !== undefined) {
    const cause = scriptFile(ctx, stdin.file, "sh", cwd);
    if (cause !== null) return cause;
  }
  // A script file is not otherwise executed here, but it is named like a command: `sh "$(which pregate)" approve`.
  return fromStdin ? inline(stdin, cwd, ctx) : run(operands, cwd, ctx, stdin);
}

// `make approve` runs the recipe, which the command line does not contain. A literal Makefile is
// scanned. A non-literal `-f` path is not a cause: the file it names cannot be read.
function makefile(args: Word[], cwd: string | null, ctx: Ctx): Cause | null {
  let named: Word | undefined;
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    const attached = /^(?:-f|--file|--makefile)=([\s\S]*)$/.exec(word.text);
    if (attached !== null) named = { ...word, text: attached[1]! };
    else if (word.literal && (word.text === "-f" || word.text === "--file" || word.text === "--makefile")) named = args[i + 1];
  }
  if (named !== undefined && !named.literal) return null;
  const paths = named !== undefined ? [resolve(cwd, named.text)] : ["Makefile", "makefile", "GNUmakefile"].map((name) => resolve(cwd, name));
  const control = first(paths, (path) => controlFile(ctx, path));
  if (control !== null) return control;
  for (const path of paths) {
    if (path === null) continue;
    const read = ctx.readScriptFile?.(path) ?? { kind: "missing" as const };
    if (read.kind === "missing") continue;
    if (read.kind !== "text") return null;
    return recipes(read.text, cwd, ctx);
  }
  return null;
}

// A recipe line is the command `make` runs. A control command was already denied above.
function recipes(text: string, cwd: string | null, ctx: Ctx): Cause | null {
  for (const raw of text.split("\n")) {
    if (!/^[\t ]/.test(raw)) continue;
    const line = raw.replace(/^\s+/, "").replace(/\s+$/, "");
    if (line === "" || line.startsWith("#")) continue;
    const cause = nestedScript(line, cwd, ctx);
    if (cause !== null) return cause;
  }
  return null;
}

function powershell(args: Word[], cwd: string | null, ctx: Ctx, stdin: Word | null): Cause | null {
  for (let i = 0; i < args.length; i++) {
    const param = /^-([a-z]+)$/i.exec(args[i]!.text)?.[1]!.toLowerCase();
    if (param === undefined) continue;
    if ("encodedcommand".startsWith(param) || param === "ec") return null;
    if (param === "file" || param === "f") {
      const target = args[i + 1];
      if (target !== undefined && !target.literal) return null;
      if (!target?.literal) return null;
      const abs = resolve(cwd, target.text);
      return abs === null ? null : scriptFile(ctx, abs, "powershell", cwd);
    }
    if ("command".startsWith(param)) {
      const rest = args.slice(i + 1);
      return inline(rest.length === 1 && rest[0]!.text === "-" ? stdin : joined(rest), cwd, ctx);
    }
  }
  // Windows PowerShell runs bare operands as a command; for pwsh they name a script file, which
  // analyzed as a command finds nothing.
  const operands = args.filter((w) => !w.text.startsWith("-"));
  return inline(operands.length > 0 ? joined(operands) : stdin, cwd, ctx);
}

// perl's `$ARGV` names the file `-n`/`-p` is reading, not an argument: it lets the program write
// only through a call that opens, renames, runs or evaluates. `@ARGV`, `$ARGV[0]`, shift and pop
// read the arguments.
const PERL_ARGUMENTS = /ARGV\s*[[{]|[@#]\{?ARGV|\$\{ARGV|\bshift\b|\bpop\b/;
const PERL_EFFECT = /\b(open|sysopen|rename|unlink|truncate|link|symlink|chmod|chown|utime|mkdir|rmdir|system|exec|eval|do|require|syscall|qx)\b|`/;
// `python3 -m scripts.write` is `scripts/write.py`, `scripts/write.pyw`, or `scripts/write/__init__.py`
// when one of those exists. A name that resolves to none of them (`unittest`, `pytest`, `pip`) is
// not a script path. A file whose name is only the bare module is not that module.
function pythonModuleCause(name: string, cwd: string | null, ctx: Ctx): Cause | null {
  const rel = name.split(".").join("/");
  for (const suffix of [".py", ".pyw", "/__init__.py"]) {
    const abs = resolve(cwd, `${rel}${suffix}`);
    if (abs === null) return null;
    const peek = ctx.readScriptFile?.(abs) ?? { kind: "missing" as const };
    if (peek.kind === "missing") continue;
    return scriptFile(ctx, abs, "python", cwd);
  }
  return null;
}

function readsArgv(name: string, program: string): boolean {
  if (name !== "perl") return /argv/i.test(program);
  return PERL_ARGUMENTS.test(program) || (/ARGV/.test(program) && PERL_EFFECT.test(program));
}

function interpret(name: string, args: Word[], cwd: string | null, ctx: Ctx, stdin: Word | null): Cause | null {
  if (name === "python" && pythonInspection(args)) return null;
  const codeFlag = INTERPRETERS.get(name)!;
  if (codeFlag === NODE && nodeInspection(args)) return null;
  const program: Word[] = [];
  const operands: Word[] = [];
  // `python -m name` names a module, not a script file. Words after it belong to the module.
  // A script path before `-m` keeps the old reading: `-m` is then the script's own argument.
  let moduleWord: Word | undefined;
  let scriptStarted = false;
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const eq = w.text.indexOf("=");
    if (name === "python" && moduleWord === undefined && !scriptStarted && /^-m(.+)$/.test(w.text)) {
      moduleWord = { ...w, text: w.text.slice(2) };
      continue;
    }
    if (name === "python" && moduleWord === undefined && !scriptStarted && /^-[A-Za-z]*m$/.test(w.text)) {
      if (args[i + 1] !== undefined) moduleWord = args[++i]!;
      continue;
    }
    if (moduleWord !== undefined) continue;
    if (codeFlag.test(w.text)) {
      if (args[i + 1] !== undefined) program.push(args[++i]!);
    } else if (w.text.startsWith("--") && eq > 0 && codeFlag.test(w.text.slice(0, eq))) {
      program.push({ ...w, text: w.text.slice(eq + 1) });
    } else if (!/^-./.test(w.text)) {
      operands.push(w);   // a script file, an option's value or the program's own arguments
      scriptStarted = true;
    }
  }
  // A word that is not a module name (`python3 -m node_modules/...`) stays a script path.
  if (moduleWord !== undefined && program.length === 0 && !/^[A-Za-z_][\w.]*$/.test(moduleWord.text)) operands.unshift(moduleWord);
  // A harness run by its interpreter: the entry script lives in the package's folder. A project
  // folder that shares a harness name is not one.
  const entry = operands[0]?.text.toLowerCase() ?? "";
  if (entry.includes("node_modules/") && HARNESS.test(entry)) return null;
  const inlined = program.length > 0;
  if (!inlined && stdin !== null && (entry === "" || entry === "-")) program.push(stdin);
  if (name === "python" && moduleWord !== undefined && program.length === 0 && /^[A-Za-z_][\w.]*$/.test(moduleWord.text)) {
    // `python3 -m "$MOD"` names a module this process cannot read. That is not a proven write.
    if (!moduleWord.literal) return null;
    return pythonModuleCause(moduleWord.text, cwd, ctx);
  }
  const interp = name.replace(/^python[\d.]*$/, "python");
  // `bun run lint` is the package script, scanned like `pnpm run lint`. A following file
  // (`bun run x.ts`, or a script name that is also a file) is scanned when the script body is not.
  if (interp === "bun" && operands[0]?.text === "run") {
    const script = projectScript("run", args, cwd, ctx);
    if (script !== null) return script;
    const file = operands[1];
    if (file?.literal && /\.(?:[cm]?[jt]sx?)$/i.test(file.text)) {
      const abs = resolve(cwd, file.text);
      if (abs !== null) {
        const scanned = scriptFile(ctx, abs, interp, cwd);
        if (scanned !== null) return scanned;
      }
    }
    return null;
  }
  // Inline code and a literal script file. A non-literal path (`node "$P"`, `ruby` with no
  // script) is opaque: it is not denied for being unreadable.
  const control = first(program, (w) => w.literal ? (w.file === undefined ? pregateControlCause(w.text) : controlFile(ctx, w.file)) : null)
    ?? (!inlined && operands[0] !== undefined && !["-", "repl"].includes(operands[0].text) && !(interp === "bun" && BUN_SUBCOMMANDS.has(operands[0].text)) && operands[0].literal
      ? ((abs) => abs === null ? null : scriptFile(ctx, abs, interp, cwd))(resolve(cwd, operands[0].text))
      : null);
  if (control !== null) return control;
  const text = program.filter((w) => w.literal && w.file === undefined).map((w) => w.text).join("\n");
  const wrote = text === "" ? null : programWrites(text, cwd, ctx);
  if (wrote !== null) return wrote;
  return argvWrites(name, program.map((w) => w.text).join("\n"), operands, cwd, ctx);
}
