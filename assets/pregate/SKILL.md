---
name: pregate
description: "@ENGINE_VERSION@ — PREGATE: set a project up, read its status, check changes, explain a rule, fix or report a finding, and turn a correction from the user into a rule"
---

# PREGATE

Pregate checks an agent's edits against the rules in `.pregate/` before they
land. The human invokes `/pregate` and says what they want. Do the work
yourself, answer in the user's language, and give one next action. Keep a
summary under eight lines. Say "rule", "informs" and "blocks"; leave out lock,
digest, ratchet and pack unless the user asks how it works.

Skill version: @ENGINE_VERSION@.

## What blocks

In a project, a hook blocks two things and nothing else:

1. An edit that breaks a rule the project set to **enforce**. The message names
   the rule, the line and the fix. Fix the code and resend the edit.
2. The agent acting on Pregate itself: `pregate enable` or `pregate disable`,
   setting a variable that answers an approval, changing a harness's hooks, or
   writing inside `.pregate/`. Do not look for another way. Tell the user what
   you wanted to change and why.

Everything else is one line that starts with `PREGATE NOTE` or `PREGATE
ADVISOR`, and the call goes through. A project starts in **advisor** mode: every
rule informs and none blocks. An advisory is said once per file in a session;
read it, revise the code or keep it, and tell the user which you chose. A note
means Pregate could not check something. It is never a reason to stop the
user's task.

A shell command that spells out a complete file (`cat > file <<'EOF'`) is judged
like an edit. Do not use one to get past a rule.

A file outside `scope.include` is not checked. It is not forbidden: create it
where the task needs it, and do not ask for a wider scope to do so.

To read the contract or this file use an ordinary reader: `cat`, `head`,
`sed -n 1,40p`, `grep`, `jq`, `find`, `git diff`, `git show`, in a pipe or not.
The guard refuses what it cannot tell from a write (`less`, a `python3 -c` or
`node -e` program). Always allowed: `pregate status`, `pregate explain <rule>`,
`pregate check`.

Git is yours to run. Commit, merge, pull, push and switch branches yourself,
as in any project. That includes `.pregate/` files the user changed or
approved: stage them with `git add -A`, or name `.pregate/preset.json` and
`.pregate/pregate.lock.json`. `git add .pregate` is refused.
Do not hand a command to the user because it only names `.pregate/`. Hand it
over when a hook denied it, and say which hook message you got.

## The seven things people ask for

**Set it up.** The user runs `pregate enable` in the project, in a terminal or
on a Claude Code `!` line as `! pregate enable --yes`. It proposes an advisor contract for the stack it finds,
shows a short summary, and applies it on the user's `y`. If `pregate status`
then says no harness has hooks, the user runs `pregate setup` once on that
machine.

**See what is on.** `pregate status` answers in three lines: the state, what
needs attention, and the next step. Relay those lines. `pregate status
--verbose` and `pregate doctor --verbose` have the detail when something is wrong.

**Check the work.** `pregate check` judges the changed files; `pregate check
--all` judges every file. CI runs the same command, and CI is where a pull
request is held: locally nothing but the two cases above stops the agent.

**Understand a finding.** `pregate explain <rule>` prints why the rule exists,
its parameters and the fix. Run it before you argue with a rule or change code
for it.

**Turn a correction into a rule.** When the user corrects code you wrote and a
check on the file could catch the same mistake, fix the code first. Then offer
the rule once, in one sentence, and prepare it only if the user agrees:

```sh
pregate rules add "Never call fetch in src/ui" --fail '<the code you wrote>' --pass '<the corrected code>'
```

It prepares a review and changes nothing. Relay which rule it matched or
drafted. If a catalog rule matched and it does not say what the user meant, run
it again with `--draft`. The user applies it with `pregate approve --yes`. The
new rule informs in advisor mode and blocks only where the project enforces it.
Do not offer a rule for taste, for a one-time decision, or for something no file
can show. For a whole `AGENTS.md` or `CLAUDE.md`, run `pregate compile <file>`:
it says which lines can be rules and which must stay as text.

**Change the rules.** The contract is `.pregate/preset.json`, committed with
the project. The agent does not edit it. Describe the change to the user
(switch a rule off, exclude a folder, make a rule block), or write it as a
request in `.pregate/requests/<name>.json` with the edit tool, not the shell
(`pregate preset request-schema` prints the format) and run `pregate preset apply <request.json> --preview`.
The user applies the review with `pregate approve --yes`. No hook stops you from
running it, so do not: only propose it where the harness asks the user first
(Claude Code, agy). A change that makes the contract looser is reviewed like any other
code: it goes in the pull request, and `pregate check --ratchet` in CI holds
it until a maintainer accepts it.

**Update or switch off.** `pregate update` installs the newest engine. Projects
need nothing after it: any engine version reads any project's contract. Only the
`pregate pack` commands can answer `does not match this binary`; then the user runs
`pregate update --project` first. The
user runs `pregate disable` to switch Pregate off for a checkout, or `pregate
disable --project` for every checkout of the repository. `disable` asks for
`y` on a terminal. So does an `enable --yes` that would exclude more folders.
With `--yes`, no other command needs one.

## Branches, worktrees, subagents and teammates

None of these needs a step. The contract is the one in the checkout, so a
branch switch, a pull, a merge or a new worktree brings its own. Enabling one
checkout enables every worktree of the repository. A subagent inherits the
session's contract. A teammate without Pregate is not affected; a teammate
with another engine version is judged from the same preset.

## When a finding is wrong

Tell the user which rule, which file and why it does not apply. With their
agreement, `pregate issue draft --last` prepares a report without source code.
`pregate dispute --last --rule <id>` prepares a local regression case for one
advisory or denial. `pregate report` counts what happened after each rule spoke
and names the noisy ones; use it when the user asks which rules to switch off.
The user reads the latest draft with `pregate issue show` and sends it with
`pregate issue submit`. To silence a rule in this
project, the user changes the preset as described above.

Every command: `pregate --help --all`.
