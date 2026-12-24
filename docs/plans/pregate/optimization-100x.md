# PREGATE 100x — full analysis and optimization plan

Date: 2026-12-17 · Base: `pregate` 0.0.24 / core 0.0.1 · Sources: `docs/plans/pregate/sources.md`
Explorer evidence: `.orderfield/deliverables/precision/report.md`, `.orderfield/deliverables/speed/report.md` (measurements under `.orderfield/deliverables/`; scratch was removed when the field closed), and direct reading of the tree.

> "100x" does not come from one change. It comes from five multiplying levers:
> **(1)** remove fixed per-call cost (launcher + startup + recalculation),
> **(2)** stop evaluating what adds no signal (rules and files out of scope),
> **(3)** move from global installation to a pinned project with its binary and hooks in the repo, keeping global as bootstrap/opt-in and CI as the boundary,
> **(4)** turn trust into a per-rule rhythm (observe -> advise -> block), and
> **(5)** make the product explain itself to someone without prior knowledge.

---

## 1. Executive summary (top 10 levers)

| # | Lever | Evidence | Impact | Effort | Target metric |
|---:|---|---|---|---|---|
| 1 | **Fast launcher**: remove the shell consent scan (`assets/launcher.sh`) from the hot path or move it into the engine | `measure.log`: hook shell through launcher 31.8 ms vs direct engine 13.5 ms p50 | -18 ms on **every** hook | Low | shell/no-preset p50 <= 25 ms (today 31-33 ms) |
| 2 | **Project-pinned default (hybrid)**: exact `devDependency` + per-platform binary in `optionalDependencies`, repo hooks to the local binary; `init --local` with a signed file for non-Node projects; global only for bootstrap/opt-in; CI as boundary | `package.json:32-39` ships only the Node launcher; `bin/pregate.mjs` downloads ~55 MB on first use (`docs/guides/installation.md:33`); local path exists halfway and covers 4/6 harnesses (`docs/guides/installation.md:208-311`, `src/install.ts:259`) | Removes global updates, version skew and PATH; faster startup | Medium | 0 writes to `~/.claude`, `~/.codex`, `~/.local` by default; 1 exact version per repo; CI runs the project version |
| 3 | **Content-keyed analysis cache + incremental parsing**; allow a cached "before" including dependency hashes (barrels/tsconfig) | `docs/ARCHITECTURE.md` A12; profile: parse 6.5 ms + analyze 22.7 ms per side; warm lockOf 1.6 ms | -30-60% on large-file edits | Medium | 2,000-line p95 <= 150 ms (today 247 ms) |
| 4 | **Evidence-governed precision**: fix top FP rules, per-language/framework corpus, recall, human labels, and stop recommending unmeasured packs by default | `docs/guides/rule-precision.md:7-51`: 5,948 findings, 203 labels (3.4%), 34/49 packs unmeasured; 4 packs <70% | 10x less noise, more trust to block | Medium-High | 0 packs <70% recommended as deny; >=6 labels per pack; measured recall |
| 5 | **Per-rule rhythms**: observe -> advise -> block with automatic promotion by evidence (and demotion by FP) | `src/gate.ts:29-50` (weekly nudge), `pregate promote --preview`; no per-rule cadence | Removes needless blocks and speeds adoption | Medium | 0 denies from <70% precision rules; 80% of promotions in 14 days |
| 6 | **Single-decision UX**: one command (`init`), safe defaults, plain language, no mandatory `approve <code>` or separate terminal for the happy path | `docs/features/initialization.md:1-40`, `src/guided-terminal.ts:38-67`, `src/cli.ts:48-100` (~70 commands in usage) | Onboarding from minutes to <60 s | Medium | 1 command + 1 confirmation; abandonment <10% |
| 7 | **Pull expensive checks out of the hot path**: incremental check/audit by default, lazy guides and previews, packs and grammars loaded on demand | `measure.log`: audit 171 ms vs incremental 66 ms; guide --preview 227 ms; compiled binary 123 MB | -2-3x on CLI | Low-Medium | audit p50 <= 80 ms; guide p50 <= 120 ms |
| 8 | **Smaller binary/package without Node**: remove `bin/pregate.mjs` (Node + `spawnSync`) and externalize optional packs | `bin/pregate.mjs:1-44`; `package.json:32-39`; 123 MB binary measured in scratch | -15-20 ms startup, offline install | Medium | startup <= 5 ms; binary <= 40 MB |
| 9 | **Close avoidable blocks**: terminal-only `enable`/`disable`/approval, Stop cap, `ask`, shell guard and `uncertainty` with a different parser | `docs/guarantees.md:62-120`, `src/admission.ts:1-130`, `src/uncertainty.ts:1-44`, `src/register.ts:56-145` | Fewer interruptions; agent does not get stuck | Low-Medium | 0 configuration blocks on the happy path; 0 divergent parses |
| 10 | **Measure with a real gate**: the current benchmark already misses its own budget (200 lines p95 172 ms >150; 2,000 lines 247 ms; shell 33 ms >25) | `bench.log` (25 runs, this machine) | Turns "100x" into a visible metric | Low | Blocking CI gate on `hook-latency` + precision and onboarding metrics |

---

## 2. Measured baseline

### 2.1 Speed (measured today on this arm64 machine; `bench.log`, `measure.log`)

