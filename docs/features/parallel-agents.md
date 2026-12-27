# Parallel agents, worktrees and branches

Several agents can work on one repository at the same time without blocking each
other.

## Worktrees share the repository's consent

When a human enables PREGATE in one worktree, that consent covers the whole
repository on this machine. Every other worktree of the same repository is protected
without another approval: a branch checked out beside the main one, or the isolated
worktree Claude Code creates for a subagent under `.claude/worktrees/`. Each worktree
is judged by its own committed contract. A human can turn one worktree off with
`pregate disable` in a separate terminal. That also withdraws the repository-wide
consent. Worktrees that were enabled by name stay enabled, and a worktree added afterwards is inert until enabled. `pregate disable --project` turns the whole repository off, including worktrees enabled by name. `pregate status` says which scope applies. A clone is a different
repository and needs its own consent.

A checkout nested inside the project, such as an agent worktree or a vendored clone,
is never reported as the outer project's stale lock. A worktree that has been removed
is skipped at Stop.

## Worktrees share work, not verdicts

`pregate audit` and `pregate check --all` in a new worktree start from the results of
the other worktrees of the repository, and evaluate only the files that are different.
The record of import reads that hooks and `check` use starts the same way. Each saved
result is compared with the files of this worktree before it counts, and it applies only
to the same contract and the same PREGATE build.

PREGATE still judges each worktree alone, because each one can have different code and a
different contract. There is no common process and no lock: agents in several worktrees can
run at the same time, and each one writes only its own file. See
[incremental audits](whole-project-audit.md#incremental-audits-and-checkpoint-resume).

## Subagents are checked when they finish

In Claude Code and Codex, `SubagentStop` checks each subagent on the files it edited, when it
finishes. A subagent that leaves broken code is told to repair it before it returns.
Claude Code's parent Stop leaves out files a subagent is still editing, so a background agent's
unfinished work never blocks the parent. Once the subagent has finished, its files
count as the parent's again. Codex's parent Stop continues to check the whole session, so an
older or disabled child hook cannot hide a child's changes. Pre checks still run on every edit,
whichever agent makes it. Cursor and agy have no subagent Stop: their parent Stop judges all of
the session's files. In Grok, SubagentStop is the child session's Stop. The child has its own
session id, so the check covers every file of that session. The parent's Stop does not see the
child's files.

Codex also registers `SubagentStart`. The child receives the bounded contract
briefing, workspace root and exact-patch guidance without a promotion or setup
notice. It shares the parent's retained snapshot; starting a child never accepts
new debt as its baseline. An older engine that a project launcher pins can lack both child
lifecycle events: its existing Pre and parent Stop checks continue to apply.
Updating the Codex hook definitions requires review again in `/hooks`.
Codex child commands also cause review of changed files without an edit-tool
owner in roots those commands visited. This is conservative coverage, not proof
of who authored a runtime write; files owned by another agent remain excluded
from the child's check.

`pregate update` registers `SubagentStop`; `pregate doctor` reports an older
registration. A live session checked this on 2026-10-12. A subagent's isolated worktree
was protected by inherited consent, and its SubagentStop ran on that worktree alone.

On 2026-11-11, `PREGATE_REAL=1 bun scripts/e2e-real.ts --project-hooks-only codex`
passed on Codex CLI 0.167.1, macOS arm64. A real child received the contract,
installed a known invalid fixture through a command, was blocked by its own
SubagentStop, repaired the file and completed. Captured native hook input/output
and state events distinguish the child's deny and successful completion. This
does not establish the interactive trust UI or native Windows harness behavior.

## Subagents start with the project's rules

A Claude Code subagent starts with the task its parent wrote and nothing else. The
context that the session received at its start does not reach it, so a subagent learned
of a rule only when a write was denied. `SubagentStart` now gives each subagent the same
briefing the session gets: the active preset, the checks, the layers and how to inspect
the contract. The briefing informs. It grants nothing, and every write of the subagent
is still checked.

The subagent gets no briefing in two cases: the project has no contract, or the contract
has a problem (the session already has that notice). A lock written by another engine
version does not remove the briefing.

`pregate update` registers `SubagentStart`; `pregate doctor` reports an older
registration. Two live sessions with Claude Code 2.1.322 checked this on 2026-11-11.
Without a reply to the event, a subagent reported no injected context. With the project
registration (`scripts/e2e-real.ts --project-hooks-only claude-code`), a subagent quoted
the first line of the briefing, and its task did not carry that line.

Cursor and Grok read the same settings file. Whether they dispatch this event from it
is not established. If one does, the command exits 0 with no output, and that harness
behaves as before. Codex and Antigravity have their own registrations; this Claude
Code event does not alter them.

## Branch switches, pulls and merges

Checking out or merging a branch that already existed when the session started does
not count as the session's change. The snapshot taken at SessionStart records the branch and
remote-tracking tips. A file is left out of Stop when all of these hold:

- no commit made after the snapshot touches it;
- its working copy equals the new HEAD;
- it was not dirty at the start;
- no edit tool of the session wrote it.

Commits made during the session, including commits pulled during the session, still
count as the session's work. They are judged at Stop, or adopted on purpose with a
reviewed `pregate session rebase`. Pre-commit and CI still check every file.

## One pending contract proposal per project

A project holds one pending contract proposal at a time. When an agent prepares a
new one, its review names the approval code of the proposal it replaced, and that
code no longer approves anything.
