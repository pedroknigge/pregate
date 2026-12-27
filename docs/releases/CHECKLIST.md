# Release checklist

A release is the tag `v<version>` where `<version>` is the `version` field of `package.json`. The [release workflow](../../.github/workflows/release.yml) builds and publishes that tag. This checklist is the human step that workflow does not do.

## Improve before the release

Do this for each release. No person has to ask for it.

1. Run `bun scripts/updates.ts`. It compares the pinned Bun, the development packages, the vendored parsers and the GitHub Actions with their latest versions.
2. Read the release notes of each newer version. Look for speed, memory, security and corrected defects that apply to Pregate.
3. For the parts that go into the engine (Bun and the parsers), measure the installed and the new version on the same machine, with alternating samples: hook latency, memory and binary size. Include Windows.
4. Apply the version when it is better or equal and the complete suite passes. If you do not apply it, write the version and the measured reason in [`updates.json`](updates.json). The answer is valid for that version only, so the next version opens the question again.
5. Look for a better tool as well, not only for a newer version. The rejected alternatives and their figures are in [the architecture](../ARCHITECTURE.md). Measure one again when its reason can have changed.

CI fails a pull request that sets a new version while a newer dependency has no answer. A version published less than 7 days ago is listed and does not block.

## Before the tag

- `package.json`, the installers, and the changelog name the same version.
- `PREGATE_HYGIENE_FULL=1 bun test test/repo-hygiene.e2e.test.ts` passes on the release commit; CI runs it on every push to main.
- `bun scripts/docs-reference.ts --check` matches the generated references.
- `gh workflow run release.yml --ref main` passes. On a branch it is a rehearsal: it builds each engine on its own system, installs and checks those archives, and publishes nothing.
- [Candidate verification](../features/release-verification.md) has a record for this commit.

## Advisor and enforce in each harness

Run this on a Mac where the five CLIs are signed in. It uses an isolated home and spends 15 short model calls, about 2 minutes:

```sh
PREGATE_REAL=1 bun scripts/e2e-real.ts --advice-only claude-code codex opencode grok agy
```

Every line must be `PASS`. In advisor mode the write goes through, and the model itself repeats the finding. In enforce mode the file is never written, and the model repeats the reason. The `MEASURE` lines tell what each model decided to do with the advice; every decision is valid.

## Real repositories

Pull-request CI does not clone external repositories. The evidence run is [real repository evidence](../../.github/workflows/real-repo-evidence.yml). It starts on `workflow_dispatch`, and again when the version tag is pushed.

- Run it on the commit you are about to tag, or download the artifact from the tag's run.
- The artifact is `real-repo-evidence`. It contains `evidence/<version>/real-repos.md` and `evidence/<version>/real-repos.json`.
- Read the blocked rows (action, reason, fix, side effect), the allowed rows, and the false-positive and false-negative candidates. A candidate is a mismatch with the fixed replay, not a product change by itself. A failed job still uploads the directory when the script managed to write it.
- The report's pregate version is the `pregate --version` line of the binary built from that commit.

## Attach it

Release notes follow [TEMPLATE.md](TEMPLATE.md). They are not complete until `real-repos.md` and `real-repos.json` from that artifact are attached to the GitHub release. The publish job does not wait for the evidence job and does not upload those files. Downloading them and attaching them is part of cutting the release.

The same directory is gitignored. Do not commit a clone or a generated report to the repository.