| Route | p50 ms | p95 ms | Budget | Status |
|---|---:|---:|---|---|
| `engine --version` | 10.2 | 10.6 | — | — |
| hook pre: direct shell to engine | 13.5 | 13.9 | 25 ms (shell p50) | OK |
| hook pre: shell through launcher | 31.8 | 33.2 | 25 ms | **over** |
| hook pre: no preset (Bash) | 27.9 | 30.3 | 25 ms | **over** |
| hook pre: Write out of scope | 57.0 | 59.1 | 150 ms | OK |
| hook pre: 200 lines, first touch | 84.0 | 111.8 | 150 ms | OK (bench.ts: 90/172 -> over) |
| hook pre: 2,000 lines, first touch | 126.5 | 128.8 | 150 ms | OK (bench.ts: 155/247 -> over) |
| hook pre: 2,000 lines with debt | 159.1 | 170.9 | 150 ms | **p95 over** |
| `check --staged` | 135.4 | 165.5 | CI | — |
| `check --all` (demo) | 138.2 | 177.5 | CI | — |
| `audit` | 170.8 | 177.6 | — | — |
| `audit --incremental` | 66.1 | 67.7 | — | **2.6x faster** |
| `doctor` | 116.6 | 118.9 | — | — |
| `status` | 94.6 | 98.6 | — | — |
| `guide --preview` | 227.3 | 243.9 | — | — |
| `hook session-start` | 93.0 | 136.1 | — | — |

Notes (detail in `.orderfield/deliverables/speed/report.md`):
- `bun run bench` (25 runs, `bench.log`) gives worse p95 than the targeted run (high variance: 200 lines p95 172 ms vs 112 ms). **The 150 ms p95 budget is already missed on 7 of 10 routes** and CI uses `--inform`, so nothing stops it. Committed CI baseline: p95 127.8-264.4 ms on darwin/linux and 801.6-948.8 ms on win32 (`bench/latency-baseline.json`).
- **Launcher**: adds +16.8 ms per hook (direct 14.5 ms vs launcher 31.3 ms); of that, cleanup `rm -rf` 3.1 ms, timer 0.5 ms, `sh -c true` 3.5 ms and ~9.5 ms reading the script/consent scan/`mktemp`/fork+wait (`assets/launcher.sh:382-432,499-565`). The documented prototype said +0.8-1.3 ms (`docs/ARCHITECTURE.md:45-49`): the gap is real performance debt.
- **Git**: each `/usr/bin/git` spawn costs 15-17 ms on this machine. Counts: `check --staged`/base 7 (~105 ms git alone), `doctor` 6, `status` 5, `session-start` 3, `audit` 2, `check --stdin` 1, first edit touch 1, Write out of scope 1 (`src/workspace.ts:262-284,343-357`, `src/state.ts:460-462`, `src/recorded.ts:398-400`).
- **Lock cache**: warm process hit 1.74 ms, but the lock file is 238,772 bytes and the cache ~255 KB; every hook re-reads and re-hashes lock/preset/build and every pack (path packs are fully re-read and re-hashed; git packs read pin+tree+sha; `src/lock-cache.ts:31-48,95-137`). Cold miss: +9.1 ms (`compileHere` + `storeCompiledLock`).
- **WASM/patterns**: first `grammars()` call 16.6 ms (dev); parse 200 lines 2.1 ms warm / 11.7 ms first; parse 2,000 ~7.8 ms per state; analyze 2,000 warm ~46.6 ms dev (docs ~24 ms). `evaluate.ts:39,264-268` and `match.ts` keep compiled patterns in a per-process `WeakMap`: every new hook recompiles all patterns.
- **CLI**: `check --staged/base` recompiles the lock from scratch (`contract-diagnostic.ts:347-359`) and also compiles the base preset again (`recorded.ts:236-238`); `audit` compiles `contractState` twice and runs `ls-files -s` twice; `audit --incremental` still re-reads and re-hashes **all** inputs every time (`audit-cache.ts:62-74`); `status`/`doctor` compile the contract and spawn git 5-6 times; `cli.ts:1-41` statically imports ~35 modules, so `--version`/`--help` cost ~10 ms.
- Internal profile (warm): `onPreEdit` 300 lines: imports 41 ms (process startup only), `lockOf` 1.6 ms, `parse after` 6.5 ms, `analyze after` 22.7 ms, `parse before` 6.8 ms, `analyze before(compared)` 1.7 ms, `introduced` 1.6 ms, `state.record` 0.7 ms. The dominant cost is **parse + analysis per edit**, and beyond that **process startup + launcher**.
- Actual size of the test compiled binary: **123,273,698 bytes (~117.6 MiB)** vs "about 66 MB" in `docs/ARCHITECTURE.md:726`; npm downloads ~55 MB (compressed).

### 2.2 Precision (explorer `precision`)

