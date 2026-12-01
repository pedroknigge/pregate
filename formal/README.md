# Formal models: approval, consent, lock, path scope, ratchet

This directory holds three bounded checks of PREGATE's implicit state
machines. They model the code at `HEAD f588aa16` (`next/0.0.23`).
None is an unbounded proof of the TypeScript implementation.

- `tla/Approval.tla` — the approval, consent, lock and engine-pin state machine.
- `alloy/Scope.als` — the structural path-scope and layer model.
- `python/scope_model.py` — an exhaustive finite model of the string-level
  scope, layer, exclusion and ratchet rules.
- `repro/` — direct reproductions of the two code-level findings.

## Result at a glance

| Model | Bound | Result |
| --- | --- | --- |
| TLA+ `Approval` | 2 presets, 2 engine pins, at most 2 applications | **No error.** 247,513 states generated, 25,976 distinct, depth 18. |
| Alloy `Scope` | `for 3` on `File`, `Layer`, `Glob` | **No counterexample** for the five structural assertions. Witness `SAT`. |
| Python `scope_model.py` | 3 files, 3 layers, 2 layer globs, 2 import edges | All seven checks pass after the `dropsLayer()` fix. The pre-fix model found `ExclusionKeepsLayerCoverage` (837); that trace is the regression test in `test/scope.test.ts`. |

### Findings

1. **Scope finding (real, bounded counterexample; fixed).** `dropsLayer()` did
   not protect a layer whose glob starts with a wildcard. With layer glob
   `**/domain/**`, a generated `src/domain` directory was proposed as
   `src/domain/**`; that exclusion made `src/domain/a.ts` out of scope even
   though `layerOf()` assigned it to the `domain` layer. The rooted control
   `src/domain/**` blocks the same proposal. `src/scope.ts` now treats a glob
   with no literal prefix as overlapping every folder; `test/scope.test.ts`
   is the regression test. Re-run `formal/repro/scope-finding.ts` and
   `python3 formal/python/scope_model.py` to see the fixed result. The pre-fix
   logs remain in `evidence/formal/`.
2. **Consent caveat (process level, not a TLC counterexample).** After
   `pregate disable`, a non-TTY process can run `pregate enable --yes` and
   re-enable consent. The TLA model treats `enableHuman` as a human action.
   The hook allows the command in a disabled scope by design
   (`docs/guarantees.md`, "Consent removed during a session"). This is a limit
   of the human boundary, not of the six state-machine invariants. See
   `evidence/formal/consent-repro.txt`.

## Reproduce

```sh
# Java and tools
java -version
mkdir -p formal/tools
curl -fsSL -o formal/tools/tla2tools.jar \
  https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
curl -fsSL -o formal/tools/alloy.jar \
  https://github.com/AlloyTools/org.alloytools.alloy/releases/download/v6.2.0/org.alloytools.alloy.dist.jar

# TLA+
java -cp formal/tools/tla2tools.jar tlc2.TLC \
  -config formal/tla/Approval.cfg -metadir formal/.tlc -workers 1 \
  formal/tla/Approval.tla

# Alloy (one command per assertion; -c selects the command)
for c in ExcludedWins ProtectedPathNotWritable ImportEdgeAllowed CompleteCoverage NoLayerLeak; do
  java -jar formal/tools/alloy.jar exec -t text -o "formal/alloy/out-$c" -f -c "$c" formal/alloy/Scope.als
done
java -jar formal/tools/alloy.jar exec -t text -o formal/alloy/out-witness -f -c 'run$1' formal/alloy/Scope.als

# Python exhaustive model
python3 formal/python/scope_model.py

# Direct code reproductions
bun formal/repro/scope-finding.ts
bun formal/repro/enable-after-disable.ts
```

The jars are ignored by `formal/.gitignore`; evidence is ignored by the
repository's `evidence/` rule.

## TLA+: approval and consent

`formal/tla/Approval.tla` models:

- `preset`: the current contract content, abstracted to `strong` or `weak`.
- `lock`: the applied lock pair `<preset, engine>`. The lock's first component
  is checked against the preset.
- `consent`: `inactive` or `active`.
- `disabled`: `none`, `worktree` or `project`.
- `pending`: one proposal, or none. A proposal carries preset, engine,
  activation intent and digest.
