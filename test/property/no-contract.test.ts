import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audit } from "../../src/audit-command.ts";
import { projectUpdate } from "../../src/pack-command.ts";
import { protectionStatus, statusText } from "../../src/status.ts";
import { propertyOptions } from "./generators.ts";

// A command that needs a project contract must name the documented front door, `pregate enable`.
// `pregate init` is the legacy setup path and is not the next step. The property exercises the
// audit, pack-update and status recovery paths in a temporary project with no preset.
const KINDS = ["audit", "pack", "status", "status-verbose"] as const;

test("every no-contract recovery path names pregate enable, not pregate init", async () => {
  const area = mkdtempSync(join(tmpdir(), "pregate-property-nocontract-"));
  try {
    await fc.assert(fc.asyncProperty(fc.constantFrom(...KINDS), async (kind) => {
      const result = kind === "audit" ? await audit(["--repo", area])
        : kind === "pack" ? await projectUpdate(["--preview"], area)
        : { code: 0, text: statusText(protectionStatus(null), kind === "status-verbose") };
      expect(result.text, kind).toContain("pregate enable");
      expect(result.text, kind).not.toContain("pregate init");
    }), propertyOptions);
  } finally {
    rmSync(area, { recursive: true, force: true });
  }
});