- 5,948 findings, 49 packs, 8 repos, 238 files; **203 labels (3.4%)**; 140 TP / 49 FP / 14 uncertain; 9 validated packs, 4 below threshold (`pstack` 5/17, `typescript` 7/16, `express` 5/14, `vibe-proof` 6/15), 2 with small samples, **34 unmeasured** (including `core`).
- Worst FP rules: `express/EX-STATUS-001` 0/9, `vibe-proof/VP-CONSOLE-001` 1/9, `typescript/TS-THROW-001` 0/6, `pstack/PS-COMMENT-001` 5/17, `senior/SR-CHAIN-001` 2/3, `typescript/TS-CONST-001` 0/1, `node/NODE-ENVPARSE-001` 0/1.
- **Recall is not measured** (`src/feedback.ts:63`); the differential oracle is TS/TSX only (`test/match.test.ts:481-544`); no Python/Go/Rust; corpus lacks React/Next/Vue/Svelte and tags `toml` as `rust` when it is Go (`bench/corpus.json:52-53`).
- 645 of 1,200 checks are `fitness` requirements with no linked verifier (they check nothing until a human links a command; `packs/COVERAGE.md:30-35`).
- `guide`/`scan` recommend unvalidated packs even when they show the label (`src/scan-command.ts:87-105`, `src/onboard.ts:378-399`).
- Local human feedback (correct/FP/uncertain) does not feed evidence or severity (`src/feedback.ts:42-64`, `src/report.ts:81-86`).

### 2.3 UX, distribution and friction (direct reading; the UX explorer timed out in the harness)

- First-use flow: global install -> `setup` (writes global settings for each harness) -> `enable` (human only in a terminal; the hook denies an agent running it) -> review -> `pregate approve <code>` in a terminal -> `status` -> `audit` (`docs/features/initialization.md:1-40`, `docs/features/guided-project-workflow.md:1-70`). Many new concepts: preset, lock, consent, advisor/shadow/enforce, packs, methodologies, layers, ratchet, fitness, baseline, digest, approval code.
- Huge CLI surface: ~70 command lines in `src/cli.ts:48-100`; the README promises "seven daily commands" (`README.md:1-40`).
- `pregate enable`/`disable` are human-only and need a separate terminal; approval by code/digest; only parent Claude Code and agy have native `ask`; the rest depend on copy/paste into a terminal (`docs/features/approval-in-harness.md:1-90`, `src/cli.ts:201-213`).
- **Mode trap**: `guide --preview` defaults to `advisor` (`src/guided.ts:218`), but `onboardingPreset` sets `shadow` (`src/onboard.ts:403`) and `compile.ts:319-322` forces `enforce` on every `core/*` rule except in `advisor`: choosing "shadow/observe" still blocks with core rules (for example `EVA-GEN-*`). The mode name promises something it does not do.
- Global installation: `install.sh`/`install.ps1` download ~55 MB per version to `~/.local/share/pregate/<version>/`; `bin/pregate.mjs` (Node, `#!/usr/bin/env node`, `spawnSync`) downloads on first use (`docs/guides/installation.md:33`, `bin/pregate.mjs:1-44`); `setup` writes hooks to `~/.claude/settings.json`, `~/.codex/hooks.json`, `~/.cursor`, `~/.gemini` and the launcher to `~/.local/bin/pregate` (`src/machine.ts:62-71,274-289`, `src/register.ts:1-25`); `pregate update` updates the global engine and prepares reviews for registered projects (`docs/features/project-update.md:1-60`).
- A "project-local" path exists (`pregate prepare` + `pregate project launcher` + `pregate project hooks`) but depends on the global cache `<DATA>/<version>` and covers only 4 harnesses (Claude, Codex, Cursor, agy) (`docs/guides/installation.md:208-311`).
- **Reproducibility**: `lockOf` recompiles the preset in memory with the current engine while moving pins (`rebased`, `src/contract-diagnostic.ts:189-226`), so "any engine judges any project": this avoids version blocks, but a repo pinned to 0.0.24 can run under 0.0.25 without notice and the lock on disk is no longer exact truth.

---

## 3. Speed: how to reach 100x

### Where time goes today

1. **Shell launcher (~18 ms per hook)**: `assets/launcher.sh` (567 lines) runs `has_consent`, `ce_scan` and `checkout_enforced` (glob/grep/awk over `consent/*.json` and `proposals/*.json`, git in non-simple cases) before starting the engine, plus the watchdog subshell. Measured: 31.8 ms vs 13.5 ms direct.
2. **Engine startup (~10 ms)**: compiled Bun binary + loading WASM grammars and embedded packs (123 MB binary; `bin/pregate.mjs` adds Node + `spawnSync` on the npm path).
3. **Per edit (~39 ms on 300 lines, more on 2,000)**: parse after and before, analyze both, evaluate applicable rules and `state.record`.
4. **Heavy CLI**: `guide --preview` 227 ms, `audit` 171 ms (incremental 66 ms), `doctor` 117 ms, `status` 95 ms.

### Levers (ordered by return)