- `approved`: the digest the human confirmed.
- `applied` / `appliedLog`: the digests already applied, in order.
- `everApproved`: history, used by `AppliedImpliesApproved`.
- `enginePin`: the engine the launcher runs.
- `consentSource`: `none` or `human`; it records who owns active consent.

Actions: `Propose(p)`, `Approve(d)`, `Apply(d)`, `EnableHuman`,
`DisableHuman`, `DisableProject`, `UpdateEngine(e)`.

### Invariants and the code that enforces them

| Invariant | Model meaning | Code and test |
| --- | --- | --- |
| `AppliedImpliesApproved` | `applied ⊆ everApproved`: every applied digest was confirmed. | `src/approval-command.ts:43-63` binds the confirmation to `sha256(JSON.stringify(proposal))` and calls `applyReviewedProposal` only after `approve()`. `src/approval-command.ts:218-231` re-reads the proposal and refuses a changed digest. `src/pending-review.ts:22-25` checks the preset/user-file baseline. |
| `ConsentOnlyByHuman` | `consent = "active" => consentSource = "human"`. | `src/approval.ts:139-165`: a bare confirmation needs a TTY (`process.stdin.isTTY`), a bound code, the unattended opt-in or the test hook. `src/cli.ts:146-150` routes `enable`/`disable`/`disableProject`. `src/consent.ts:180-187` makes a disable win over an older enable. Test: `test/project-setup-api.test.ts:237`. |
| `LockMatchesAppliedPreset` | `lock[1] = preset`: the applied lock belongs to the applied preset. | `src/approval-command.ts:113-117` writes the reviewed preset writes and then `writeAtomic(LOCK, checked.text)`. `src/compile.ts:47` records `presetHash`. `src/contract-diagnostic.ts:121` rejects a lock whose `presetHash` differs from the preset. |
| `NoLooseningWithoutApproval` | A weakening step has an approval for its exact digest. | `src/loosening.ts:27-48` builds the weakening diff and digest; `src/loosening.ts:60-68` records the approved lock. `src/approval-command.ts:53-57` passes the warning to the human confirmation. CI accepts a loosening only with `PREGATE_ACCEPT_CONTRACT` (`src/loosening.ts:50-52`). Test: `test/e2e.test.ts:620`, `test/agent-proposals.test.ts:83`. |
| `NoReplay` | A digest appears at most once in `appliedLog`. | `src/approval-command.ts:120` discards the proposal after apply. `src/approval.ts:214-228` removes the pending file after the approved writes match. `src/proposal.ts:59-67` expires a review after 24 h. Test: `test/project-setup-api.test.ts:193` (replaced, expired, changed source). |
| `DisabledNoApply` | `disabled ≠ none => consent = inactive`: a disabled scope is not also active. An explicitly activating review clears the disable before consent becomes active. | `src/consent.ts:180-187` returns false when a worktree or project record is disabled. `src/approval-command.ts:119` calls `enable(root)` only when the reviewed proposal carries activation. `src/consent.ts:238-267` writes the enable/disable records. Test: `test/project-setup-api.test.ts:237`, `test/guided.test.ts:364`. |

`DisabledNoApply` is about activation, not about writing contract bytes. The
literal reading "disabled means no apply at all" is false by design: the docs
list `pregate approve --yes` among the commands a disabled scope allows, and
`test/project-setup-api.test.ts:237` applies an update while disabled. The
design's invariant is that a disabled scope does not become consent-active
without an explicitly activating review. `apply` with `activate=false` leaves
`disabled` and `consent` unchanged; `apply` with `activate=true` is the
reviewed activation and clears the disable, as `enable(root)` does.

#### Code excerpts

```ts
// src/approval-command.ts:218-223 — the digest must still name the pending review.
if (sha256(JSON.stringify(proposal)) !== digest) return { code: 1, text: digestMismatch(root) };
...
if (sha256(JSON.stringify(readProposal(root))) !== digest)
  return { code: 1, text: "Pending contract changed or expired during approval; nothing applied." };
```

```ts
// src/approval.ts:141, 157-158 — a bare confirmation needs a terminal.
const confirmed = yes && (bound || unattendedApproval() || !terminalOnly);
...
if (!process.stdin.isTTY) return false;
```

```ts
// src/approval-command.ts:113-117 — the reviewed preset and its compiled lock land together.
for (const w of proposal.writes) { ... writeAtomic(w.path, w.after); }
writeAtomic(join(root, LOCK), checked.text);
```

