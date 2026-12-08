# OpenCode 2.4.5 captures

Built from `execute.before` inputs captured on 2026-12-08 from OpenCode 2.4.5 on
macOS. `opencode --version` printed `2.4.5`. Each file is one hook input. The
verified keys are `agent`, `codemode`, `id`, `info`, `input`, `messageID`,
`sessionID` and `tool`. `info` is the tool definition; these files keep `name`
and omit the rest of that object, the same way the 2.4.0 captures omit `info`.

- `write-probe.json` writes `.pregate/probe.txt`. An enabled project denies it.
- `edit-empty-catch.json` edits `src/a.ts` to an empty `catch`. The clean-code
  rule denies that edit.
- `shell-workdir.json` is a direct shell with `command` and `workdir`.
- `shell-cwd.json` names the directory `cwd` instead of `workdir`. OpenCode
  2.4.5 runs that command in `cwd` (anomalyco/opencode#68184).
- `shell-child-command.json` is a code-mode child shell (`codemode: true`) whose
  input is only `{command}`. It runs in the session directory.
- `shell-child-clean.json` is the same shape with a command that writes nothing.
- `execute-outer.json` is the script itself, `codemode: false`, input `{code}`.
  It is not a file change. The child calls are separate `execute.before` events.
- `subagent.json` is the parent `subagent` call. It writes nothing.
- `write-child-general.json` is the child write that follows `subagent`, with
  `agent` `general` and its own call id.

`app.json` is `ctx.app` for this CLI: `{ "name": "cli", "version": "2.4.5", "channel": "latest" }`.