| ID | Change | Key files | How | Metric |
|---|---|---|---|---|
| S1 | **Near-zero launcher** | `assets/launcher.sh`, `src/machine.ts`, `src/register.ts` | (a) Hot path without glob/grep: one JSON consent index or a minimal native binary; (b) move consent to the engine (it already verifies it) and keep the launcher only as watchdog; (c) hooks point directly to the binary in pinned-project mode | -18 ms every hook; shell p50 <= 25 ms |
| S2 | **No Node on the path** | `bin/pregate.mjs`, `package.json` | Publish per-platform binaries as optional packages (esbuild pattern); local CLI resolves the binary without downloading or starting Node | startup <= 5 ms; 0 runtime downloads |
| S3 | **Valid analysis cache** | `src/recorded.ts`, `src/ts.ts`, `docs/ARCHITECTURE.md` A12 | "Before" is re-analyzed every time for fear of barrels/tsconfig. Cache by `sha(rel, sha(text), lockHash, sha(dependency inputs))` and invalidate by hashes of inputs `analyze` reads (barrel/tsconfig), not time; precompile patterns in the lock (today `evaluate.ts:39,264-268` recompiles them per process) | 2,000-line p95 <= 150 ms; -50% on second touch |
| S4 | **Incremental parsing** | `src/recorded.ts:112-137`, `src/ts.ts` | Reuse the previous "after" tree-sitter tree and apply the edit (incremental), or cache the AST by content hash; skip `parse before`/`analyze before` when `comparedLock` is empty and `grammars()` when no rule applies (`recorded.ts:192,397,509` are unconditional today) | parse after <= 1 ms; 0 `grammars()` on out-of-scope paths |
| S5 | **Filter scope before admission/dependencies** | `src/recorded.ts:381-412,467-504`, `src/dependencies.ts:25-101` | `preDependencies` runs for every root even when the file is out of scope and calls `lockOf`+snapshot+`grammars()`+`git cat-file`; `preEdit` runs `load(root)`/snapshot before `inScope`. Cheap scope precheck from preset/lock before all of it (Write out of scope: 65.2 ms -> ~33 ms) | Write out of scope p50 <= shell+3 ms; 0 git spawn/WASM out of scope |
| S6 | **Fewer git spawns** | `src/workspace.ts:262-284,343-357`, `src/state.ts:300-317,460-462`, `src/status.ts:97-106`, `src/exclude-scan.ts:149` | Each spawn costs 15-17 ms: read loose objects/packs in process or one `git cat-file --batch`; drop git in doctor/status when filesystem is enough; staged/base 7 spawns -> <=1; first touch 1 spawn with combined read | <=1 git spawn per warm hook; 0 in status/doctor; `check --staged` p50 <= 50 ms |
| S7 | **O(1) lock admission** | `src/lock-cache.ts:31-48,95-137,155-185` | Avoid reading/hashing 238 KB lock + 255 KB cache and re-hashing all packs (path/git) on every hook; use stat/inode + source version and validate full bytes only on change (keeping the stale-lock deny from A9) | admission p50 <= 0.5 ms; cost independent of pack size |
| S8 | **Reuse compilation in check/audit/status/doctor** | `contract-diagnostic.ts:347-359`, `recorded.ts:236-238`, `status.ts:77-87`, `audit-command.ts:96,105` | `recompiled` and `contractState` recompile from scratch (some twice); use the lock cache already keyed by preset/lock/sources/build and compile once | 1 or 0 compilations per command; -10-20 ms in check/audit/status/doctor |
| S9 | **Truly incremental audit** | `audit-cache.ts:27-37,62-74`, `audit-command.ts:135-160` | Incremental still reads/hashes every file and validates the whole JSON (up to 4 MiB); use per-file signed checkpoints (pattern from `dependency-cache.ts`) and scale with changed files | incremental p50 <= 25 ms on a small repo; time proportional to changes |
| S10 | **Lazy CLI and guides** | `src/main.ts:34-36`, `src/cli.ts:1-41`, `src/guided.ts`, `src/scan-command.ts` | `cli.ts` statically imports ~35 modules (machine 1333 lines, guided 609...); load commands on demand; `guide --preview` 227 ms and `audit` compiles twice | `--version` p50 <= 5 ms; guide <= 100 ms |
| S11 | **Optional resident worker** | new local worker per project/session | For repeated hooks: Unix socket with a worker that keeps engine + WASM + warm caches; CLI still works without a daemon. Solves startup (10 ms) + `grammars()` (16.6 ms) + JIT/pattern compile ceiling | hook p50 <= 5-15 ms in an active session |
| S12 | **A benchmark that bites** | `scripts/bench.ts`, `scripts/latency-gate.ts`, `.github/workflows/ci.yml` | Remove `--inform` on violated routes; budget per route (shell/no-preset/200/2,000); publish reproducible p50/p95 and compare with `bench/latency-baseline.json` | CI red when p95 exceeds budget |

**Realistic 100x speed goal**: the typical hook (200 lines, second touch) is today p50 71 ms. With S1 (-18) + S2/S5/S6 (-20 to -40) + S3/S4 (-15 to -25) it lands at **5-15 ms**, that is **5-15x** on the hook; in an active session with a daemon it can be **20-50x**. The raw "100x" appears when adding **avoided calls** (stop over-analysis, stop false blocks, stop re-checking in CI what already passed locally) and eliminating downloads/Node startups per invocation.

---

## 4. Precision: how to reach 100x