```ts
// src/loosening.ts:35-36 — a weaker change is named before the confirmation.
const diff = reviewDiff(baseText, head.lock, bundledBetween(base.presetText, head.presetText));
if (!diff.warning && opened.length === 0) return null;
```

```ts
// src/approval-command.ts:120 — the proposal is consumed after the write.
discardProposal(root);
// src/approval.ts:221-224 — the recorded path writes the lock and removes its pending file.
writeAtomic(join(root, ".pregate/pregate.lock.json"), pending.lockText);
...
rmSync(file);
```

```ts
// src/approval-command.ts:119 — only a reviewed activation calls enable().
if (options.activate) enable(root);
// src/consent.ts:184-186 — a disable wins over an older enable.
if (flags.worktree || flags.project) return false;
return flags.enabled;
```

### Bound and result

`Approval.cfg` sets:

```tla
Presets = {"strong", "weak"}
Engines = {"e0", "e1"}
MaxApplied = 2
```

TLC output (`evidence/formal/tla.txt`):

```text
Model checking completed. No error has been found.
247513 states generated, 25976 distinct states found, 0 states left on queue.
The depth of the complete state graph search is 18.
```

The state bound is small and finite. `MaxApplied = 2` limits the application
history; two presets and two engine pins cover the interesting transitions.
The model does not prove anything for larger histories or larger constants.

### Negative control

`evidence/formal/ApprovalBroken.tla` is a copy with the `d \notin applied`
guard removed from `Apply`. TLC then finds `NoReplay` violated in a 7-state
trace: propose, approve, apply, propose the same digest, approve, apply again.
This is a mutation test, not a result about the shipped model. It shows that
`NoReplay` is not vacuous. Output:
`evidence/formal/tla-negative-control.txt`.

### Assumptions and limits

- `approve(d)` models the human confirmation inside `pregate approve`. The
  code's human boundary is not cryptographic: `docs/guarantees.md` says an
  agent can run a literal `pregate approve --yes` with a digest, and the log
  records `via: "yes"`. The TLA result is about the state machine after that
  confirmation, not about who typed it.
- `apply(d)` models the write that follows the confirmation in the same
  command, or `finishContract()` for a recorded approval. The model checks
  the write against the approved digest.
- The model does not cover concurrent `pregate approve` processes. The code's
  proposal-file read/validate/write is not locked across processes; the model
  treats `apply` as atomic. `NoReplay` is proved for the sequential state
  machine, not for a race between two approval processes.
- `applied` abstracts `discardProposal` plus the exact-proposal digest. A fresh
  proposal with the same preset has a new timestamp and a new digest in the
  code; the model's digest is `<preset, activate>`, so it forbids re-applying
  the same pair. This shrinks the state space; it does not weaken the replay
  guard for one approval.
- A new proposal replaces the old one and drops the old approval. The model
  uses a digest of `<preset, activate>`; the real digest includes the whole
  proposal JSON, including its timestamp. The abstraction is conservative for
  the properties checked.
- The CI channel `PREGATE_ACCEPT_CONTRACT` is outside this model. It is a
  separate trusted environment variable; the local machine does not read it
  for `pregate approve`.
- The process-level `enable --yes` caveat in the Findings section is outside
  the model. The model's `EnableHuman` is the human command; the code allows a
  non-TTY enable in a disabled scope.

## Alloy: structural scope and layers

`formal/alloy/Scope.als` models:

- `File`, `Layer` (with `mayImport`), `Glob` (matches a set of files and names
  one layer), `Project` (include, exclude, layers, globs, imports, protected,
  requests).
- `inScope = include - exclude`.
- `layerOf`: the most specific matching glob; `util/ordering[Glob]` breaks a
  tie. A file that matches no glob has no layer.
- `restricted`: a layer whose `mayImport` is not every layer (the model's
  finite form of `"*"`).
- `disallowedEdges`: the edges `checkImports()` would report.
- `writable = (File - protected) + requests`: the `REQUESTS` exception.

`fact WellFormed` requires at least one file, layer, glob, include, protected
path, request and import; all globs belong to declared layers; all
`mayImport` targets are declared; requests are protected; and every actual
import obeys the layer policy. The code breaks a specificity tie by layer key
order; the Alloy model uses a total glob order. This is an abstraction; the
structural assertions do not depend on which tied glob wins.

