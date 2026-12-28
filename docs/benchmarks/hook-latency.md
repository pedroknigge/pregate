# Hook latency

`scripts/bench.ts` times the compiled binary behind the registered Pre hook. CI runs that command on `ubuntu-latest`, `macos-latest`, and `windows-latest` for four TypeScript routes: 200 lines and 2,000 lines, first touch and second touch. Each job takes 25 samples and repeats that three times. The `ubuntu-latest` job is named `bench`; it blocks a merge through the required check `test`.

Linux and Windows keep the median of the three p95 values and compare it with the committed baseline below. macOS interleaves those samples with v0.0.12 built in the same job and compares each route's p95 with that reference. The limits are in the gate section below.

The 150 ms p95 budget belongs to the reference machine in the [architecture notes](../ARCHITECTURE.md): macOS arm64, M5 Pro, 18 cores. CI passes `--inform`, so a runner that misses 150 ms does not fail for that miss. Hardware, file size, and the contract change the number. A passing job is not a promise that every machine meets 150 ms.

See the [benchmark script](../../scripts/bench.ts), the [gate](../../scripts/latency-gate.ts), and the [precision notes](../guides/rule-precision.md).

<!-- BEGIN generated reference -->

Generated from the current CLI and source manifests by `bun scripts/docs-reference.ts`. Do not edit this section by hand.

## Committed baselines

These p95 milliseconds are the absolute gate in `bench/latency-baseline.json` for Linux and Windows. CI fails one of those routes when the new median p95 is above 1.55 times that platform's baseline. The macOS merge gate does not use the darwin rows. It fails when a route's p95 is above 1.31 times v0.0.12 measured on the same runner, and it fails if that reference cannot be measured.

| Platform | Architecture | Runner | Route | Baseline p95 ms |
| --- | --- | --- | --- | ---: |
| `darwin` | `arm64` | `macos-latest` | 200 lines, first touch | 145.5 |
| `darwin` | `arm64` | `macos-latest` | 200 lines, second touch | 137.3 |
| `darwin` | `arm64` | `macos-latest` | 2,000 lines, first touch | 263.0 |
| `darwin` | `arm64` | `macos-latest` | 2,000 lines, second touch | 264.4 |
| `linux` | `x64` | `ubuntu-latest` | 200 lines, first touch | 127.8 |
| `linux` | `x64` | `ubuntu-latest` | 200 lines, second touch | 118.4 |
| `linux` | `x64` | `ubuntu-latest` | 2,000 lines, first touch | 252.9 |
| `linux` | `x64` | `ubuntu-latest` | 2,000 lines, second touch | 241.5 |
| `win32` | `x64` | `windows-latest` | 200 lines, first touch | 811.8 |
| `win32` | `x64` | `windows-latest` | 200 lines, second touch | 801.6 |
| `win32` | `x64` | `windows-latest` | 2,000 lines, first touch | 948.8 |
| `win32` | `x64` | `windows-latest` | 2,000 lines, second touch | 928.4 |

<!-- END generated reference -->

## Codex hook routes

Run `bun scripts/bench.ts --harness codex --runs 25 --inform` to measure
Codex's generated launcher command and native hook payloads. It covers Bash,
200/2,000-line patches at first and second session contact, an explicitly cold
compiled-lock cache, a two-file atomic patch, two Code Mode calls sharing an
`exec` id, and a syntax denial. Every sample checks its expected verdict; a
broken gate cannot produce a successful timing. Payloads are replayed through
the compiled binary, rather than sent by a model during the measurement.

The default benchmark remains Claude Code. The existing `--gate` baselines do
not certify Codex, so Codex rejects that option until a separate measured
baseline exists. JSON output identifies the harness, OS, architecture, sample
count and route percentiles. Timings collected while other work runs are
observations, not an isolated performance comparison or a claim of a speedup.

One local observation on 2026-11-11 used macOS arm64, Apple M5 Pro (18 CPUs),
Bun 1.4.4, 25 samples per route and one repeat while other verification ran.
The shell p50/p95 was 60.9/202.8 ms; a warm 200-line second touch was
113.3/212.5 ms; the two-file patch was 151.8/314.8 ms; and the second Code Mode
call was 122.0/195.9 ms. These values exceed the reference target in that run.
They are an initial observation, not a new gate baseline or an isolated
before/after performance result.

## One hosted run

[CI run 42265778062](https://github.com/pedroknigge/pregate/actions/runs/42265778062), commit `e2d42353`, 6 November 2026. These are compiled Pre-hook measurements on TypeScript fixtures, not whole-project audit times. Values are the median p95 across three repeats of 25 samples per route, in milliseconds.

| Hosted runner | 200 lines, first touch | 200 lines, second touch | 2,000 lines, first touch | 2,000 lines, second touch |
| --- | ---: | ---: | ---: | ---: |
| Linux x64 | 107.1 | 96.9 | 199.8 | 197.2 |
| macOS arm64 | 167.0 | 163.3 | 301.1 | 301.8 |
| Windows x64 | 836.0 | 838.6 | 1,046.4 | 1,001.6 |

On this run the Windows medians were about 836 ms to 1,046 ms for a measured edit. That describes this hosted runner, not a budget for every Windows PC. These medians are not the committed baselines above. The baselines are the median of an earlier sample of hosted runs, and the gate compares a new run with those baselines.
