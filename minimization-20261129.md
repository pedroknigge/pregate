# Minimization report — generated artifacts

Date: 2026-11-29
Mode: Normal (one bounded cut)
Scope: generated artifacts only. No source, tests, docs content, security, locks, or validation.
Branch at cut: `perf/first-principles-reduction`, commit `efa6258b`.

## 10x–100x target

Disk and artifact mass. The first-principles limit is zero stored build scratch, zero stale release output, and one release record per shipped version. Measured from the start of the interrupted session: 29 GB to 314 MB (about 92x, 98.9% less).

## Preflight and baseline

- Work tree clean at `efa6258b`; one pre-existing untracked file, `issue-false-positive.sh`, untouched.
- Typecheck: green.
- Relevant tests re-run on `efa6258b`: docs check 5/5, supervision 4/4.
- Full suite on `761a0169` (before the docs sweep): 9,466 pass, 16 skip, 6 fail.
  - 4 failures were launcher timing under load (24–42 ms against a 20 ms budget). They pass alone on a quiet machine (medians 7–9 ms).
  - 2 failures were version drift in `docs/guides/windows-verification.md`, fixed by commit `efa6258b`.
- The full 47-minute suite was not re-run after the sweep. The affected checks were re-run and pass.

## Mechanical evidence

- `.gitignore` lines 3, 7, 12, 13, 16 mark `evidence/`, `dist/`, `*-audit-report.json`, `*-audit-report.md`, and `*.bun-build` as generated.
- `git ls-files` tracks zero of those artifacts.
- `dist/` held only 0.0.8 and 0.0.14 binaries while the package was 0.0.21 at resume; those stale builds were already gone by cut time.
- `evidence/` has zero references outside itself (`rg` over the repo).
- `evidence/0.0.14` was dated 2026-11-26 and superseded by 0.0.20 and 0.0.21 records.
- Artifact scratch files were dated 2026-10-22.
- `knip`: 86 unused exports and 37 unused files reported, but most are false positives (Bun macro wiring, intentional fixtures, templates, scripts). No source deletion was attempted in this cut.

## Entropy hotspots (last 300 commits)

| File | Changes |
| --- | ---: |
| `CHANGELOG.md` | 36 |
| `skills/pregate/SKILL.md` | 21 |
| `docs/packs.md` | 21 |
| `README.md` | 20 |
| `.pregate/pregate.lock.json` | 16 |
| `assets/pregate/SKILL.md` | 15 |
| `.pregate/preset.json` | 15 |
| `scripts/docs-reference.ts` | 13 |

Only 3 fix/revert commits in the last 300. The hot spots are hand-maintained release prose and a duplicated skill file. That is a documentation-automation opportunity, not an artifact problem.

## Deletion log

| Item | Size at cut | Evidence | Result |
| --- | ---: | --- | --- |
| Last `*.bun-build` scratch entry | 0 B | ignored, dated Oct 22 | deleted |
| `evidence/0.0.14/` | 96 KB | ignored, stale, zero references | deleted |
| Earlier 26 GB of scratch and stale `dist/` | about 28 GB | ignored, stale | already removed outside this batch while the session was interrupted |

Add-back: 0 of 2 entries restored. For generated artifacts this is the correct result; the ~10% diagnostic applies to behavioral code cuts, not reproducible outputs. Current `dist/` and the 0.0.20/0.0.21 evidence records were kept.

## Ranked 10x–100x actions (not executed)

1. Full release suite takes 2,828 s. Split a fast development profile (parallel non-timing files) from the serial timing tail. Target: under 10 minutes on this machine. Benefit: release checks in minutes instead of most of an hour.
2. `dist/` is 163 MB for one version. Add a retention rule: current plus previous only. Benefit: bounded artifact mass, no manual cleanup.
3. Pack references are 40,712 generated lines. Generate them at release or on demand instead of storing them. Benefit: about 40k fewer maintained lines, but it breaks GitHub browsing links and needs explicit product approval.
4. 86 knip unused-export findings, mostly false positives. Verify the small real subset only if a source cut is requested.
5. Measure CLI help and error output for terminal slop. Not measured here.

## Before and after

| Metric | Start of session | Before cut | After cut |
| --- | ---: | ---: | ---: |
| Repository size | 29 GB | 1.2 GB | 314 MB |
| Build scratch | 26–27 GB | 930 MB | 0 |
| Stale release output | 324 MB (0.0.8/0.0.14) | 0 | 0 |
| Release evidence | 100 KB stale | 1.1 MB | 1.0 MB |
| Current `dist/` | — | 163 MB | 163 MB |
| Source LOC | 31,770 | 31,770 | 31,770 |
| Tests removed | 0 | 0 | 0 |

## Preservation

- No tests, assertions, coverage, security boundary, lock, input validation, or public contract was touched.
- Current release artifacts (`dist/`, 0.0.21) and provenance records (0.0.20, 0.0.21) kept.
- `.pregate/` state kept.
- The untracked `issue-false-positive.sh` was not touched.

## Residual risks

- The complete suite was not re-run after `efa6258b`; only the six affected checks were re-run. The 47-minute suite remains the release gate.
- Timing assertions are load-sensitive. Keep the serial profile for release verification.
- `evidence/0.0.20/` is kept as provenance even though it is not referenced by code or docs.
- Deleting ignored artifacts cannot be rolled back from git. They are reproducible from `bun run build` and `scripts/real-repo-evidence.ts`.

## Verification

- `bun run typecheck`: exit 0.
- `test/docs-check.test.ts`: 5 pass, 0 fail.
- `test/e2e.test.ts -t "supervision costs"`: 3 pass, 0 fail.
- `test/launcher.e2e.test.ts -t "supervision costs"`: 1 pass, 0 fail.
- Live check: packaged CLI `dist/pregate-0.0.21-darwin-arm64/pregate --version` returned `pregate 0.0.21 (core 0.0.1)`; `--help` printed the command list.
- No localhost server exists for this project. The packaged binary is the live path.
- No process was started by this cut, so no teardown was needed.
- `git status`: clean except this report.