### Assertions and the code

| Assertion | Model meaning | Code and test |
| --- | --- | --- |
| `ExcludedWins` | No excluded file is in scope. | `src/paths.ts:174-177`: `inScope` is include **and not** exclude. Test: `test/scope.test.ts:147`. |
| `ProtectedPathNotWritable` | A protected file outside `.pregate/requests` is not writable. | `src/paths.ts:47` defines `REQUESTS`; `src/paths.ts:104-112` adds `**/.pregate` and its tree to `protectedGlobs`; `src/paths.ts:165-168` matches them; `src/recorded.ts:483-484` checks `REQUESTS` before `protects`. |
| `ImportEdgeAllowed` | An actual import in a restricted source layer reaches only the same layer or a declared target. | `src/evaluate.ts:308-355` resolves imports and reports `layer-edge`; `src/evaluate.ts:357-360` is `allowed`: target layer not null, same layer or in `mayImport`. `src/paths.ts:216-229` is `layerOf`. |
| `CompleteCoverage` | Every file is exactly one of in scope, excluded, or outside include. | `src/onboard.ts:59-65` computes `covered`, `outside` and `excluded` with those three definitions. Test: `test/onboard.test.ts:177-190`. |
| `NoLayerLeak` (structural) | A file gets at most one layer, and every assigned layer is backed by a glob of that layer. | `src/paths.ts:216-229` picks the most specific glob; `src/paths.ts:203-214` defines specificity. Test: `test/agent-proposals.test.ts:83` (an overlapping new layer warns). |
| `NoLayerLeak` (concrete, exclusion) | An exclusion the scanner proposes must not hide a file assigned to a layer. | `src/scope.ts:44-56` calls `dropsLayer` before proposing; `src/scope.ts:143-156` is the guard; `src/exclude-scan.ts:33-43` stages the proposal. Test `test/scope.test.ts:105` covers only the rooted glob. **Fails for wildcard-first globs**; see the finding below. |

#### Code excerpts

```ts
// src/paths.ts:174-177 — exclude wins over include.
return lock.scope.include.some((glob) => matches(glob, rel))
  && !lock.scope.exclude.some((glob) => matches(glob, rel));
```

```ts
// src/recorded.ts:483-484 — the request channel is checked before protected paths.
if (rel !== null && !deleted && matches(REQUESTS, rel)) return request(call, r);
if (protects(abs, globsOf(sid, root, loaded))) return settle(call, PROTECTED);
```

```ts
// src/evaluate.ts:357-360 — same layer or a declared mayImport target only.
function allowed(lock: Lock, from: string, rel: string): boolean {
  const to = layerOf(lock, rel);
  return to !== null && (to === from || lock.layers[from]!.mayImport.includes(to));
}
```

```ts
// src/onboard.ts:61-64 — three disjoint scope labels.
const covered = paths.filter(path => inScope({ scope: effective } as Lock, path));
const outside = paths.filter(path => !(scope?.include ?? ["**"]).some(glob => matches(glob, path)));
const excluded = paths.filter(path => effective.include.some(glob => matches(glob, path))
  && effective.exclude.some(glob => matches(glob, path)));
```

```ts
// src/contract.ts:175-190 — a layer may grow, but a new glob cannot overlap another old layer.
const kept = Object.entries(before).every(([name, layer]) => after[name] !== undefined
  && after[name]!.kind === layer.kind
  && equal(after[name]!.mayImport, layer.mayImport) && grows(layer.paths, after[name]!.paths));
return kept && Object.entries(after).every(([name, layer]) => layer.paths
  .filter((glob) => !(before[name]?.paths ?? []).includes(glob))
  .every((glob) => Object.entries(before).every(([other, o]) => other === name
    || o.paths.every((g) => !mayOverlap(g, glob)))));
```

### Bound and result

Each check uses `for 3`: at most three `File`, `Layer` and `Glob` atoms.
`evidence/formal/scope-alloy.txt`:

```text
00. check ExcludedWins             0       UNSAT
00. check ProtectedPathNotWritable     0       UNSAT
00. check ImportEdgeAllowed        0       UNSAT
00. check CompleteCoverage         0       UNSAT
00. check NoLayerLeak              0       UNSAT
00. run   run$1                    0       1/1     SAT
```

