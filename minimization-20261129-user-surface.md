# Minimization report — the six user-surface repairs

Date: 2026-11-29
Mode: Normal, six bounded repairs
Scope: this repository only. No global install, no harness home, no other project.
Baseline: `12588964` plus the first cut (`doctor` grouping, one setup verb, scratch cleanup).

## Result

| # | Repair | Before | After |
| ---: | --- | --- | --- |
| 1 | `doctor` is summary-first | 36 lines in the broken isolated home; 7 identical skill errors; the full report always | Default: one project line, the problems and one summary line. `--verbose`: the full report. Broken home: 28 lines, all real problems. Healthy test machine: 3 lines. |
| 2 | `docs/CLI.md` split by section | 147 lines, 15 lines over 900 chars, longest 3,360; 3 over 2,000 | 262 lines, 0 over 900, longest under 900; table of contents; prose split into 3-sentence paragraphs. No claim removed. |
| 3 | Fast local test profile | `bun test` 47 min; unit half unmeasured | `bun run test:fast`: 146/247 files, 8,513 pass, 8 skip, 0 fail in 166.90 s. `bun run test:release`: typecheck + full suite. The fast run prints what it skips. |
| 4 | Pack trust | 48 packs proposed without evidence; 33 had no measured labels | A 49-entry evidence map from `bench/precision-report.json`. `pack list/show`, `guide --preview`, `scan` and `docs/packs.md` label each pack `measured`, `below bar`, `small sample` or `no evidence`. The label is the warning; no pack is hidden. |
| 5 | `scan` default output | 13 lines of jargon for a one-file project, including an invented pack name | 5 lines: stack, scope counts, packs with evidence labels, next plan, audit. `--verbose` keeps the full inventory. |
| 6 | Second setup verb | `pregate init` in `--help --all` beside `enable` | `init` is not in `--help --all`; `init --help` prints its legacy usage and points to `enable` or `guide --preview --preset`. The command still works for existing tests and scripts. |

## 1. Doctor summary-first

- `doctor(verbose)` builds the same checks. Default keeps `coverageSummary`, every `ERROR`/`WARNING`, then one line: `No installation problems found` or `N errors, M warnings above`, plus the `--verbose` hint.
- `--verbose` keeps the full report: coverage lead, launcher, skills, CI, versions, scopes, supervision, canaries, PATH and `gh`.
- The stale-skill cause stays one line in both modes; `--verbose` adds the exact paths for debugging.
- The shell guard now allows `pregate doctor --verbose` for agent inspection, the same read-only class as `doctor`.
- Docs, the skill and the verification scripts now say `doctor --verbose` where they describe the registration detail.

## 2. `docs/CLI.md`

- `scripts/docs-reference.ts` now emits the command reference through `readable()`: a line over 900 chars is split into paragraphs of about three sentences, without changing the text. A table of contents links the three sections.
- The generated file remains the single source; `docs-reference.ts --check` passes.
- 15 long lines and 3 over 2,000 chars became 0. The file is longer in lines because the same prose now has paragraphs.

## 3. Test profiles

- `scripts/test-split.ts` partitions every test once: `all = fast ∪ slow ∪ e2e`. `fast` excludes the 86 `e2e` files and 15 compiled-engine unit files (`demo`, `gate`, `packs`, `guided`, `guided-update`, `onboard`, `fitness`, `approval`, `audit`, `audit-incremental`, `rules-draft`, `pack-adoption`, `agent-proposals`, `import-type-parser`, `issue-transport`).
- `test:fast` prints `FAST PROFILE: 146/247 test files...` and runs those files directly. It does not build a binary and does not measure latency.
- `test:release` is `bun run typecheck && bun test`.
- `test/dev-scripts.test.ts` proves the sets are disjoint and cover every file, and that the package scripts exist.
- Measured: 8,513 pass, 8 skip, 0 fail, 166.90 s (the first run after the fixes was 185 s).

## 4. Pack evidence

- `src/pack-evidence.ts` is generated from `bench/precision-report.json`: 49 entries, 9 validated, 4 below bar, 2 small sample, 34 unmeasured. `test/pack-evidence.test.ts` fails when the map and the report drift.
- Labels: `measured 13/17`, `below bar 7/16`, `small sample 3/3`, `no evidence`, `no data` for a local/Git source.
- `pack list --library` text and JSON print the label; `pack show` does too. `guide --preview` prints it on each pack. `scan` prints it on each recommendation. `docs/packs.md` has an Evidence column.
- The first candidate run proved that an automatic gate was the wrong cut: it removed `svelte` from a SvelteKit monorepo and hid a nested-owner `react` error. The gate was reverted. Every detected stack pack stays in the proposal, and the evidence label is the warning. `guide-nested-owners` and the SvelteKit case pass again.
- No pack, check or rule was deleted. `scan --plan` keeps every pack because the plan is an explicit editable review; the docs say so.

## 5. `scan`

- Default is 5 lines from the same scan result: `Scan`, `Scope`, `Packs` (with evidence labels and withheld packs), `Next`, `After approval`.
- `--verbose` keeps the previous 13+ line inventory: source coverage, roles, paths, layers, custom candidates, documentation, limits.
- `--json` and `--plan` are unchanged.
- Live run on a one-file Next project: 5 lines, instead of 13.

## 6. `init`

- The `USAGE` line is removed; `init` is no longer in `HELP_COMMANDS`, so `pregate init --help` prints:
  `usage: pregate init [--preview|--yes] [--preset <name>]` and the legacy note.
