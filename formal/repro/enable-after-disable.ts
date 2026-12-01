// Process-level reproduction of the human-boundary caveat noted in formal/README.md.
// Run:
//   bun formal/repro/enable-after-disable.ts
//
// The TLA model treats enableHuman as a human action.  This script shows that,
// after a disable, the CLI accepts `pregate enable --yes` from a non-TTY process
// with PREGATE_UNATTENDED_APPROVAL unset.  It does not run the hook; the hook's
// disabled-scope path returns a notice and allows the command by design.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "pregate-consent-"));
process.chdir(root);
Bun.spawnSync(["git", "init", "-q"], { cwd: root });

process.env.XDG_DATA_HOME = join(root, "data");
process.env.XDG_STATE_HOME = join(root, "state");
delete process.env.PREGATE_UNATTENDED_APPROVAL;

const { init } = await import("../../src/init.ts");
const { disable, enabled, disableScope } = await import("../../src/consent.ts");
const { run } = await import("../../src/cli.ts");

const initialized = await init(["--yes", "--preset", "integrity-only"], {}, root);
console.log(`init: ${initialized.code} enabled=${enabled(root)}`);
disable(root);
console.log(`after human disable: enabled=${enabled(root)} scope=${disableScope(root)}`);

const result = await run(["enable", "--yes"]);
console.log(`run enable --yes: exit=${result} stdinTTY=${process.stdin.isTTY} unattended=${process.env.PREGATE_UNATTENDED_APPROVAL ?? "unset"}`);
console.log(`after enable --yes: enabled=${enabled(root)} scope=${disableScope(root)}`);
