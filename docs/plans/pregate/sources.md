# SourcesList — PREGATE 100x analysis (owner: pregate)

No host product. Each row: tool + path or command.

| Area | Tool | Path / command |
|---|---|---|
| Repo map | ls / rg | `src/` (135+ TS modules), `src/harness/*.ts`, `test/`, `packs/`, `catalog/`, `schema/`, `assets/`, `scripts/`, `bench/`, `vendor/` |
| Entrypoints | read | `bin/pregate.mjs`, `src/main.ts`, `src/cli.ts`, `src/gate.ts`, `src/decide.ts`, `src/evaluate.ts` |
| Architecture | read | `docs/ARCHITECTURE.md`, `docs/SPEC.md`, `docs/ROADMAP.md`, `docs/CLI.md`, `docs/MULTI-HARNESS.md` |
| Guarantees / limits | read | `docs/guarantees.md`, `docs/features/harness-and-shell-guarantees.md`, `docs/features/language-analysis.md` |
| Speed evidence | read + run | `docs/benchmarks/hook-latency.md`, `docs/benchmarks/session-trial.md`, `bench/latency-baseline.json`, `scripts/bench.ts`, `scripts/latency-gate.ts`, `scripts/latency-ref.ts`; `bun run bench` |
| Precision evidence | read + run | `docs/guides/rule-precision.md`, `docs/benchmarks/false-positives.md`, `docs/benchmarks/session-trial.md`, `bench/precision-report.json`, `docs/benchmarks/corpus.json`, `docs/benchmarks/labels.json`, `scripts/precision.ts`, `scripts/measure-false-positives.ts`, `packs/*/` evidence |
| UX / onboarding | read | `src/init.ts`, `src/init-presets.ts`, `src/onboard.ts`, `src/guided.ts`, `src/guided-terminal.ts`, `src/guided-update.ts`, `src/status.ts`, `src/install.ts`, `src/setup*`, `src/message.ts`, `src/fix.ts`, `site/`, `docs/features/initialization.md`, `docs/features/guided-project-workflow.md`, `docs/features/guided-pack-adoption.md`, `docs/features/onboarding-scope.md`, `docs/guides/installation.md`, `docs/guides/daily-use.md` |
| Distribution / updates | read | `install.sh`, `install.ps1`, `action.yml`, `bin/pregate.mjs`, `src/release-install.ts`, `src/release-download.ts`, `src/release-verify.ts`, `src/install.ts`, `src/register.ts`, `src/versions.ts`, `src/package-version.ts`, `src/project-updates.ts`, `scripts/build.ts`, `.github/workflows/release.yml`, `docs/features/project-update.md`, `docs/features/release-verification.md`, `docs/features/local-storage.md` |
| Blocking / rhythms | read | `src/admission.ts`, `src/enforcement.ts`, `src/approval.ts`, `src/consent.ts`, `src/deny*`, `src/ratchet.ts`, `src/loosening.ts`, `src/uncertainty.ts`, `src/shell.ts`, `docs/guarantees.md#what-blocks-locally`, `docs/features/approval-in-harness.md`, `docs/features/project-fitness.md`, `docs/features/human-feedback.md` |
| History / context | git | `git log --oneline -30`, `CHANGELOG.md`, `minimization-20261129.md`, `minimization-20261129-user-surface.md`, `feature-map.json`, `evidence/` |
| Tests | run | `bun run typecheck`, `bun test`, `bun run test:fast`; `scripts/test-split.ts`, `scripts/unit-timings.json` |
