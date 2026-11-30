import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { cliVersion, ON_FAILURE_SINCE } from "../../src/harness/claude.ts";
import { FAIL_CLOSED_SINCE } from "../../src/harness/grok.ts";
import { compareVersions } from "../../src/product.ts";
import { merge, sharedPreFailClosed } from "../../src/register.ts";
import { propertyOptions } from "./generators.ts";

// Claude Code below 2.1.295 ignores onFailure, so a PreToolUse crash or timeout fails open. Doctor
// warns exactly when the parsed CLI version is below the boundary. `versionOf` is private and
// spawns the binary; the property uses the real parser, boundary constant and comparator.
function belowOnFailure(version: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  return major < 2 || (major === 2 && (minor < 1 || (minor === 1 && patch < 295)));
}

test("Claude Code warns iff its version is below 2.1.295", () => {
  expect(ON_FAILURE_SINCE).toBe("2.1.295");
  fc.assert(fc.property(
    fc.integer({ min: 0, max: 4 }),
    fc.integer({ min: 0, max: 5 }),
    fc.integer({ min: 280, max: 310 }),
    (major, minor, patch) => {
      const version = `${major}.${minor}.${patch}`;
      const parsed = cliVersion(`claude ${version} (Claude Code)`);
      expect(parsed).toBe(version);
      if (parsed === null) return;
      const warns = compareVersions(parsed, ON_FAILURE_SINCE) < 0;
      expect(warns, version).toBe(belowOnFailure(version));
    },
  ), propertyOptions);
});

// Grok Build 1.0.71 documents handler failClosed; 1.0.70 ignores the unknown key and stays
// fail-open. Setup writes the field on the shared PreToolUse handler for every version, so a
// version that requires it is closed. The requirement predicate is the version comparison.
function atLeastFailClosed(version: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  return major > 1 || (major === 1 && (minor > 0 || (minor === 0 && patch >= 71)));
}

test("Grok failClosed is required from 1.0.71 and the shared PreToolUse sets it", () => {
  expect(FAIL_CLOSED_SINCE).toBe("1.0.71");
  expect(compareVersions("1.0.70", FAIL_CLOSED_SINCE)).toBeLessThan(0);
  expect(compareVersions("1.0.71", FAIL_CLOSED_SINCE)).toBe(0);
  const data = "/tmp/pregate-property-data";
  const registration = merge(null, "shared", data);
  expect(registration).not.toBeNull();
  expect(sharedPreFailClosed(registration, data)).toBe(true);
  fc.assert(fc.property(
    fc.integer({ min: 0, max: 2 }),
    fc.integer({ min: 0, max: 2 }),
    fc.integer({ min: 60, max: 80 }),
    (major, minor, patch) => {
      const version = `${major}.${minor}.${patch}`;
      const required = compareVersions(version, FAIL_CLOSED_SINCE) >= 0;
      expect(required, version).toBe(atLeastFailClosed(version));
      // The registration carries the field unconditionally; 1.0.70 ignores it.
      expect(sharedPreFailClosed(merge(null, "shared", data), data)).toBe(true);
    },
  ), propertyOptions);
});
