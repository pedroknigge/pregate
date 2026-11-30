# Property tests for `corrections.json`

Run:

```sh
bun run test:property
```

Every property uses `PROPERTY_SEED = 20261130` and `PROPERTY_RUNS = 50` from
`generators.ts`. fast-check shrinks a failure to the smallest generated case and prints the seed;
the fixed seed makes every run reproducible. No property depends on elapsed wall-clock time or
waits on a timer.

| Correction id | Property file | Test title | Unit under test |
| --- | --- | --- | --- |
| `ca-dep-002-next-route` | `architecture.test.ts` | `CA-DEP-002: delivery files may import next/server, core files may not` | real `compile` + `analyze` on the clean-architecture lock |
| `define-route-params-are-resolved` | `next-route.test.ts` | `NEXT-SEGMENT-001: defineRoute and awaited params are resolved; sync reads still deny` | real `analyze` on `nextjs/data/no-sync-segment-params` |
| `driz-raw-bound-parameter` | `drizzle.test.ts` | `DRIZ-RAW-001: a plus inside a sql template parameter is bound; outside it is concatenation` | real `analyze` on `drizzle/queries/no-sql-concat` |
| `pre-budget-starts-at-admission` | `supervisor.test.ts` | `pre budget starts at admission, not at process start` | model of `watch.end = Math.max(watch.end, now + budget)` |
| `hang-after-admission-still-dies` | `supervisor.test.ts` | `a hang after admission is cut one budget after the admission checkpoint` | model of the checkpoint deadline |
| `claude-below-2-1-295-ignores-onfailure` | `harness-versions.test.ts` | `Claude Code warns iff its version is below 2.1.295` | real `cliVersion`, `compareVersions`, `ON_FAILURE_SINCE`; warning predicate modeled |
| `grok-pretooluse-fail-closed` | `harness-versions.test.ts` | `Grok failClosed is required from 1.0.71 and the shared PreToolUse sets it` | real `merge`, `sharedPreFailClosed`, `compareVersions`, `FAIL_CLOSED_SINCE` |
| `timeout-engine-is-dead-before-deny` | `supervisor.test.ts` | `a timed-out engine is dead before the deny returns` | model of kill-then-await-exit ordering |
| `atomic-write-removes-temporary-file` | `atomic-write.test.ts` | `a failed atomic write leaves no temporary file` | real `writeAtomic` with a directory as destination |
| `approval-env-is-not-a-hook-switch` | `shell-guard.test.ts` | `the four approval env vars are approval, never hook-switch or shell-admin` | real `guard` |
| `git-config-read-is-allowed` | `shell-guard.test.ts` | `read-only git config queries are allowed and writes are shell-admin` | real `guard` with a PREGATE-owned git hook |
| `no-contract-next-step-is-enable` | `no-contract.test.ts` | `every no-contract recovery path names pregate enable, not pregate init` | real `audit`, `projectUpdate` (pack), `protectionStatus`/`statusText` |
| `doctor-groups-stale-skills` | `skills.test.ts` | `N missing or stale skill homes produce one summary line` | real `installSkill`, `skillProblems`, `skillProblemSummary` |

## Modeled corrections

- `pre-budget-starts-at-admission`, `hang-after-admission-still-dies`, and
  `timeout-engine-is-dead-before-deny` use models because the real `supervisor.child` spawns a
  process and races a real timer. The models keep the exact ordering: the deadline is extended at
  the checkpoint, a hang is killed one budget later, and the deny is timestamped after the engine
  exits. A wall-clock test would be nondeterministic and would break the 30 s budget.
- `claude-below-2-1-295-ignores-onfailure` models the warning predicate because the warning is
  emitted by the private `versionOf` inside `machine.doctor`, which spawns `claude --version`.
  The version parser, boundary constant, and comparator are the real units.
- `grok-pretooluse-fail-closed` uses the real registration and comparison. The version
  requirement is modeled: setup writes `failClosed` on the shared PreToolUse handler for every
  version, and 1.0.70 ignores the unknown field, so only the requirement is version-dependent.
