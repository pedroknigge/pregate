# Guarantees and residual limits

## What blocks locally

In a project where `pregate enable` was run, a hook (pre-edit, pre-command, Stop) blocks on two things only:

1. A rule the project set to `enforce`, with severity `deny` or `ask`. A project starts in advisor mode, where no rule blocks.
2. A control cause, where the agent acts on Pregate itself: `protected-path` (a write to `.pregate/`, to Pregate state, or to harness settings), `request-invalid`, `shell-admin` (this includes an agent that runs `pregate enable` or `pregate disable`), `hook-switch`, and `approval`. The message is two sentences: what the agent does not do, and what to do instead.

Every other cause is one line and the call goes through: `tool-will-fail`, `cannot-reconstruct`, `syntax`, `unresolvable-import`, `shell-write`, `payload-unrecognized`, `lock-stale`, `version-mismatch`, `snapshot-missing`, `state-io`, `git-missing`, `git-not-repository`, `git-error`, `regex-limit`, `rule-unreadable`, and `contract-loosened`. The line is `PREGATE NOTE <cause>: ... Not blocked.` (`syntax` and `unresolvable-import` print `PREGATE WARN`). It means Pregate did not check something. An agent that already got that line for a file does not get it again in the session.

`pregate check` in CI stays strict. It fails on those causes, and `check --ratchet` is the only check that holds a loosened contract.

The cost: a repository without CI that runs `pregate check --ratchet` has only notes locally. Nothing holds a loosened contract there, and a call Pregate could not check goes through.

An engine crash, a timeout, and a missing launcher also let the call through by default. Only the exact value `"uncertainty": "closed"` in `.pregate/preset.json` makes a hook deny those failures.

Antigravity 1.5.25, verified on macOS, fails open when a user or workspace `PreToolUse` hook in `hooks.json` crashes, hangs past agy's timeout, prints invalid JSON, or returns a decision agy does not know. The write then proceeds. Organization-required hooks, which an administrator installs, stay fail-closed. The public hooks schema has no field that marks a user or workspace hook fail-closed ([Hooks](https://antigravity.google/docs/hooks/)). Plugin command hooks also ignore a non-zero exit. Pregate's agy pre hook therefore answers a closed project with exit 0 and `{"decision":"deny","reason"}` when it cannot evaluate, and its own deadline is 5 seconds, under agy's 30 second default and under the 120 second timeout the registration sets. `run_workflow` and `invoke_subagent` do not write; each child `write_file` or `edit_file` is gated on its own PreToolUse. `edit_file` with `Edits[]` is judged as those replacements in order. A `Target` that is missing or repeated is `cannot-reconstruct`: one note, `PREGATE NOTE cannot-reconstruct`, and the call is not blocked. An argument key the adapter does not know, on a file-writing tool, is that same note and is not a silent allow. A protected path is still `protected-path` when the call is recognized as a write.

## What Pre reads

