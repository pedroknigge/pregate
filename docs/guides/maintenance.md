# Maintenance, reproducible build and rollback

This page says who releases Pregate, how to build it and check a release yourself, and how to move a project's lock to a new engine and back. Each procedure names the test or workflow that runs it.

## Who maintains it

- Releases are cut by the owner of [`pedroknigge/pregate`](https://github.com/pedroknigge/pregate). A release is a tag `v<version>` on `main`; the [release workflow](../../.github/workflows/release.yml) builds, signs and publishes it. No other person or organization publishes Pregate. The [release checklist](../releases/CHECKLIST.md) attaches the real-repository report. The publish job does not upload it.
- [`SECURITY.md`](../../SECURITY.md) is the support statement: the `0.0.x` line is supported, and a private vulnerability report is acknowledged within 48 hours. This page adds no other response time.
- A fix lands on `main` and ships in the next release. No older release has been patched after a newer one was published, and there is no long-term-support branch.
- A published release is not replaced or re-tagged. A defective release is followed by a new one. Until then, a machine keeps the engine it has or goes back to the previous one with the rollback below.

## Build it from a clean checkout

The Bun version is pinned in [`.bun-version`](../../.bun-version). CI and the release workflow install exactly that version.

```sh
git clone https://github.com/pedroknigge/pregate.git
cd pregate
git checkout v0.0.6            # the tag you want to check
bun install --frozen-lockfile  # fails when bun.lock does not match package.json
bun run typecheck
bun test
bun run scripts/build.ts darwin-arm64   # or linux-x64, linux-arm64, darwin-x64, windows-x64
```

`scripts/build.ts` first runs the fixtures of every catalog rule, then writes `dist/pregate-<version>-<target>.tar.gz` (`.zip` for Windows), `install.sh`, `install.ps1` and one `SHA256SUMS` for all of them. It refuses an installer whose default version is not the one in `package.json`.

`bun run scripts/verify-candidate.ts evidence.json` runs the typecheck, the complete suite (one worker at a time), the host build, the packaged smoke test and the latency gate (on macOS the §8 merge gate against the frozen v0.0.12 reference), and writes one JSON record with the commit, the tree state, the Bun version and the result of each step.

For a local edit loop, `bun run test:fast` runs the test files that do not build or drive the engine. It prints the count it skips and which profile it is; it is not the release gate. `bun run test:release` runs the typecheck and the complete suite. `bun run test:unit` and `bun run test:e2e` remain the two halves of the suite.

### What a rebuild proves

- Two builds of the same commit, on the same machine with the pinned Bun, produced the same engine bytes (macOS ARM64, Bun 1.4.4, at the 0.0.6 source).
- A local macOS ARM64 build of tag `v0.0.5` did **not** match the engine in the published `darwin-arm64` archive: same size, different bytes. The release workflow builds every target on a GitHub-hosted runner. Pregate does not claim that a local rebuild reproduces a published archive.

So a rebuild checks that the tag builds and passes its tests. It is not how a published archive is verified.

## Verify a published archive

Three independent checks are documented, with commands, in [Install, update and remove](installation.md#verify-sigstore-signatures):

1. `SHA256SUMS` lists the checksum of every archive and installer. The installers always check it and stop on a mismatch.
2. Every archive and `SHA256SUMS` has a Sigstore bundle signed by the release workflow with GitHub's identity for the tag. `cosign verify-blob` checks it; the installers do so when `cosign` is on `PATH`.
3. Every archive and `SHA256SUMS` has a GitHub build-provenance attestation. `gh attestation verify` checks that the release workflow of this repository produced it.

The npm package holds only a launcher. It downloads the release archive of its own version and checks it against `SHA256SUMS` before the first run.

## Upgrade a project

The lock records the engine version that wrote it. That record does not choose the engine. The installed engine judges every project, and when another version wrote the lock it rebuilds the lock in memory from `.pregate/preset.json`. No project needs a step after `pregate update`. After an update from 0.0.13 or older, run `pregate setup` once, because the registered hook commands changed their failure path.

Moving the committed lock to the installed engine is a reviewed change:

```sh
pregate update                      # install the newer engine; it prepares the project review
pregate update --project --preview  # or prepare that review with an engine already installed
pregate approve --preview           # read it: "Engine: <old> -> <new>" and the rule changes, if any
pregate approve <code>              # the human approves; the contract change is committed
```

The review states whether any effective rule changes. When it says `No effective rule changes`, the approved rules are the same and only the recorded version moves. The approval is one commit that touches only `.pregate/`.

### A project with older rules of its own

A newer engine can ask more of a rule than the engine it was written for: more fixtures, or a pattern without lookaround. This does not lock the project out:

- `pregate enable` starts protection with the contract as it is. If it cannot write new exclusions yet, it says so and names the update.
- A rule whose pattern this engine cannot read is skipped alone, with the note `rule-unreadable`. The other rules still judge the edit. `pregate check` fails until the rule is corrected or turned off.
- `pregate update --project --preview` proposes that rule as `"off"` in `overrides`, with the reason, and lists the fixture problems that the review accepts. The approval accepts only those exact problems. To use the rule again, correct its pattern and remove the override.

Later changes to the same project do not fail on the accepted problems while the rule sources stay the same. `pregate rules test`, `pregate preset compile` and a pack that is new to the project stay strict.

In CI, `check` fails when a lock that the same engine version wrote does not match the preset: run `pregate preset compile` and commit the lock. A lock from another version is judged from the preset.

## Roll back

The contract and the engine go back separately.

```sh
git log --oneline -3 -- .pregate      # find the commit "apply reviewed PREGATE contract <code>"
git revert --no-edit <that commit>    # the committed contract is the earlier one again
pregate update --version <old>        # only when you also want the older engine on this machine
pregate status
```

- The contract after the revert is the contract a human approved before the upgrade. No new approval is needed, and none is possible from an agent.
- The installed engine judges the project, whatever version the lock names. A hook does not hand the call to another engine. To judge with the older engine, install that release.
- Roll back teammates the same way: they pull the revert. Their installed engine reads it.
- The project launcher at `.pregate/bin/` is the exception. It runs the engine the lock names, from the cache. `pregate prepare` installs that engine.

[`test/upgrade-rollback.e2e.test.ts`](../../test/upgrade-rollback.e2e.test.ts) runs this procedure on every CI run with two real engines that differ only in version. It asserts that the upgrade changes the pin and no rule, that both engines deny the same edit for the same rule, that the upgrade commit touches only `.pregate/`, and that the revert restores the first committed contract, the same Git objects, with the same verdict.

## What this page does not establish

- No second person reviews a release today. That decision is open and is not made here.
- The rollback test uses two builds of one source tree with different version numbers. It proves the procedure, not that two specific published releases judge every file the same way. A release that changes rule behavior says so in its notes and in the update review.
- Reproducibility across machines was checked once, on one target, and failed as stated above.

## What a CI run tests

`scripts/ci-plan.ts` picks one of three modes. The `plan` job prints the mode and the reason.

| Mode | When | What runs |
| --- | --- | --- |
| Reuse | A complete run of this repository already passed on the same Git tree | No tests. On `main`, the fresh-clone check still runs |
| Partial | A pull request changes only documentation, the site or test files | The changed tests, the tests that read the documentation, the type check, the documentation checks and the contract check |
| Complete | All other changes, `main` without an earlier result, and every doubt | Everything. macOS measures the hook latency only when the engine, the launcher or the measurement changes |

- Only a complete run leaves a record: the job `full run <tree>`. A partial run never lets `main` or a release skip its tests.
- The release workflow looks for the same record. Without one it runs every test. It always builds, checks, signs and installs its own files.
- To force a complete run, start the CI workflow by hand.
- `scripts/unit-timings.json` and `scripts/windows-timings.json` hold times from the CI runners. Refresh them from the job logs when the shards take unequal times.
