# Engine requests

Evaluation of the gaps found while building this library, current as of the 0.0.21 release. See
[architecture decisions O52–O56, O68–O73](../docs/ARCHITECTURE.md).

## 1. Per-rule shadow

**Implemented.** `preset.enforcement` is the default; an override can set
`enforcement: "enforce"` or `"shadow"` for an active alias or check. Severity stays
independent (`deny`, `ask`, `warn`, `off`). Integrity always enforces and an
integrity shadow override fails compilation. Example:

```json
"overrides": {
  "pstack/PS-COMMENT-001": { "enforcement": "shadow" }
}
```

The reverse works too: a shadow preset can enforce selected rules. Effective
aliases of one check must agree on enforcement, or explicitly resolve the
conflict. The lock records each rule's policy and origin. Hook, Stop, check and
commit share it; reports preserve policy at the time of each finding. Example
presets now use shadow instead of the earlier warn/off workarounds.

## 2. Same dimension, different checks

**Implemented.** Checks and packs declare explicit rule interactions
(`contradicts`, `complements`, `supersedes`). When a preset activates two checks
that contradict each other on overlapping file globs, compilation fails until
`resolve` selects a winner or an override (`paths` / `exclude`) separates their
file scopes (as `packs/presets/framework-app.json` does for
`typescript/named-exports` and `typescript/framework-entries`).

## 3. Pattern checks cannot branch on a param

**Open.** No pack requires runtime pattern templating. A second check with explicit
file scope keeps the matcher deterministic and auditable. Parameterized patterns
need a defined substitution/type-validation contract and new trap fixtures;
adding interpolation without that would widen the language speculatively.

A pattern is fixed text. A policy choice such as "enums are allowed in tests" cannot be a param the pattern reads. The only knobs are `paths`, `exclude`, and the metric params the primitive already has. A second stance needs a second check, which then uses `contradicts` / `exclude` if they share a dimension.

## 4. "File does not contain X"

**Supported with existing primitives.** Use a `program` pattern with `not` and
explicit `files` globs. `typescript/framework-entries` already demonstrates this
with two pass, two fail and one trap fixture. A repo-specific port requirement
must likewise declare which modules are ports. No new engine primitive is needed.

The pattern engine matches nodes. The only way to say a file lacks a form is `kind: program` with `not`, which reports a hit on every file that lacks it. `typescript/framework-entries` does that and stays safe only because its `files` globs are the entry points. A general "this module must export a port" rule would flag the whole repository.

## 5. Counts beyond the four metrics

**Partly implemented.** `file.lines` and `file.publicExports` are metrics, and
`architecture/structure` binds both with a ceiling and `ratchet: "no-increase"`.
`heritage.depth` is the class-`extends` metric, bound there as `warn`.
`file.lines` is max(non-blank non-comment lines, statements), so packing
statements onto one line does not lower it. `file.publicExports` counts distinct
public names, including types and each name in one export clause. Overloads of
one function count once. A destructured `export const { a, b } = value` is still
one name. Imports per file, statements per block, and public fields that are not
methods remain open and stay in the pack backlogs until they have the same traps.

`senior/SR-WIDE-001` still uses `class.publicMethods`.

## 6. Security-audit gaps outside source grammars

**Open.** Found while deriving the [security-audit pack](security-audit/README.md). Each item stays in that pack's [backlog](security-audit/BACKLOG.md) until the engine can express it.

- **Python pattern metavariables.** A Python `pattern` cannot hold `$NAME` because `$` does not parse in the Python grammar (ast-grep substitutes an expando character). Without it a rule cannot require that a compared name is the one assigned from `os.environ` in the same function; `security-audit` SA-COMPARE-001 falls back to naming.
- **YAML grammar.** GitHub Actions risks are exact forms in YAML: a `pull_request_target` trigger that checks out the pull request head, `${{ github.event.* }}` interpolated into a `run:` script, a `uses:` reference not pinned to a commit SHA, and `permissions: write-all`. Pattern grammars are TypeScript, Python, Go and Rust only.
- **Forbidden path present.** Implemented as the language-independent primitive `forbidden-path` (`params.globs`, plus the implicit `exclude`). It reports the reviewed path when that path matches and the file is present. It does not scan the repository on an unrelated edit. `check --all` opens matching paths because they are not source files. The Node pack has not bound it; a committed `.env` or key file remains a candidate there until that pack names the globs and the samples its `exclude` must spare.
- **One-hop alias taint.** Request sinks (redirect, path, SSRF) usually receive a local variable assigned from `req.query`, `req.params` or `req.body` one statement earlier. Matching only the direct expression misses that form; matching every variable flags internal calls. A bounded "assigned from X in the same function" matcher would make these rules precise enough to admit.
- **Go and Rust strings in `credential-literal`.** `src/credential-literal.ts` inspects `string`, `template_string` and `comment` nodes. Go literals are `interpreted_string_literal` and `raw_string_literal`; Rust literals are `string_literal`. Credentials in Go and Rust strings are therefore only found in comments.

## 7. Limits found by the precision sample

**Open.** Found when the maintainer-labeled sample in [rule precision](../docs/guides/rule-precision.md) showed false positives in `redis` and `pstack`. No engine feature was added; each rule was narrowed with the existing vocabulary and the remainder is recorded here.

- **A comment compared with the code after it.** `pstack/PS-COMMENT-001` states "a comment that restates the next line". A rule matches one node by kind, text and position. It cannot take the words of a comment and ask whether the following statement already says them. The rule therefore exempts shapes (markers, JSDoc blocks, URLs, license names, reason words) and reports every other comment, with default severity `warn`. A matcher for word overlap between a comment and its next sibling would need a defined tokenization and its own traps before it could be admitted.
- **The type or origin of a call receiver.** `redis/REDIS-KEY-001` and `redis/REDIS-SCAN-001` need "this receiver is a Redis client". Patterns have no types and no binding flow across statements, so the rules read the receiver's name and the file's imports. A bounded "this name was assigned from a call of X in this file" matcher, the same shape as the one-hop alias request in section 6, would replace the name list.