- `docs/features/initialization.md`, `language-analysis.md`, `approval-in-harness.md`, `packs/presets/README.md`, `docs/packs.md`, `docs/guides/rule-precision.md` and the Cursor verification skill now point to `pregate enable` or `pregate guide --preview --preset`.
- The command still works for the existing tests and scripts. Removing it entirely is a separate public API decision; hiding it repair the help surface without a compatibility break.
- The shell guard still permits `init` as it did before. `enable` remains human-only; `init` does not gain `enable`'s consent rights because it is not delegated to `enable`.

## Questioned requirements

- *Doctor must print every registration by default.* Rejected: a failing install needs the problems, not the full inventory. The full report is one flag away. `coverageSummary` keeps the unverified count, so the summary cannot hide it.
- *Packs with no evidence must be hidden from the automatic default.* Rejected after the candidate run: a SvelteKit project lost its Svelte pack and a React nested-owner error disappeared. The pack stays visible and labeled; the user decides. A detected stack pack is not a random suggestion.
- *`init` is a public setup verb.* Rejected for the help surface: `enable` and `guide --preset` are the setup paths. The legacy command remains for compatibility.
- *Scan must print the whole inventory by default.* Rejected: 5 lines are the decision; `--verbose` is the evidence.
- *The local suite must run everything.* Rejected: `test:fast` says what it skips; `test:release` and CI remain the full gate.

## Deletion and change log

| Item | Result |
| --- | --- |
| 21 `.*.bun-build` files (1.7 GB) | deleted |
| 2 test `cwd` leaks (`guided-update`, `runtime`) | fixed; CI guard added (`scripts/no-build-scratch.ts`, 3 jobs) |
| 7 wrong `pregate init` recovery strings | replaced with `pregate enable` / `guide --preview` |
| 1 `init` USAGE line and HELP_COMMANDS entry | removed (legacy command kept) |
| 6 duplicate stale-skill lines per event | grouped into 1 |
| 15 long `docs/CLI.md` lines (3 over 2,000) | split into paragraphs; 0 long lines |
| Packs, checks, rules | 0 deleted |

Add-back: 0. No test was deleted or weakened. New tests were added for the doctor default, the scan summary, the evidence map, the pack label and the test partition.

## Before and after

| Metric | Before | After |
| --- | ---: | ---: |
| Build scratch in the repo | 1.7 GB (21 files) | 0 |
| Doctor default, broken isolated home | 36 lines | 28 lines, all real problems |
| Doctor default, healthy test machine | full report | 3 lines |
| Stale-skill doctor lines | 7 per event | 1 per event |
| `docs/CLI.md` lines over 900 chars | 15 (max 3,360) | 0 |
| `test:fast` | not available | 146 files, 166.90 s, 0 fail |
| Packs with an evidence label | 0 | 48 |
| `scan` default lines, one-file project | 13 | 5 |
| Setup verbs in `--help --all` | 2 (`enable`, `init`) | 1 (`enable`) |
| Source LOC | 98,893 tracked TS lines | 99,065 tracked (+172) plus 103 lines in the three new files |

## Verification

- `bun run typecheck`: exit 0.
- `bun run test:fast`: 8,513 pass, 8 skip, 0 fail, 8,521 tests across 146 files, 166.90 s.
- Doctor: `machine.e2e` 42 pass; `coverage-honesty` 1 pass; `project-hooks` 33 pass; `project-claude` + `supervisor` 59 pass.
- Pack: `pack-evidence` + `packs` + `language-packs` 19 pass; `guided` 39 pass; `guide-nested-owners` 2 pass; `launcher.e2e` 33 pass alone (the 4 candidate failures were load-sensitive).
- Setup/scan: `onboard` 43 pass; focused `project-setup-api` + `generated-reference` + `repository-core` 24 pass after the final fixes.
- Build/dev: `dev-scripts` + `feature-map` + `shell` + `dist.e2e` 894 pass; `dist.e2e` alone 44 pass.
- `bun scripts/docs-reference.ts --check`: `Verified command, core, 48 pack references and skill synopsis.`
- `bun scripts/no-build-scratch.ts`: 0 scratch after the fast suite.
- `bun src/main.ts check`: exit 0. Three advisory warnings remain: `doctor` 96 lines, `scanSummary` 9 parameters, `readOnlyPregate` 49 lines. They were already over the 45-line/5-parameter advisory, or the new helper is over it; none blocks.
- Live isolated runs:
  - `scan` on a one-file Next project: 5 lines.
  - `doctor` on a broken isolated home: one grouped skill line, problems only.
  - `guide --preview` default: `core`, `clean-code`, `typescript`; no `testing`/`nextjs`/`react`/`drizzle` without `--packs`.
- No localhost server. No process was started. `git status` holds only the intended files; no commit was made.

## Residual risks

- The full 47-minute suite and the 86 e2e files were not run in one pass. The affected e2e files ran individually; `test:release` remains the full gate.
- `init` still exists and is agent-runnable. Hiding it repairs `--help`, not the permission model. Removing it is a public API decision.
- The pack evidence is a snapshot. The test pins the map to `bench/precision-report.json`; a new report requires regenerating the map and the docs. The automatic proposal still includes packs with no evidence; the label is the warning.
- `scan --plan` includes every recommended pack. That is deliberate: the plan is an explicit editable review, not a hidden default.
- The fast profile is not a release proof. It prints its omissions; CI still runs the full matrix.
- The three `CC-FN` advisories remain. `doctor` and `readOnlyPregate` were already over the limit; `scanSummary` trades a 57-line function for a 9-parameter helper.
- The deleted scratch is not recoverable from git; it is reproducible with `bun run build`.
- No CHANGELOG entry or version bump. A release still needs the project's release proof.