| ID | Lever | Evidence | Impact | Effort | Metric |
|---|---|---|---|---|---|
| P1 | Rewrite/narrow top FP rules with more context (use-def, arguments, receiver, exceptions) | `rule-precision.md:44-51` | High | Medium | 4 packs below threshold -> >=70%; FP 49 -> <=15 |
| P2 | Broad corpus per language/framework + fix `toml` (Go->rust) | `rule-precision.md:35,207`; `bench/corpus.json:52-53` | High | High | 49/49 packs measured; >=1 repo per framework |
| P3 | Per-**rule** report + independent human labels + **recall** with seeded mutations | `rule-precision.md:24-28,113,470-477`; `feedback.ts:63` | High | Medium | precision and recall per rule for 100% of reporting rules |
| P4 | Gate recommendations by evidence state and per-rule confidence | `src/pack-evidence.ts:59-67`, `src/scan-command.ts:87-105`, `src/onboard.ts:378-399` | High | Medium | 0 unvalidated packs proposed as deny; 0 auto-selected |
| P5 | One `uncertainty` parser (TS vs regex in wrappers) + failure telemetry | `src/uncertainty.ts:4-13`, `src/register.ts:56-145`, `src/decide.ts:20-27` | Medium | Low | 0 wrapper/engine disagreements; 100% of failures classified |
| P6 | Feed local feedback back into evidence/severity and defaults | `src/feedback.ts:42-64`, `src/report.ts:81-86` | Medium | Medium | reviewed precision per rule >=6 labels; feedback changes severity |
| P7 | Make the 645 `fitness` requirements actionable (suggest verifier, show linked %) | `packs/COVERAGE.md:30-35`, `src/contract.ts:246-259`, `src/project-discovery.ts:75-95` | High | Medium | visible linked-requirement % growing from ~0 |
| P8 | Stabilize ratchet identity across rename+edit | `src/ratchet.ts:55-78,88-131`, `src/ts.ts:245-270` | Medium | Medium | 0 lost-baseline FP in rename+edit fixtures |
| P9 | Extend differential oracle to Python/Go/Rust and patched grammar | `test/match.test.ts:481-544`, `docs/ARCHITECTURE.md:693,722` | Medium | Medium | 0 differences in 4 grammars; >=15k comparisons per family |

**Core precision idea**: today the product moves from "pattern that finds a shape" to "rule that asserts a fact". Rules that cannot prove the fact (for example `res.status(500)` followed by `res.send()` on another line, runtime `throw`, startup `console.log`) should stop being `deny` until they have semantic facts or a measured sample. That multiplies perceived trust (less noise) and allows tightening without fear.

---

## 5. UX/UI for users without prior knowledge

Principle: **one decision, plain language, reversible, no separate terminal for the happy path**.

| ID | Change | Where | Detail |
|---|---|---|---|
| U1 | **One start command** | `src/init.ts`, `src/guided.ts`, `src/onboard.ts`, `src/install.ts` | Replace install/setup/enable/preview/approve with `init` (library: `npx pregate init`) that detects the stack, proposes safe advisor defaults, shows 3 lines of what it will do and applies on one "yes". `setup`, `guide`, `pack`, `preset` stay advanced. |
| U2 | **Plain, localized vocabulary** | `src/message.ts`, `src/status.ts`, `src/guided.ts`, `site/` | Replace jargon with outcomes: "rules that block / rules that only advise / not verified"; explain "what just happened?" on each finding; environment language detector (today English only by D23; allow language packs or at least short bilingual messages). |
| U3 | **Simple defaults and confirmation** | `src/guided-terminal.ts:38-67` | "Packs [all] (names or numbers separated by commas...)" -> Enter accepts the recommendation; do not ask "packs/methodologies/layers" except under "Customize". Before accepting show: X rules block, Y advise, Z files covered. |
| U4 | **Frictionless approval** | `src/approval.ts`, `src/approval-command.ts`, `src/pending-review.ts`, `src/harness/*` | Approve with one click/Enter inside the harness in all 6 adapters (today only parent Claude and agy have native `ask`); remove the need to copy `pregate approve <code>` into a terminal for the initial flow; `enable/disable` with native confirmation instead of always denying the agent. |
| U5 | **Show value in the first session** | `src/gate.ts`, `src/status.ts`, `src/report.ts` | First line after each edit: "Pregate reviewed your change: 0 blocks, 2 notices (click/`pregate explain`)". Empty state with one next step; visible "undo" (`pregate disable`, revert baseline). |
| U6 | **Trim the visible surface** | `src/cli.ts:48-100` | `--help` with 7 commands; the rest under `--help --all` / docs; unify duplicate verbs (`init` vs `enable` vs `guide`; `pack add/apply/update`; `preset apply` vs `approve`). |
| U7 | **Actionable errors and abandonment telemetry** | `src/fix.ts`, `src/message.ts`, `docs/guides/` | One next step per error, with a copyable command; measure time to first active contract and to first resolved finding (no personal data). |
| U8 | **Task-oriented documentation** | `README.md`, `site/`, `docs/guides/installation.md` | Cover with "60 seconds", 3 paths (new project, existing repo, team/CI), and a one-line glossary per term; today the README starts with 4 sections and ~70 commands. |

---

## 6. From global install to pinned project (default) + global as bootstrap/opt-in

**Verdict**: yes, it makes sense as **default**, but not as an absolute replacement of global. What should change is not "global -> npm library" in the abstract, but separating **three axes coupled today**:

| Axis | Today | Should be |
|---|---|---|
| Where the binary lives and which version runs | global `~/.local/share/pregate/<v>`; the lock is recompiled with the current engine (`rebased`, `src/contract-diagnostic.ts:189-226`) | **pinned per project**: exact version in `package.json`/lock or verified local file |
| Where hooks are registered | global homes (`~/.claude/settings.json`, `~/.codex/hooks.json`, ...; `src/machine.ts:62-71`) | **in the repo** (`.claude/settings.json`, `.codex/hooks.json`, `.cursor/hooks.json`, `.agents/hooks.json`) pointing to the local wrapper |
| Where the contract lives | `.pregate/preset.json` + lock (already local) | same; the contract was never the problem |