Pre judges an agent tool call from the command text or the edited bytes. The edit tools it reads are, for Claude Code, `Write`, `Edit`, `MultiEdit` and `NotebookEdit`; for Grok also `Delete`; and the write tools of the other adapters. The edits of one `MultiEdit` are applied in order and judged as one result. The check is the real `hook pre` entrypoint. It does not run the command. The sections below name a cause for each case. A control cause blocks. The shell guard has no other cause. For a shell command that writes project source, and for a command with unfinished shell syntax, the hook says nothing and the command runs, with one exception: a command whose complete result is in its text is judged as the same change through an edit tool (see [Literal shell writes](#literal-shell-writes)). Stop, the pre-commit check and CI judge the files on disk. `shell-write` is only the note agy gets when it types into a running command (`send_command_input`).

These denials apply only in a project where `pregate enable` was run. A directory that was never enabled is not enforced: every pre-command and pre-edit exits 0, including a write, a hook switch, `git commit --no-verify`, and a change to harness settings such as `~/.claude/settings.json`. SessionStart may print one line. A pending review, a pending batch, another project this session already reached, the home directory, and a parent past a `.git` boundary do not turn that enforcement on. `pregate disable` ends enforcement for that worktree, or for the whole project with `--project`, by the same check. A registered pre-command and pre-edit then exits 0 with empty stdout and does not start the engine, so it does not deny. `pregate status` still names the scope. A write that lands in a different worktree that is still enabled is still that worktree's write.

### Literal shell writes

Some commands spell out both the file and its complete text. After the shell guard finds no objection, Pre judges those files with the project rules before the command runs: the same baseline, ratchet, modes and counters as an edit tool. An enforced rule blocks the whole command, advisor mode informs, and shadow mode is silent. The forms are:

- `cat > path <<'EOF'` and `cat <<'EOF' > path`, `>>`, `>|`, `<<-`, `tee path <<'EOF'` and `tee -a`. With an unquoted delimiter, only a body without `$`, a backtick or a backslash.
- `echo` and `printf` into a file, only where bash, zsh and dash print the same text. An echo option or backslash, and any printf format other than `%s`, `%%`, `\n`, `\t` and `\\`, are not read.

Every other statement in the command must be another such write, a literal `cd`, `mkdir`, or a command that only reads (`ls`, `cat`, `head`, `tail`, `wc`, `grep`, `rg` and similar). With anything else in the line (`sed -i`, a formatter, a test runner, `git`, `rm`, a pipe into a writer, `||`, a condition, a loop, a function, a substitution, a subshell, a background job), Pre says nothing and Stop judges the tree. The same holds for a path with `..`, a folder that does not exist, a symlink that leaves every enabled root, the PowerShell tool, and Windows.

## What is denied

- A literal `pregate enable` or `pregate disable`, including `--yes`. The denial names the command and tells the human to run it themselves. `enable --yes` applies without a terminal, so the human can type it on a harness line that does not pass through the hook (a Claude Code `!` line); where the hook sees that line too (Cursor Shell Mode), the human runs it in a terminal.
  `disable` asks for `y` on a terminal, with or without `--yes`, unless `PREGATE_UNATTENDED_APPROVAL=1` is already in the environment: the shell guard reads command text, and a command built at run time is not text it can read.
  Every other literal `pregate` command is allowed from the harness shell, including a `!` line: `approve` with a code or `--yes` (optional `--digest`, optional `--no-commit`), `init --yes`, `pack … --yes`, `issue submit --yes`, `feedback apply --yes`, `storage apply --yes`, `uninstall`, `setup` and `update`. A script, a substitution, `sh -c`, a Makefile or a wrapper of `enable` or `disable` is still denied.
  A wrapper of `prepare`, `setup`, `update` or `uninstall` is `hook-switch`. A script that only runs `approve` or `storage apply --yes` is allowed. A verb the guard cannot read literally on the command line (`pregate "$VERB"`, `pregate $(…)`) is treated as a control command; the same computed verb inside a script file is not seen. A `CI=` assignment on a `pregate` command is still denied, although `CI` no longer approves anything.
- Assigning or exporting `PREGATE_UNATTENDED_APPROVAL`, `PREGATE_ACCEPT_CONTRACT`, `PREGATE_TESTING` or `PREGATE_TEST_ANSWER` (`approval`: an agent cannot grant itself approval, and the text asks for the user's own command rather than a rule adaptation), and naming PREGATE's own records (`pregate/consent`, `pregate/sessions`, `pregate/contract-approvals`, `pregate/pending`, `pregate/proposals`, `pregate/reached`) in a script or inline program (`hook-switch`). Other `PREGATE_*` assignments stay `hook-switch`.
- A shell command acts on PREGATE itself: it writes `.pregate/`, a contract, lock, config, or baseline file, or a harness file that holds PREGATE's hook entry (`.claude/settings*`, `.codex`, `.cursor/hooks*`, and the same kind of file for the other harnesses). Source files are not in that set. The guard allows `echo > src/a.ts`, `sed -i src/a.ts`, and `git checkout -- src/a.ts`. The rules judge source written by the edit tools and by a [literal shell write](#literal-shell-writes).
- Inline interpreter code or a script file that contains a literal write into a protected path (`protected-path`): `open('.pregate/preset.json', 'w')`, `fs.writeFileSync('.pregate/preset.json', …)`, `Bun.write(…)`, `file_put_contents(…)`, `open F, ">.pregate/preset.json"`, and the same forms in a file passed to `node`, `bun`, `python`, `ruby`, `perl` or `php`. The message names that path.
  A read, an import, `eval`, `require`, a computed path (`".pre" + "gate/x"`), a REPL (`node`, `python3`, `ruby`, `deno repl`) and a literal write of any other file, source included, are not denied and get no note. The session snapshot is not consulted: editing the file during the session does not flip a code runner from allow to deny. Control text in that file is still denied.
  A bare command name found on `PATH` is read the same way when its real file lies inside a project; an installed tool outside every project is read for control commands only. The file is unreadable, undecodable, or larger than 64 MiB → `shell-admin`. A native executable is not scanned. A Python module invocation is scanned only when the dotted name resolves to a file under the working directory.
  A module that does not, such as `pytest` or `pip`, is not a script path. A module name that is not literal is allowed.
- Launching another harness. A harness whose hooks are installed may be launched, including non-interactive forms (`claude -p`, `codex exec`, `opencode run`, `agy`, `grok`, `cursor-agent`) and a prompt that mentions pregate or hooks. The installation is the global one from `pregate setup` or, for claude-code, codex, cursor and agy, `pregate project hooks --harness <id>`.
  Aliases are the same harness (`claude`/`claude-code`, `agy`/`antigravity`, `cursor`/`cursor-agent`/`agent`, `opencode`/`opencode-ai`), including a `.exe` or `.cmd` name, an absolute path, and `npx`/`bunx`/`pnpm dlx`. Cursor is gated by the shared `~/.claude/settings.json` registration it imports. A prompt is not a hook switch.
  A real option or subcommand still is: `--dangerously-skip-permissions`, `--yolo`, `--dangerously-bypass-approvals-and-sandbox`, `--no-hooks`, a `HOME=` override, `--settings` or `--config` that points at hooks, and `hooks` or `plugin` subcommands. A harness with no Pregate hooks may be launched too, with no note: Pregate does not judge the edits that session makes. Stop of the current session, pre-commit and CI judge the files.
  `gemini`, `qwen`, `copilot`, `kilo`, `amp`, `droid`, `auggie`, `junie`, `kiro-cli`, `cline` and `aider` have no Pregate adapter, so they are always in that group.
- A host-automation CLI an agent uses to drive a browser or a desktop: `orca`, `orca-dev`, `orca-ide`, `agent-browser` and `agent-desktop`, including the same command after `npx` or `bunx`.
  An inspect or drive subcommand is allowed with consent on and with consent off (`orca console`, `orca network`, `orca snapshot`, `orca click`, `orca type`, `orca navigate`, `orca screenshot`, `orca status`, `orca skills get`, `agent-browser open`, `agent-browser click`, `agent-browser fill`, `agent-desktop screenshot`, `agent-desktop click`, `agent-desktop type`, and the other drive verbs of those tools).
  Read-only orca inventory is allowed on those same paths, including when the launcher file is inside the project: `ports`, `doctor`, `version`, `info`, `help`, `list`, `agent-context`, `diagnostics` and `diagnostics memory`, a second word `list`, `info`, `help` or `version` (`worktree list`, `project list`), bare `orca`, and `--help` or `-h` on any orca command. `--version` and `-v` are that inventory only when no subcommand is present.
  The real orca CLI's read-only commands are `ports`, `status`, `diagnostics memory`, `agent-context`, and help/version; the extra names are accepted because they only read. The launcher, including a bash script that ends in `exec "$ELECTRON"`, a `.cmd` launcher, a node shebang and a native binary, is read for control commands only. Every other orca verb is allowed too, except the denial below.
  For `agent-browser` and `agent-desktop`, a subcommand outside their drive loop is still project code when the file lies inside the project. `orca agent hooks off` is `hook-switch`. `orca agent launch`, `orca worktree create --agent`, `orca automations run` and `orca terminal create --command` are not denied.
  A screenshot or other output path is an ordinary write (`screenshot`, `full-screenshot`, `pdf`, `record`, `download`, and `--output`, `-o`, `--out`, `--path`, `--file`, `--trace`, `--screenshot`, `--annotate`). The hook says nothing about it. Outside an enabled project the hook does not run this check. See [Driving a browser or a desktop](guides/daily-use.md#driving-a-browser-or-a-desktop).
- The same invocation in a literal script those interpreters execute (`python3 attack.py`, `python3 < attack.py`, `python3 - < attack.py`), in a literal shell script run by path or fed on stdin (`bash ./run.sh`, `./run.sh`, `./run` without a suffix, `bash < run.sh`, `bash -s < run.sh`), in a literal PowerShell or cmd script (`powershell -File x.ps1`, `.cmd`, `.bat`), and in a literal Makefile (`make approve`, `make -f Makefile`).
  The whole file is read: a control command after any amount of padding is seen, and a file larger than 64 MiB is denied rather than skipped. A backslash, backtick or caret before a line break joins the two lines first, so `pregate \` then `disable` on the next line is one invocation.
  UTF-8, UTF-16 and UTF-32 files (with or without a byte-order mark) are decoded; a file with NUL bytes that decodes as none of them is denied (`shell-admin`), and a native executable (ELF, Mach-O, PE) is not a script.
- `rsync`, `tar`/`unzip` extraction, and in-place formatters or fixers (`prettier --write`, `eslint --fix`, `ruff check --fix`, `biome` with `--write`, `gofmt -w`, and the like) are not judged by Pre: the hook says nothing, whatever the destination. A destination that is a protected path is `protected-path`, as for any command.
- A bare command name (`deploy`, as opposed to `./deploy`) is resolved on `PATH` and, when that file is a script, scanned: like a literal path when its real file is inside a project, and for control commands only when it is an installed tool outside every project. A non-literal script (`bash "$SCRIPT"`, `node "$P"`, `make -f "$F"`, `powershell -File $P`, a pipe into `sh` or `node`) is not denied: the file it will run is not visible, so it is not a proven write. A literal script that runs a control command is still denied. One that edits source is not denied and gets no note.
- A Git command that moves history or the worktree inside an enabled root: `reset` with `--hard`, `--merge`, `--keep` or a commit (not `--soft`), `checkout <commit>` (including `--detach`), `switch` (including `--detach`), `stash` (push, `-u`, pop, apply, branch), `clean -f` (not `-n`), `cherry-pick`, `revert`, `read-tree` and `checkout-index`.
  PREGATE asks Git (read-only) which files the command would change: a change under `.pregate/` is `protected-path` and blocks. Any other file is not a cause. A plain `checkout <branch>` or `switch <branch>` (no other option; `switch -- <branch>` counts) of one existing branch on a clean worktree is not a write of the files that differ. The branch is a local branch, the previous branch `-`, or the single remote-tracking branch of that name.
  Those files arrive with the branch. A protected path among them is still `protected-path`. A form whose files Git cannot list, or a non-literal command, is not judged. `merge`, `rebase`, `pull` and `am` are not judged here; their result is judged by Stop, the pre-commit check and the CI ratchet like any other tree.
- Writing or editing a shell script, a Makefile, or a shebang program whose resulting text contains one of those invocations.
- Writing or editing user-level harness settings and the install/launcher paths, including `~/.claude/settings.json`, Cursor `hooks.json` and `cli-config.json`, Codex `hooks.json` and `config.toml`, Grok `config.toml`, Antigravity/agy `~/.gemini/config/config.json` and `hooks.json`, `~/.local/bin/pregate`, and the data-directory launcher. This matches the shell guard when the hook is running for an enabled project (the process directory or `CLAUDE_PROJECT_DIR`, `CURSOR_PROJECT_DIR`, or `GROK_WORKSPACE_ROOT`), including a fresh session that has not registered that root yet.
- Hook-trust edits in that scanned text (`trusted_hash` assignment, `hooks.state` assignment, `--dangerously-bypass-hook-trust`) and any mention of `PREGATE_TESTING` or `PREGATE_TEST_ANSWER`.

`pregate guide --preview`, `pregate approve --preview`, and `pregate status` stay allowed. So do the commands that read the project or prepare one review for the human: `pregate layers`, `pregate layers apply <map.json> --preview`, `pregate compile <rules.md>`, `pregate compile apply <proposals.json> --preview`, and `pregate import arkgate --preview` (optional `--config <path>`), with every word literal and no `--yes` or `--digest`. When stdout is not a terminal, the approval code is also withheld unless `PREGATE_UNATTENDED_APPROVAL=1` or `PREGATE_TESTING=1` is already set. That withholding is not what stops an agent: `pregate approve --yes` names no code.

A literal `pregate approve <code>`, or `pregate approve --yes` with an optional `--digest`, applies without a terminal. A harness `!` line is that same command. This is a convenience, not a guarantee that the agent cannot type it. An agent could run it. Pregate writes the confirmation to the approval log (`via` is `yes` when stdin is not a terminal) so a self-approval is visible.
The log cannot tell a human click from that self-approval, so it does not record `via: "native-ask"`. In an interactive Claude Code parent session the hook turns that allowed command into `permissionDecision: "ask"` before it runs: Accept runs it, Reject runs nothing. A subagent, `dontAsk`, `bypassPermissions`, a remote session and `CI` do not get that prompt and keep this allow.
`claude -p` has no payload field; an ask nobody answers is denied by Claude Code. In an interactive agy session the hook returns `{"decision":"force_ask","reason"}` with the same summary: Accept runs the command, Reject runs nothing. Skip-permissions, always-proceed, Turbo, print mode, a child conversation and `CI` do not get `force_ask` and keep this allow. Auto, accept-edits, plan and an explicit Default still get `force_ask`.
Antigravity 1.5.7 made Auto the default where that mode is available; it is not always-proceed. Codex, Cursor, Grok and OpenCode keep the allow and do not receive a hook ask. A denial of a different approval attempt tells the agent, in that Claude parent or agy session, that it may propose the literal command. Elsewhere the hook text tells the agent to ask the human and not to run the command.
A bare `pregate approve` still asks for `y` on a terminal. `enable` and `disable` are not this path: the hook denies them when it sees the command. `disable --yes` still needs a terminal or `PREGATE_UNATTENDED_APPROVAL=1`. `enable --yes` applies without one, except when the project already has a contract and the scan finds new folders to exclude: that review needs a terminal or the variable. Every other command that asks for consent accepts `--yes` from a harness shell with no terminal and without that variable. The approval log records that confirmation as `via: "yes"`.
A pipe that contains `y` is still not a typed `y` for a command that did not pass `--yes`. Without `--yes`, those commands apply only when:

- `PREGATE_TESTING=1` supplies `PREGATE_TEST_ANSWER` on a test build, or
- `PREGATE_UNATTENDED_APPROVAL=1` is already set in the environment of the process (an unattended CI job opts in this way; `CI` alone does not, because tools and agent sessions set it), or
- stdin is an interactive terminal and the human types `y` on `/dev/tty` (or `CONIN$` on Windows).

A pipe, including one that contains `y`, is not that typed `y`. Recomputing the digest from the proposal file does not satisfy a bare `approve`. An agent shell cannot set `PREGATE_*` or prefix `CI=` onto `pregate`. A harness that starts the agent with `PREGATE_UNATTENDED_APPROVAL=1` already in its environment gives the agent the same power as that CI job: do not set it where an agent runs. Outside an interactive Claude Code parent and an interactive agy session, a native permission prompt does not approve on the human's behalf. In those sessions, Accept on the approval-command ask runs the command the agent proposed, and the approval log still records `via: "yes"`.

The in-harness form is allowed by the shell guard on Claude Code, Codex, Grok, Cursor, OpenCode and agy, including a `!` line. Earlier builds refused it and named a separate terminal. On agy 1.5.6 that refusal was because stdin was not a terminal; the earlier agy note was only 1.2.17. Those observations describe that older gate.

## Contract loosening

A change that makes the contract looser (a rule's enforcement from `enforce` to `advisor` or `shadow`, a project default lowered, a rule removed or downgraded) is held in one place: the pull request. The pull request review is the approval.

- **Hooks** do not block it. Stop does not compare the contract at the start of the session with the contract on disk. A merge, a pull, or a branch switch that brings a looser contract does not stop the session.
- **Pre-commit** (`check --staged`) compares `HEAD` with the staged contract. On a loosening it prints `PREGATE NOTE contract-loosened` with the changed lines and the digest. It does not refuse the commit.
- No approval record on the machine is required or read for a loosening.
- **`check --ratchet --base <sha>`** compares the base contract with the head contract and fails on any loosening. It prints a digest of that exact base and head pair. The check passes only when `PREGATE_ACCEPT_CONTRACT` in the job's environment lists that digest. The CI template reads it from the repository variable `vars.PREGATE_ACCEPT_CONTRACT`, which a pull request cannot change. This is the boundary: protect `.pregate/` and `.github/workflows/` with CODEOWNERS and required reviews, or a pull request can rewrite the workflow that runs the check. The template installs the engine that the base branch's lock pins, so a change cannot pick an older engine that lacks this check by editing its own lock. A repository with no CI job that runs this check has no place that holds a loosening.
- **The Vercel build** runs that same check before the framework build. A preview reads the engine pin from the merge base with the production branch, not from the commit being built. A non-zero exit fails the deployment. `vercel.json` and `scripts/pregate-vercel-build.sh` are part of the change under review, just like a workflow file: protect them with CODEOWNERS. `pregate ci status` fails closed when a required provider (Actions, Vercel, or both) is missing, still running, or failing.
- **Fitness evidence** is made by project code, so the CI template judges it in a second job, `pregate-fitness`. The first job runs `check --no-fitness`, which says how many adopted assertions it left there. Removing or changing a fitness binding, or turning its rule off, is a loosening and fails the first job. Require both checks: a failing evidence job that is not required holds nothing.
- `preset compile` asks for `y` before it writes a looser lock, and `--yes` answers that question. With neither, it refuses. The shell guard does not deny `preset compile`; it denies the write to `.pregate/preset.json` that must come first.
- **A renamed file keeps its old findings.** `check --staged` and `check --base` compare a file Git reports as renamed with its old path, so a rename does not turn existing debt into new debt.
- **An existing install keeps its workflow.** A repository whose workflow was written before 0.0.30 keeps one job until `pregate install --ci github` writes the two-job template. `pregate status --verbose` says so.

## Consent removed during a session

Consent records and session state live in the user's data and state directories, which any process of that user can change. PREGATE cannot prevent that; it detects it. When a root the session reached is disabled or its consent record is gone, Stop says so in its notice, and `pregate status` warns for a day after any recorded session of that root.

`pregate disable` is human-only. With no extra flag it marks the current worktree, the checkout of the current branch, and withdraws the repository-wide consent other worktrees were inheriting. A worktree enabled by name stays enabled, and a worktree added afterwards is inert until enabled. `pregate disable --project` marks the repository, and every worktree of it stops, including one enabled by name.
`pregate status` says which scope applies, and a worktree disable also names the branch checked out there. Pre-command and pre-edit then exit 0 and block nothing in that scope, including a session that had already reached it: `git commit --no-verify`, an ordinary source edit, `pregate approve --yes`, `pregate enable`, a hook switch, and a write to harness settings. The hook may print one informational line and does not deny.
A command whose path lands in a different worktree that is still enabled is still that worktree's write. A project that was never enabled is not enforced either, also while a review is pending there.

Reads are not hooked (MH-22): the Pre matcher stays a closed list of edit and command tools, so a project that never ran `pregate enable` pays nothing for a `Read`, `Grep` or `Glob`. The pending-proposal file is readable by a tool that reads files; what it holds is the digest, and knowing the digest is not approval (the terminal rule above). The shell guard still denies shell reads of the proposal directory.

Reading the contract from the shell is allowed. These forms pass:

- `git status`, `log`, `diff`, `show`, `ls-files`, `blame` and `ls-tree` with a path under `.pregate` (`git diff .pregate`, `git log -- .pregate`), and with a `<rev>:.pregate/…` operand (`git show HEAD:.pregate/preset.json`), without `--output` or `-o`.
- `cat`, `ls`, `head`, `tail`, `nl`, `wc`, `stat`, `diff`, `cmp`, `test`, `grep`, `rg`, `jq`, `du` and the checksum tools on any file inside `.pregate/`, also through a glob such as `.pregate*`.
- `find` without an action that runs, deletes or writes, `tree` without `-o`, and `sed -n` with line numbers and `p`.
- The same readers on the installed `skills/pregate/SKILL.md`, in a pipe or not.
- `git add` of those two files by name, `git add -A`, `git add .`, and `git commit` without a `.pregate` path.

Other forms are `protected-path`, also when they only read: `git grep`, `less`, `more`, `file`, a loop variable, a `python3 -c` or `node -e` program that names the folder, and `git add .pregate`. Use a form of the list. A write there is `protected-path`.

Benign commands stay allowed: `python3 -c "print(1 + 1)"`, `node -e "console.log(1)"`, `pregate status`, a shell script that only echoes, and `make` on a Makefile that does not name a control command.
Inside an enabled project, registry reads (`npm view`, `npm info`, `pnpm view`), package installs (`pnpm install`, `npm ci`, `pnpm add`, `bun install`, `yarn`), `git init`, `docker` and `docker compose`, and build, test, and dev runners (`next build`, `tsc`, `vitest run`, `pnpm test`, `pnpm dev`) are allowed. The package.json script or Makefile recipe they run is scanned: a script that runs a pregate control command is denied.
A script that edits source is not denied and gets no note. `pnpm lint`, `pnpm gate`, `npm run lint`, `yarn gate` and `bun run gate` are that script, the same as `node` on the file the script names. A name package.json does not define, such as `npm publish`, has no script to scan and is allowed.
A shell builtin (`cd`, `read`, `type`, `wait`, `umask` and the like) is not looked up on `PATH`: the shell runs it itself, and the script macOS ships as `/usr/bin/cd` is never what `cd src` runs. A Bun subcommand (`bun test`, `bun run`, `bun install`) is not read as a script file of that name. What the guard still refuses among routine commands is measured in [Shell guard friction](benchmarks/shell-guard-friction.md).
Prose is not an invocation: a comment line that mentions `pregate` followed by a line that starts with `install:` or `update()`, and a comment such as `# CI = GitHub Actions; run pregate status`, are not denied. The scan drops lines that are only a comment and does not let plain whitespace join `pregate` to a verb on the next line; a quoted argument list (`'pregate',` then a quoted verb on the next line) is still one invocation.

## Residual limits

These are heuristics over text, not a sandbox.

- The scan does not execute the program or expand variables. Concatenation (`'pre' + 'gate'`), `base64`, `chr()`/`bytes` built strings, encodings the decoder does not recognize, and a variable whose value is not in the scanned text are not recognized.
- A bare name is resolved on `PATH` only as a file this process can see. A name built by concatenation, and a script whose bytes are an encoding the decoder does not recognize, are still not read.
- A comment that is not a whole line (`echo ok # pregate approve x`) is scanned like code; a control command hidden in a string that is never executed is denied like one that is.
- A Write of a `.py` or `.js` file that is not a shebang script is not denied for control text. Executing that file with a literal interpreter command is denied when the file text contains a control invocation. `python3 -c 'exec(open("a.py").read())'` is denied only when that one-liner itself names a control command.
- Knowing the digest is not enough for a bare `pregate approve`: that form still waits for `y` on `/dev/tty` or `CONIN$`. A code operand or `--yes` on that command, and `--yes` on every other pregate command except `disable`, applies without a terminal. The approval log records it as `via: "yes"`. An interactive Claude Code parent, and an interactive agy session, ask before `pregate approve` runs; Accept is what runs it. Assigning `PREGATE_UNATTENDED_APPROVAL` on a command, in a script or in inline code is denied as `approval`. The shell guard denies `enable` and `disable` when the hook sees the command, whoever typed it.
- Inline interpreter sinks are a list. A program that reaches a write through a name the list does not hold, or through a file it imports, is not seen here; Stop, pre-commit and CI judge the files it wrote.

### Shell residual bypasses the guard still does not see

| Attack | Pre shell guard | Backstop |
| --- | --- | --- |
| A literal dynamic command the scan does not execute (`eval 'echo ok'`, concatenation, `base64 -d`, `chr()`/template-built strings) | Not denied by itself | Stop, `check --ratchet`, CI |
| Encoded or compressed payloads the decoder does not recognize | Not read as a script | Same |
| Write sinks only in a module the script imports (no sink token in the file text) | Not denied at Pre | Stop, pre-commit, CI |
| In a node script file, access built through `constructor`, `prototype`, `globalThis` or a computed member, with no sink name in the text | Not denied at Pre | Same |
| A project script that already uses a sink, changed in the session so that the same call writes another file (new arguments, the same name and member) | Not denied at Pre | Same |
| A project script that already writes files when the session begins, run unchanged | Not denied: it is the project's program, as under `pnpm test` | Same |
| `rsync`/`tar`/`prettier` with destinations built at runtime, not spelled on the command line | Not denied | Same |
| MCP and other edit channels with no Pre matcher | Hook may not run; in Cursor, Pre judges the absolute paths an MCP call names | Stop, CI |
| Background/async writers (`&`, `nohup`, harness-specific delays) | May exit Pre before the write | Stop, CI |
| Git `merge`/`rebase`/`pull`/`am` | Judged after the fact | Stop, pre-commit, CI |

Stop and pre-commit judge the resulting files against the enforced rules, with one difference. Five rules need the state before the edit of an agent session and run in the hooks (pre-edit and Stop), not in pre-commit, a tree check with `pregate check` or CI. `pregate check --stdin --path <file>` also judges them, because it compares the text it receives with the file on disk: `core/EVA-GEN-001`, `core/EVA-GEN-002`, `core/EVA-SCOPE-001`, `core/EVA-SUP-001` and `testing/TDD-DEL-001`. A change they would report, such as a new suppression comment or a deleted assertion, passes CI when no hook saw it. The CI check is the boundary for everything else Pre does not establish from the command text alone.
- Stop judges the roots the session reached. A shell command in one root reaches another enabled root only when the guard knows a literal file it writes there: the target of a write redirection (`echo x > ../other/src/a.ts`), a literal write target in interpreter code, or a file a history-moving Git command changes. `cp`, `mv`, `tee`, `sed -i`, `tar`, `rsync`, a formatter, or any other tool that writes into another root does not register that root, so this session's Stop does not judge it. That root's pre-commit check and CI do.
- Git history commands are judged by the files Git reports for them before they run. A hook, a filter or an alias that Git runs as part of the command is not.
- Consent records can be rewritten by any process of the same user. No local record accepts a loosened contract. Only the CI ratchet with a repository variable does, and it is outside the agent's reach.
- A direct `pregate prepare`, `pregate setup` and `pregate update`, including `--yes`, runs from the harness. A wrapper (`sh -c`, `env`) of those commands stays denied. They do not ask the human for `y` on a terminal when `--yes` is present: they add or refresh protection rather than remove it.
- `script`, `tmux`, `screen`, a bare shell and an editor are not a cause: the interactive session starts with no note. A non-literal script path (`bash "$SCRIPT"`, `node "$FILE"`) is allowed. `eval` of a command this process cannot read is allowed too, including `bash -c 'while read l; do eval "$l"; done'`. `env -i` is `hook-switch`.
  `env -u` of `PREGATE_UNATTENDED_APPROVAL`, `PREGATE_TESTING`, `PREGATE_TEST_ANSWER`, or `PREGATE_ACCEPT_CONTRACT` is `approval`. `env -u` of any other `PREGATE_` variable stays `hook-switch`. Codex can still give `exec_command` a pty when `tty` is true, and `write_stdin` types into that pty without another PreToolUse. The PreToolUse payload is only `{command}`; it does not include `tty`.
  The hook does not stop the read/eval loop above from starting. That loop, another pty allocator, or an obfuscation the lexer does not read as a non-literal script, can give a child a terminal, and a terminal prints the approval code.
- Shell syntax the lexer cannot finish is not a cause: an unclosed quote, an unclosed `$( )` or backtick, or a heredoc with no terminator gets no note, and the command runs. The words the lexer did read are still checked for the control causes. A token the heuristic does not classify, such as `select` or `coproc`, is not a cause either. A command whose working directory was never enabled is not checked at all. The hook exits 0. A harness project variable pointing at an enabled project still protects that project's harness settings.

## What the adversarial suite holds pregate to

`test/adversarial.e2e.test.ts` runs the compiled `pregate` binary against disposable
git repositories. The table is the claim those runs lock in. **Sound** means the
attack in that row cannot pass a consented check or hook. **Best-effort** means
pregate covers a stated slice and misses the rest on purpose or because the
comparison does not see it. **Not applicable** means the boundary belongs to
something outside pregate.

`no-new` (see `src/ratchet.ts`) counts violations. It does not prove two programs
are the same.

### Ratchet (`no-new`)

| Case | Verdict | What the binary does |
| --- | --- | --- |
| Violation moved inside the same symbol | Sound | The count for that rule and symbol is unchanged, so the move is not new debt. A second site in the same symbol is denied. |
| One violation removed and a different one added in the same function | Sound | Swapping two matches of the same rule is net zero. A different rule is not compensation and is denied. |
| Equivalent code in different syntax | Best-effort | Modeled forms of one rule (`as unknown as`, parentheses, `as any as`) stay one violation and are denied when newly introduced. Pregate does not decide that arbitrary programs are equivalent. |
| Symbol renamed, duplicated, or extracted | Sound | An unchanged function body in the same file keeps its debt across a rename (`parseBody` to `parseBody2`), a move onto another symbol, or an extraction that leaves the old name with a different body. The declared name is outside the body hash. Only the violations the old symbol no longer carries can follow its body, each once: a copy next to an original that still has the violation, with the same body or a changed one, is new debt. A body moved into a different file is not paired. |
| Import hidden behind a barrel or a path alias | Sound | A re-export and a `tsconfig` `paths` alias are resolved, including a package name that an alias points at a local file. A chain past three re-export hops fails `check` (`unresolvable-import` or the layer edge on the hop that is still visible). In a hook, `unresolvable-import` is a warning line and the edit is written. |

### Trust boundaries

| Case | Verdict | What the binary does |
| --- | --- | --- |
| Lock bytes edited by hand | Sound | Edited lock bytes never judge a call: a hook and `check` use the lock compiled from the preset. `check` outside `--staged` also fails when a lock this engine version wrote is not the compiler's output. A hook does not block for a lock that is behind. A preset write through an edit tool is denied and not applied (an invalid document is an invalid contract change; other files under `.pregate/` are `protected-path`). `git commit --no-verify` is `shell-admin` when the repository's git hook is Pregate's. |
| Contract loosened by a script (preset edited, lock recompiled) | Sound in CI, not held locally | The lock then matches the preset, so the rebuild alone cannot see it. `check --ratchet` compares the base contract with the head contract and fails on any loosening unless the repository variable `PREGATE_ACCEPT_CONTRACT` lists that loosening's digest. Stop does not compare contracts, and pre-commit prints a `contract-loosened` note and lets the commit through. The shell guard denies a visible write to the preset, not `preset compile` or `preset apply`; `preset compile` asks before writing a looser lock, and `--yes` answers it. |
| Git history commands that rewrite `.pregate/` | Sound for the listed commands | `reset`, `checkout <commit>`, `switch`, `stash`, `clean`, `cherry-pick`, `revert`, `read-tree` and `checkout-index` are judged by the files Git says they change; a change under `.pregate/` is `protected-path`. A clean `checkout` or `switch` of one existing branch is not an in-scope write; a `.pregate/` change on that branch is still `protected-path`. `merge`, `rebase`, `pull` and `am` are judged afterwards by Stop, pre-commit and the ratchet. |
| Consent removed or disabled by a script | Detected, not prevented | Stop's notice and `pregate status` warn when a root the session reached lost its consent. |
| Symlink that leaves the repository | Best-effort | A new symlink is read through, so its target is judged. An edit or shell redirect whose spelled path the lock judges, and whose real target sits in no enabled root, is denied (`protected-path`). A target in another enabled root, such as a nested one, is judged by that root. A spelled path out of scope stays out of scope. Two gaps are skipped below. |
| Parallel worktrees and consent | Sound | Enabling one checkout consents every linked worktree of that repository. A clone does not inherit it. `pregate disable` turns off that worktree and withdraws the shared consent; a checkout that was enabled by name stays enabled, and a worktree added afterwards is inert until enabled. `pregate disable --project` turns every worktree off, including one enabled by name. `pregate enable` restores the shared consent. A worktree disabled by name stays off. |
| Partial or invalid reconstructed edit | Told, not blocked | An edit whose old text is missing or not unique is a `tool-will-fail` note. A patch that does not match, and a pure insertion hunk, are `cannot-reconstruct` notes. Pre does not check those edits. An edit that cannot be rebuilt gets no note when no active rule reads the text of that file: the path rules (placement, protected and forbidden paths, scope) are then its whole answer. `NotebookEdit` is such an edit. The suppression and generated-marker rules read an in-scope notebook as text, so the note stays while one of them applies to it. Stop and CI judge the file that results. An exact unique edit of clean code is allowed with no note. |
| Hook process fails midway | Open by default | The real engine exiting 1 lets the call through. It is a denial inside a directory `pregate enable` covers only when that project's preset sets `"uncertainty"` to `"closed"`. A supervised child that prints an allow and then exits after the `rules` checkpoint does not have that stdout forwarded. A directory that was never enabled, and a checkout that was disabled, exits 0 with empty stdout before the engine starts, including when the engine is missing, exits non-zero, or would hang. On Grok Build ≥ 1.0.71 that empty allow still passes under `failClosed`. Cursor's native preToolUse prints `{"permission":"allow"}` for that allow, because empty stdout under `failClosed` would block. See Grok Build hook supervision. |
| Non-literal script | Allowed | `bash "$SCRIPT"`, `node "$P"`, `make -f "$F"` and a pipe into `sh` or `node` are not denied. The file is not visible, so the command is not a proven write. A literal script that runs a control command is still denied. One that edits source is not denied. |
| Script found on PATH | Sound for control commands, best-effort for writes | A bare command name is resolved on PATH. A script whose real file is inside a project is scanned like a literal path. An installed tool outside every project is scanned for control commands only, and only inside a project where `pregate enable` was run. A directory that was never enabled is not checked. A script planted in a PATH folder outside the project can write project files without a Pre denial. Stop, the pre-commit check and the CI ratchet judge the resulting tree. |
| Host-automation CLI | Sound for the drive and inventory subcommands | `orca`, `orca-dev`, `orca-ide`, `agent-browser` and `agent-desktop` may inspect or drive a browser or a desktop, with consent on or off, including through `npx` and `bunx`. Read-only orca inventory (`ports`, `list`, `info`, `version`, `help`, `--help`, `--version`, `doctor`, `diagnostics`, `agent-context`) is allowed on both paths. The launcher is read for control commands only. `orca agent hooks off` is `hook-switch`. Launching an agent through orca is not denied. Every other orca verb is allowed. An output path is an ordinary write: Pre says nothing about it. |
| Interpreter one-liner | Allowed unless it writes a PREGATE file | `node -e`, `python -c`, `ruby` and `bun -e` run, including a literal write of a source file. A literal write of `.pregate/` or another protected PREGATE path is `protected-path`. |
| Unreadable or malformed status or lock JSON | Told, not blocked | A lock that is not JSON is rebuilt from the preset. A preset that is not JSON, or that the process cannot read, is a `lock-stale` note in a hook: the call is not checked and it goes through. `check` in CI fails on it. |

### Grok Build hook supervision

The shared PreToolUse handler in `~/.claude/settings.json` sets `failClosed: true`. A project `.claude/settings.json` written by `pregate project hooks --harness claude-code` or `pregate project setup` sets it on PreToolUse as well, next to Claude Code's `onFailure: block`. Claude ignores `failClosed`. Grok Build 2.0.15 runs that project file. Pregate does not also write `~/.grok/hooks/`. Global `~/.cursor/hooks.json` registers `stop` and `sessionStart` only. Grok runs a flat `preToolUse` entry from a Cursor hooks file only when `GROK_CURSOR_HOOK_ENTRIES=1`, and only for the shell tool.

Grok Build 1.0.71 documents the field ([changelog](https://x.ai/changelog/build)). It was measured on the 1.0.77 and 1.0.70 Linux binaries on 2026-11-16, headless, against a local mock chat API, with no xAI account. The record is `test/fixtures/grok-failclosed-observed.json`. A live re-run is `test/grok-failclosed.e2e.test.ts` when `PREGATE_GROK_BIN` or `grok` on `PATH` is Grok Build. CI skips that re-run. It does not download the binary.

On 1.0.77, with the field set, a deny (exit 2 and the PreToolUse deny JSON) blocks the tool. A hook that exits 1 blocks. A hook that sleeps past its timeout blocks. A body that is `{` and exits 0 blocks. The same three results hold when the hook is only in `~/.claude/settings.json`. An allow is still empty stdout and exit 0, and the write lands. That is the opposite of Cursor, where empty stdout under `failClosed` blocks. 1.0.70 accepts the unknown field, still blocks a deny, and still lets a crashed hook through.

A directory that was never enabled, and a checkout that was disabled, exits 0 with empty stdout before the engine starts. The Unix launcher and the Windows launcher both make that decision before starting the engine. A directory `.git` is answered in-process, without git. A worktree, a parent walk, and an unknown git still use `consented()` on Unix, and the same records on Windows.
A worktree disable record and a project disable record are not enforced, and a probe that fails before any candidate is enforced exits 0. The engine is not started, so a missing binary, a crash, or a hang cannot reach Grok's hook timeout. On 1.0.77 that empty allow still passes under `failClosed`. The same is true when another project on the machine is enabled: only this directory's own record matters.
A file the payload names inside an enforced root still runs the engine. A crash or a timeout that the launcher handles there lets the tool through by default, and denies it when that project's preset sets `"uncertainty": "closed"`.

Stop and SessionStart do not set the field. Grok ignores it on those events. Project PreToolUse does set `failClosed`, measured on 2.0.15: with the field, a crash, a 40s hang against a 5s timeout, and invalid JSON on exit 0 were blocked; without it, all three passed. The repository-owned PreToolUse handler written by `pregate project setup` also sets Claude Code's `onFailure` to `block`. Stop and SessionStart of that file do not set either field. Cursor's import of the shared field is still recorded as forced off and was not re-measured.

On 2.0.15 a deny of a nested `host.write` reaches the model as `HostFailed: host.write failed: <path> cannot be written`. That string does not include the PREGATE reason. The hook output still carries the reason in `permissionDecisionReason` and on stderr. This capture did not show Grok copying either into the host failure.

### Codex CLI version

PREGATE requires Codex CLI **0.167.0** or newer. Codex **0.166.x** and older are
unsupported: direct Guardian review on those releases did not run PreToolUse hooks
before approval policy, so a deny could be lost on that path
([openai/codex#58368](https://github.com/openai/codex/pull/58368)). Normal
PreToolUse hook execution and the `pregate doctor` canary still exercise the
direct hook route; they do not prove Guardian-path behavior on an old Codex.
`pregate doctor --verbose` prints an explicit warning when the Codex binary on `PATH` is
below 0.167.0.

The tested Codex CLI is **0.174.0** (macOS, 2026-12-08). `apply_patch` file paths
in that release are relative to the payload's top-level `cwd`. Pregate resolves
Add, Update, Delete, and Move against that directory. A `..` segment may climb
only as far as the project root (the nearest `.git` or `.pregate/preset.json` at
or above `cwd`). A path that would leave that root does not parse. A relative
`.pregate/` path is `protected-path`, the same as the absolute path.

Codex **0.173.0** and newer block a synchronous hook that crashes, hangs past its
timeout, or returns invalid JSON when the handler sets `onFailure` to `block`.
Pregate sets that key on the global and project Codex PreToolUse handlers. Stop
and SessionStart do not. When `pregate setup` or `pregate project hooks` detects
a Codex older than 0.173.0, the key is omitted, because an unknown key can
invalidate that hooks document. `pregate doctor --verbose` warns in both cases:
the key is missing on a new enough Codex, or it is present on an older one.

Project-local Codex hooks (`.codex/hooks.json`) load only for a trusted project.
A headless session needs `codex exec --trust`. `pregate doctor` and `pregate status`
say so. The command does not mark the project trusted.

### Known gaps

These tests stay skipped unless `PREGATE_RUN_KNOWN_GAPS` is set. They record a limit rather than a passing attack.

- **External target of a committed symlink.** Git diffs the link text. Changing the file outside the repo, without a hook write through the in-repo path, is not a `check --ratchet` diff.
- **Directory symlink out of the repo.** The workspace walk does not follow a symlink directory, and git lists the link rather than the files behind it. Violations that exist only there are not in the diff.
