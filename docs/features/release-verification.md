# Verify a packaged candidate before publication

## One evidence record

`bun run scripts/verify-candidate.ts <evidence.json>` runs typecheck, the complete
suite, the host build with all its pre-checks, native packaged smoke and the
latency gate in order. The suite runs with one worker at a time: any
parallelism makes the timing tests measure scheduler contention, not the
candidate. On macOS the
latency step is the §8 merge gate the CI macOS job runs: it prepares the frozen
v0.0.12 reference checkout (`scripts/latency-ref.ts`), reports the absolute
table with `--inform`, and fails only above 1.31× the reference p95 on the four
Pre routes. Elsewhere the step is the strict absolute bench. It writes one JSON
record: commit, dirty file count, Bun version,
target, each step's exit code, duration and result lines, and a `pass`, `fail` or
`incomplete` verdict. `--skip <step,step>` records a step as skipped rather than
hiding it. Cite this record in release notes instead of rebuilding the table by
hand. It covers the host target only; other platforms and actual harness UI
remain separate evidence.

## Release 0.0.20

[v0.0.20](https://github.com/pedroknigge/pregate/releases/tag/v0.0.20) is the release this tree prepares. The commit to verify is the v0.0.20 tag. macOS ARM64 is the stable platform. Linux and Windows archives remain experimental until native validation is recorded. The manual Windows procedure is [windows verification](../guides/windows-verification.md). Cross-compilation and checksums do not by themselves prove a platform. The previously published release is [v0.0.3](https://github.com/pedroknigge/pregate/releases/tag/v0.0.3), tag commit `f7fe8ac159bd17edc6eaf501f4b209a351426b01`. See the [changelog](../../CHANGELOG.md), [v0.0.20 release notes](../releases/0.0.20.md) and [v0.0.1 release notes](../releases/0.0.1.md).

## README on every release

The README describes the release named by `package.json`. It has no section for
capabilities that are not in that release. `bun scripts/docs-reference.ts` rewrites
the generated README block: engine version, supported harnesses, parsed languages,
and the optional pack inventory and counts. It also rewrites the committed latency
baselines in [hook latency](../benchmarks/hook-latency.md).
`bun scripts/docs-reference.ts --check` fails when either block drifts.
Run it in the same change that sets the release version, and commit the README.
The 0.0.20 release change does this after it sets the version. Until `package.json`
says that version, the generated line stays on the version the file actually contains.

## Standard release workflow

The release workflow now builds once and uploads its archives, installers and
`SHA256SUMS` as `release-candidate`. A shared native workflow checks those same
files on macOS arm64, Linux x64, Linux arm64 and Windows x64. Publication depends
on both the build and the complete native matrix. A failed native job blocks
publication; the publish job downloads the checked artifact rather than rebuilding.
Ordinary CI calls the same native workflow. Post-publication bootstrap remains a
separate check of the GitHub download path.

The darwin job runs on the fixed `macos-26` image and reports the check `native (macos-15, darwin-arm64)`. The other runners are `ubuntu-24.04`, `ubuntu-24.04-arm` and `windows-2022`.
GitHub documents these images in its
[hosted-runner reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners).
This repository is public.
The verifier also checks the actual host against the declared target, so a runner
architecture mismatch cannot count as verification of another platform.

## Run the same check locally

After `bun run build`, run:

```sh
bun run scripts/smoke-native.ts
# Or verify downloaded candidate files and require the expected host:
bun run scripts/smoke-native.ts dist darwin-arm64
```

The script verifies the selected archive and installer against unique checksum
entries before running bootstrap. It uses the installer's existing offline
archive/hash inputs and temporary HOME, data, state and harness directories.
It checks the installed engine/core version and passes that exact installed
binary to the Stop/repair, storage/recovery, feedback, mixed-language and project
fitness smoke scripts. Fitness smoke asserts all
68 enforcing core defaults and 64 initially unverified requirements without blocking onboarding, then adopts
one explicitly reviewed domain assertion. It detects an actual empty-order shipping defect, stale source
evidence and an unreviewed verifier change. Its other 63 requirements are
active and explicitly unverified during that test; this is not certification of all 64
project semantics. It also runs the six documentation-to-pack fixtures. It never publishes
an issue or release. Temporary state is removed after completion or failure.
Feedback smoke also records a real finding, attaches an explicit public
reproduction to its issue draft and verifies that the exported JSON replays
identically through the installed binary, without submitting the issue.

The individual smoke scripts accept an optional candidate binary path; without
it they retain their existing `dist/` binary default:

```sh
bun run scripts/smoke-stop.ts /absolute/path/to/candidate
```

## Real repositories

Tests and the candidate record above do not say what a current binary does in someone else's project. [Real repository evidence](../../.github/workflows/real-repo-evidence.yml) builds the checkout CLI, shallow-clones the commits pinned in `scripts/real-repo-evidence.ts`, runs `pregate init --yes` and `pregate enable --yes` only in those clones, and replays one fixed set of Cursor `preToolUse` payloads. It writes `evidence/<version>/real-repos.md` and `real-repos.json`: per repository, what was blocked (reason and fix), what was allowed, and false-positive and false-negative candidates against that fixed set. The workflow runs on `workflow_dispatch` and on a version tag. It uploads `evidence/` even when the script exits non-zero, if the files were written. Pull-request CI does not run it, so a pull request does not depend on those clones. The publish job does not wait for it. [The release checklist](../releases/CHECKLIST.md) requires the artifact on the GitHub release, using [the notes template](../releases/TEMPLATE.md).

`init` leaves ordinary rules in shadow. The replay's denials are the shell guard, protected paths, and control text in a written file. A directory that never ran `pregate enable` is not part of the blocked set: the same hook bypass is an allow before enable and a deny after it. The local procedure is [verify-pregate](../../.cursor/skills/verify-pregate/SKILL.md). That skill writes `evidence/<version>/pr-summary.md`. Paste it into the pull request. The feature map at the repository root names each command and the e2e test or skill scenario that proves it. `bun scripts/feature-map.ts --check` fails when they drift, and the pull-request job summary includes the table. The job does not clone the fixture repositories.

## Evidence and limits

Candidate SHAs, action-run links, and timings from before the public 0.0.x line are not evidence for the v0.0.20 tag. Quote a run only after you open it on [pedroknigge/pregate](https://github.com/pedroknigge/pregate) and it shows the commit you mean.

CI records whether the tested Linux job uploaded the candidate. Native bootstrap and smoke can then run even if a later repository self-gate fails, so platform evidence is available while the failed job still blocks admission. The release workflow still requires the native matrix before publication. Post-publication bootstrap checks the GitHub download, including signature verification when cosign is installed.

These smokes exercise production native protocols with explicit human CLI automation. Actual harness UI interaction remains a separate check. A passing smoke or an informational benchmark does not override a failed release gate.