**Current problem**: the engine lives in `~/.local/share/pregate/<version>/`, the launcher in `~/.local/bin/pregate`, hooks in each harness home, and `pregate update` migrates all registered projects. Each version downloads ~55 MB; npm ships only a Node launcher (`bin/pregate.mjs`, `#!/usr/bin/env node` + `spawnSync`) that downloads on the fly (`docs/guides/installation.md:33`). Result: updates coupled across projects/agents, version skew, writes outside the repo and hook displacement. The existing project-local path (`pregate prepare` + `pregate project launcher` + `pregate project hooks`) depends on global cache `<DATA>/<version>` and covers only 4 of 6 harnesses (Claude, Codex, Cursor, agy; `docs/guides/installation.md:208-311`, `src/install.ts:259`).

### Why yes

- **Uncoupled updates**: the version is pinned in the repo (like ESLint, Prettier or TypeScript). Updating = dependency bump in a reviewed PR (`pregate update --project --preview` + regenerate presets/locks), not a machine change that affects 10 projects.
- **Exact reproducibility**: local, CI and teammates run the same version; silent `rebased` becomes a visible warning or actionable rejection ("install/prepare the pinned version").
- **Zero global effects**: a new repo is self-contained; uninstalling removes a dependency. Double global+project registration disappears (today `doctor --verbose` already detects `both`).
- **Faster**: the global shell launcher with its consent scan (measured +16.8 ms per hook) and the npm Node launcher disappear; the repo wrapper calls the local binary directly.
- **Team/cloud/CI**: cloud agents and runners do not depend on the machine having `pregate` installed; the repo carries hooks and version.
- **Base exists**: `project launcher` and `project hooks` exist; this change extends them rather than rewriting.

### Limits and costs

- **Non-Node projects (Python, Go, Rust)**: an npm library forces npm/bun. For those, `init --local` must download the signed file into an ignored repo directory (`.pregate/bin` or lock-hash cache), with checksum, and CI must run the same step. The npm package is the JS/TS vehicle, not the only path.
- **Harness coverage**: project-local hooks today are 4/6; **OpenCode and Grok** are missing. Extend per-project registration or leave those two as an explicit documented global exception.
- **Size**: the compiled binary is ~118 MiB (~55 MB compressed). Publishing per-platform binaries as `optionalDependencies` (esbuild pattern) enables offline install and package-manager deduplication, but each project `node_modules` can weigh more; monorepos/pnpm amortize it.
- **Security**: the agent can edit `package.json`/`node_modules` (not protected like `.pregate/`). This is not the same security boundary as today, so it requires protecting hooks, `package.json` and `.pregate/` with CODEOWNERS/required reviews in CI; failing closed or with a clear error when the pinned binary is missing (`uncertainty: "closed"` already exists); and keeping `check --ratchet --base` in CI with the base version as final truth.
- **Bootstrap for a user without prior knowledge**: without a global binary the first command must be `npx pregate@<v> init` (or a standalone installer). That only works if the one-command flow (U1) exists; otherwise onboarding gets worse.

### Recommended hybrid model

| Layer | What it does | When |
|---|---|---|
| **Project (default)** | Exact version in `devDependencies` (or `init --local` with a verified file for non-Node), local `.pregate/bin` wrapper, hooks committed in the repo, CI uses the same version | Every serious repo, teams, CI, cloud agents |
| **Global (bootstrap/opt-in)** | `npx pregate init` or global installer to start; personal convenience; fallback in repos without a pin | First use, trials, anyone who wants "install once and use everywhere" |
| **CI (boundary)** | `check --ratchet` with the version pinned by the base; rejects loosening the contract | Always; it is the only real guarantee |

Practical rule: **if the repo has `package.json` or a lockfile, the project decides; if not, the project still pins its local binary with checksum; global never registers hooks by default and is never required for a repo to work.**

### Proposed design (compatible with what exists)

1. **Distribution vehicle**: thin JS `pregate` + `@pregate/darwin-arm64`, `@pregate/linux-x64`, ... as `optionalDependencies` (esbuild pattern), no runtime download; `package.json` pins an exact version (`"pregate": "0.0.24"`) and the lockfile reproduces it. For non-Node: `pregate init --local` + `prepare --local` download the signed file to `.pregate/bin` (gitignored) or lock cache, verify SHA-256/signature and record the pin.
2. **Repo hooks, no home**: generalize `pregate project hooks --harness` to all 6 harnesses and remove the `<DATA>/<version>` dependency; the `.pregate/bin/pregate` wrapper resolves `node_modules/.bin/pregate` or the local binary and keeps the fail-closed watchdog (A5/A6). OpenCode and Grok: extend per-project registration; if the harness does not allow it, make an explicit global exception.
3. **Exact version = reproducible contract**: the lock pins the version; `rebased` (`compileHere`) stops being silent norm: warn or reject with an action (`prepare`/`install`). Update = dependency bump in a PR + `pregate update --project --preview`; CI/Action installs the project/base version, not the global one.
4. **Zero global effects by default**: global `setup` becomes an expert/shared mode without double registration; local-first `doctor` stops failing because the global launcher is missing; `migrate --local` detects global install and unregisters that project's global hooks.
5. **Rhythms and runners**: add an importable API (`analyze`, `compile`, `ratchet`) for integrations (CI, editors, LSP, MCP) besides the CLI; an optional resident worker/session avoids paying startup per hook.
6. **Security and honest limits**: hooks + lock + `package.json` protected by CODEOWNERS; CI as boundary; document that hooks are cooperative, not a sandbox.