In Alloy, `check` searches for a counterexample; `UNSAT` means no
counterexample in the bound. The `run` witness is `SAT`, so the model is not
vacuously empty.

`ImportEdgeAllowed` is also a consequence of `WellFormed`; the separate check
makes the obligation explicit. The model does not search for a repository that
violates the policy, because that is a property of the repository, not of the
checker.

This is a bounded consistency check of the encoded rules. It does not prove
that every repository's imports obey the policy, nor that the TypeScript
implementation matches the model. The Python model checks the string-level
rules directly.

## Python: exhaustive string-level scope, exclusion and ratchet

`formal/python/scope_model.py` mirrors the small decidable parts of
`src/paths.ts`, `src/evaluate.ts`, `src/scope.ts`, `src/onboard.ts` and
`src/contract.ts`. It enumerates:

- 3 files, 3 layers, 2 layer globs (from a six-pattern pool), 2 import edges.
- All include/exclude subsets (`2^3 * 2^3 = 64`).
- All `mayImport` subsets for three layers, for the import check
  (`7,464,960` edge-pair configurations).
- All safe-widening before/after layer maps for the ratchet check (`930`).
- All scanner directory classifications for the exclusion check (`2,592`).

Output (`evidence/formal/scope.txt`):

```text
ExcludedWins: ok; 64 configurations checked
ProtectedPathNotWritable: ok; 3 configurations checked
ImportEdgeAllowed: ok; 7464960 configurations checked
CompleteCoverage: ok; 64 configurations checked
NoLayerLeak: ok; 324 configurations checked
RatchetNoMove: ok; 930 configurations checked
ExclusionKeepsLayerCoverage: FAIL (837); 2592 configurations checked

COUNTEREXAMPLE ExclusionKeepsLayerCoverage
  files: ['src/domain/a.ts', 'src/domain/b.ts', 'lib/c.ts']
  layers: domain paths=['**/domain/**'] mayImport=[]; lib paths=[] mayImport=[]; main paths=[] mayImport=[]
  directory facts: src=source, src/domain=generated, lib=source
  scanner proposed: src/domain/** (generated output)
  hidden layer file: src/domain/a.ts layer=domain inScope=False
  hidden layer file: src/domain/b.ts layer=domain inScope=False

RESULT: counterexample found
```

`RatchetNoMove` mirrors `src/contract.ts:175-190`: a change classified as
`layersGrow` may add coverage to an unlayered file, but may not move a file
out of an existing layer. The 930 safe-widening pairs tested here did not
move a file.

## Finding: wildcard-first layer glob defeats the exclusion guard

The trace above is produced by the real code, not only by the Python model.
`formal/repro/scope-finding.ts` calls `detectExclusions()` and then
`inScope()`/`layerOf()` from `src/`. Output
(`evidence/formal/scope-repro.txt`):

```text
wildcard-first layer glob: [{"path":"src/domain","glob":"src/domain/**","reason":"generated output","evidence":"contains 1 file with a @generated header"}]
src/domain/a.ts: layer=domain inScope=false
src/domain/b.ts: layer=domain inScope=false
lib/c.ts: layer=lib inScope=true
rooted layer glob: []
bare ** layer glob: [{"path":"src/domain","glob":"src/domain/**","reason":"generated output","evidence":"contains 1 file with a @generated header"}]
```

### Cause

`src/scope.ts:143-156`:

```ts
function dropsLayer(dir: string, globs: string[]): boolean {
  for (const glob of globs) {
    const head = literalHead(glob);
    if (head === "") continue;
    if (dir === head || dir.startsWith(`${head}/`) || head.startsWith(`${dir}/`)) return true;
  }
  return false;
}

function literalHead(glob: string): string {
  const parts = glob.split("/");
  const wild = parts.findIndex((part) => /[*?[{]/.test(part));
  return (wild < 0 ? parts : parts.slice(0, wild)).filter((part) => part !== "" && part !== "**").join("/");
}
```

For `**/domain/**`, the first segment is a wildcard, so `wild === 0` and
`literalHead` returns `""`. `dropsLayer` skips the glob. The scanner then
classifies `src/domain` as generated and proposes `src/domain/**`
(`src/scope.ts:44-56`, `src/exclude-scan.ts:33-43`). `inScope` is false for
`src/domain/a.ts` (`src/paths.ts:174-177`), while `layerOf` is `domain`
(`src/paths.ts:216-229`). The layer loses the file.

