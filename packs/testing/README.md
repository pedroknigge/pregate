# testing rules pack

Optional practice policy, migrated from the pilot builtin core. Select the methodologies explicitly. These checks cover documented syntactic slices; they do not prove all semantic requirements.

`TDD-FOCUS-001` covers TypeScript and JavaScript test runners. Inside a test, hook, or describe callback it allows `test.skip()` and `test.skip(true, reason)` when they sit in an `if` whose condition is a runtime value and not always true. A top-level skip, `if (true)`, and `.only` stay reported. `TDD-SKIP-001` (warn) applies the same clean check-in rule to unconditional pytest/unittest skips in Python and `t.Skip` calls in Go; conditional skips such as `skipif` or `if testing.Short()` pass. `TEST-NOCATCH-001` (warn) flags a `try/catch` inside `test(...)` or `it(...)` whose `catch` holds an assertion and that nothing makes fail when no error is thrown, so tests use `expect(() => ...).toThrow()` or `expect(...).rejects` instead of silently passing when an expected throw does not occur.

`TDD-DEL-001` (ask) reports an edit that lowers the number of assertions in a test file. It compares a file before and after an edit of the agent session, so it runs in the hooks (pre-edit and Stop) and in `pregate check --stdin --path <file>`, and not in pre-commit, a tree check with `pregate check` or CI.

<!-- BEGIN generated reference -->

Generated from the current CLI and source manifests by `bun scripts/docs-reference.ts`. Do not edit this section by hand.

## Exact rule contract

Category: **practice**. Version: `1.2.2`. 4 distinct check IDs.

Methodologies: `testing/tdd` (preview).

Run `pregate pack show --library testing --json` for every rule's severity, defaults, provenance, repair guidance and limits. The reviewed preset determines effective policy; these defaults are not a claim of complete framework compliance.
<!-- END generated reference -->