**Suggested implementation order**:
1. Extend `project launcher/hooks` to resolve the local binary without `<DATA>/<version>` and cover OpenCode/Grok.
2. Publish per-platform binaries as optional packages; `init --local` writes dependency + hooks + wrapper, with standalone `prepare --local` (signed file) for non-Node projects.
3. Require exact version in the lock (no silent `rebased`; actionable error + option `uncertainty: "closed"`).
4. CI/Action templates installing the project/base version.
5. Leave global `setup` as explicit expert mode, without double registration; `migrate --local`.

**Impact**: removes the whole class of "I updated and another project broke" bugs, enables reproducible CI/offline, removes ~17 ms of global launcher, avoids double registration and takes the new user out of the separate terminal.

---

## 7. Rhythms and avoidable blocks

| ID | Change | Evidence | Detail |
|---|---|---|---|
| R1 | **Per-rule and per-project rhythm**: `observe -> advise -> block` | `src/enforcement.ts`, `src/gate.ts:29-50`, `src/loosening.ts` | Each rule starts `shadow`/`advisor`; rises to `enforce` after N clean edits / days / green CI (weekly nudge exists; turn it into an explicit configurable cadence: `rhythm: "fast" | "daily" | "weekly"`). Drops automatically on FP feedback. |
| R2 | **Cost-aware checks**: fast on Pre, cheap and async on Stop/CI | `src/gate.ts`, `src/recorded.ts`, `src/eval` | Pre-edit only `deny` rules applicable to the edited range (already does); heavy architecture/dependencies/fitness move to Stop/CI or `--deferred` mode; never run the same check twice (local passed -> CI does not re-evaluate identical work). |
| R3 | **Remove configuration blocks on the happy path** | `docs/guarantees.md` (What is denied), `src/admission.ts`, `src/pending-review.ts` | `enable`/`disable` and `approve` should not force another terminal: use native harness confirmation (like Claude/agy `ask`) in all 6; allow `pregate init`/`enable` explicitly invoked by the human in `!`/chat with visible consent; the agent cannot self-approve, but the human can with Enter. |
| R4 | **Less dramatic Stop and caps** | `src/message.ts` (`turn-cap`, `file-rule-cap`, `no-progress`, `form-run`), `src/admission.ts` | Turn hard cuts into a summary + next action; do not prevent ending a turn because of an unanswered `ask` (today `ask-unavailable` blocks); make aggressive caps opt-in and show how much remains. |
| R5 | **Controlled noise** | `src/decide.ts`, `src/message.ts` (`PREGATE NOTE`), `src/uncertainty.ts` | Notes only once per session/file (already); group repeated notes; `uncertainty: "closed"` as a per-project option with open default and clear message; close the regex vs JSON gap (`register.ts:56-145`). |
| R6 | **One-click feedback** | `src/feedback.ts`, `src/report.ts`, `src/project-fitness` | On each finding: "This is correct / False positive / Not sure" without leaving the harness; apply immediately (rule quarantine after 3 FP, adjustment suggestion) and feed evidence. |
| R7 | **Team trust modes** | `src/init-presets.ts`, `src/guided.ts`, `src/compile.ts:319-322` | 3 simple profiles: "Only advise" (nothing blocks), "Recommended" (validated rules block, the rest advise), "Strict" (everything validated blocks, CI fails). Today users must understand shadow/advisor/enforce + overrides + fitness bindings, and **`shadow` is not silent**: `compile.ts:319-322` forces `enforce` on every `core/*` rule except in `advisor`, so `guide --enforcement shadow` / legacy `init` still block with core rules (for example `EVA-GEN-*`). Rename or align `shadow` with its promise. |
| R8 | **Migration without a wall** | `src/ratchet.ts`, `src/audit-command.ts` | In an existing repo, automatic baseline (no-new ratchet already exists) and guided "fix the first 5"; do not ask for 645 fitness requirements or layers upfront. |

---

## 8. Roadmap in 3 waves

### Wave 0 — Quick wins (1-3 days, low risk)
- Blocking latency gate in CI and publish p50/p95 per route (S12).
- Launcher: shortcut without glob/grep in the simple case; measure again (partial S1).
- Remove `--inform` in `hook-latency` or adjust budget/optimize until it passes.
- P5: unify the `uncertainty` parser in wrappers (`register.ts`/`windows-command.ts`/`project-claude.ts`).
- P4: do not recommend unmeasured/below-threshold packs as deny in `guide` and `scan` (preview/explicit only); add a test that locks it.
- U6: `--help` with 7 commands (move the rest to `--help --all`) and a README glossary.
- U5: summary line after each edit + empty states with one next step.