The rooted control `src/domain/**` has `literalHead === "src/domain"`, so
`dropsLayer("src/domain", ...)` returns true and no candidate is proposed.
The existing test `test/scope.test.ts:105` covers only the rooted form. A bare
`**` layer glob has the same problem: it matches every file, yet `literalHead`
returns `""`, so every exclusion is allowed. `src/scope.ts:143-156` skips it
as "naming no folder".

### Why it matters

The exclusion is proposed with a review that warns "Changes scope; review for
weaker coverage" (`src/contract.ts:166-167`), so it is not silent. But the
scanner's own guard is supposed to keep gated layer source out of the
proposal, and the warning does not name the layer file that disappears. The
gap needs both a wildcard-first layer glob and a directory the scanner
classifies as generated, vendored, ignored, or a fixture. It is narrow, but it
is a real hole in the guard.

### Fix direction (not applied)

`dropsLayer` should treat a wildcard-first layer glob as overlapping every
directory, or use the same conservative prefix test as `mayOverlap`:

```ts
if (head === "") return true;   // any wildcard-first glob can match under any directory
// or, more precise:
if (head === "" && mayOverlap(`${dir}/**`, glob)) return true;
```

`mayOverlap` is currently private in `src/contract.ts:182-187`; moving it to a
shared path module would avoid a second copy. Add a regression test with
`layerGlobs: ["**/domain/**"]`, a generated `src/domain`, and an expectation
that no candidate is proposed. The leader owns `src/` and the tests; this
document does not change them.

## Finding: the human boundary after disable

`formal/repro/enable-after-disable.ts` is a non-TTY process. Output
(`evidence/formal/consent-repro.txt`):

```text
init: 0 enabled=true
after human disable: enabled=false scope=worktree
run enable --yes: exit=0 stdinTTY=undefined unattended=unset
after enable --yes: enabled=true scope=null
```

The code path is `src/cli.ts:146-150`: after a disable, `pregate enable --yes`
reaches `approve(..., yes=true, ..., terminalOnly=false)`, which returns true
without a terminal (`src/approval.ts:139-150`). The hook allows the command in
a disabled scope: `src/gate.ts:162` returns the disabled notice before
`commandGuarded`, and `docs/guarantees.md` says pre-command blocks nothing
there, including `pregate enable`.

This is not a TLC counterexample: the TLA model's `EnableHuman` assumes a
human. It is a limit of the process-level human boundary. The docs say the
human runs `enable` to turn protection back on; the code does not enforce that
who-vs-what distinction in the disabled scope. A fix would make `enable`
terminal-only even when disabled, or keep a minimal denial for `enable` in the
hook. This document does not change the behavior.

## What is not proved

- No unbounded proof of the TypeScript implementation.
- No concurrency proof for two approval processes.
- No proof that the CLI cannot be driven by an agent: `pregate approve --yes`
  and, after disable, `pregate enable --yes` are process-level paths outside
  the TLA actor model.
- No glob-engine equivalence proof: the Python model implements the small
  glob subset used by its bound; Bun.Glob has more syntax.
- No claim that every repository's imports obey `mayImport`; the Alloy model
  assumes a well-formed project and checks the encoded rules.

## Evidence

| File | Content |
| --- | --- |
| `evidence/formal/tla.txt` | Exact TLC run of `Approval.tla`: no error, 247,513 generated / 25,976 distinct. |
| `evidence/formal/tla-negative-control.txt` | TLC run of the mutated spec with the `NoReplay` guard removed; 7-state counterexample. |
| `evidence/formal/scope-alloy.txt` | Five Alloy `check` results (`UNSAT`) and the `run` witness (`SAT`). |
| `evidence/formal/scope.txt` | Python exhaustive model: five assertions pass, one exclusion counterexample. |
| `evidence/formal/scope-repro.txt` | Real `src/scope.ts` + `src/paths.ts` reproduction of the finding. |
| `evidence/formal/consent-repro.txt` | Real CLI reproduction of `enable --yes` after disable. |
| `evidence/formal/environment.txt` | `java -version`, Alloy 6.2.0, Python 3.11.15, jar SHA-256. |