### Wave 1 — 10x product (2-4 weeks)
- S3/S4/S5: analysis cache with dependency inputs + incremental parsing + lazy loading; before/after profile in `scripts/bench.ts`.
- S9/S10: `audit --incremental` by default and lazy guide.
- Project-pinned default: per-platform optional packages, `pregate init --local` (JS and non-Node with signed file), repo hooks for all 6 harnesses (extend OpenCode/Grok), remove `<DATA>/<version>` dependency, exact version in lock without silent `rebased`, local-first `doctor`, CI templates with project/base version (section 6, order 1-4).
- U1-U4: one-command flow, plain language, native confirmation in all harnesses.
- P1/P3: fix the 5 top FP rules + per-rule report with mutation recall; human labels in the corpus.
- R1/R7: 3-mode profiles and per-rule cadence (project first, then rule).

### Wave 2 — 100x and scale (4-8 weeks)
- Optional resident daemon/session (S11) + smaller binary without Node (S2) and local worker.
- Global `setup` as explicit expert mode + `migrate --local` (without double registration); CODEOWNERS/CI as boundary and `uncertainty: "closed"` when the pin is missing.
- P2/P7/P8/P9: multi-language/framework corpus, actionable fitness requirements, stable ratchet, extended oracle.
- R3/R4/R6: remove configuration blocks on the happy path, softer Stop, one-click feedback with rule quarantine.
- Importable API + integrations (LSP/editor/CI/MCP) and project-versioned pack distribution (roadmap already proposed in `docs/ROADMAP.md`).

---

## 9. How we will know it worked (dashboard)

| Dimension | Today | Wave 1 target | Wave 2 target |
|---|---|---|---|
| Hook pre p50 (200 lines, second touch) | 71 ms | <= 35 ms | <= 15 ms |
| Hook pre p95 (2,000 lines) | 247 ms | <= 150 ms | <= 80 ms |
| Hook shell p50 | 33 ms | <= 25 ms | <= 12 ms |
| `audit` / `--incremental` | 171 / 66 ms | <= 100 / 40 ms | <= 50 / 20 ms |
| Packs with evidence >=6 labels | 15/49 | 30/49 | 49/49 |
| Packs <70% recommended as deny | 4 | 0 | 0 |
| Measured recall | no | yes (per rule) | yes (4 languages) |
| Onboarding steps to active protection | 5-6 commands + terminal | 1 command + 1 confirmation | 1 command, 0 extra terminal |
| Global writes to use in a repo | yes (setup) | no (pinned project default) | no; global only opt-in |
| Supported project-local hooks | 4/6 harnesses | 6/6 (or explicit global fallback) | 6/6 |
| Exact version in lock (no silent `rebased`) | no | yes (actionable error if missing) | yes |
| Non-Node projects with verified local pin | no | yes (`init --local` + signed file) | yes |
| Denials per session minute (trial) | 17 in 48 sessions, 8 FP | <= 3 FP | 0 FP; <1% denies |

---

## 10. Risks and open decisions

1. **Fail-open vs security**: moving consent into the engine or removing the shell launcher must keep the native watchdog (today the launcher is the only fail-closed path on crash/timeout; A5/A6). A minimal native launcher keeps the guarantee.
2. **Lock compatibility**: pinning a version per project requires deciding whether `rebased` stays as fallback (recommended: visible warning, not silent) and how projects with 0.0.x locks migrate.
3. **Evidence**: lowering FP rules from `deny` can reduce perceived "detection"; compensate with measured recall and more validated rules, without hiding status.
4. **Language**: D23 fixes English; for users without prior knowledge at least a plain mode (and optionally language packs) helps, without breaking text expected by agents/CI.
5. **Multi-harness**: adapters change often (several recent commits for Claude/Codex/Cursor/Grok/agy/OpenCode payloads). Project mode does not remove that cost; a per-version payload contract suite and an "unknown compatible" mode with a note instead of a block help. OpenCode and Grok need project-local registration or an explicit global exception.
6. **Library-mode security**: `package.json`, lockfile, hooks and `node_modules` are writable by the agent (unlike `.pregate/`). Decide whether they join the protected set, trust CODEOWNERS + `check --ratchet --base` in CI, and what the hook does when the pinned binary is missing (recommended: actionable error; `uncertainty: "closed"` for fail-closed). Document that hooks are cooperative, not a sandbox.
7. **Size and non-Node**: ~118 MiB per binary (~55 MB compressed) per platform; in monorepos use deduplication/pnpm and externalize packs; for Python/Go/Rust without npm, `init --local` with a signed file and an equivalent CI step.

---

## Appendix — Cited evidence

- Detailed precision and levers L1-L9: `.orderfield/deliverables/precision/report.md` (residual `.orderfield/deliverables/evidence/`; sha256 `4d424c04bd39dfb9c5b4ada0d93bec45365267fef2d2261c4082e0206970ecff`).
- Measured speed: `.orderfield/deliverables/speed/report.md` (test compiled binary 123 MB; logs archived as field evidence in `.orderfield/deliverables/evidence/`).
- Base documents: `docs/benchmarks/hook-latency.md`, `docs/guides/rule-precision.md`, `docs/ARCHITECTURE.md`, `docs/guarantees.md`, `docs/guides/installation.md`, `docs/features/initialization.md`, `docs/features/guided-project-workflow.md`, `docs/features/project-update.md`, `docs/ROADMAP.md`, `minimization-20261129-user-surface.md`.
