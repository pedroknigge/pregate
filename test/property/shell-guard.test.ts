import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { guard, type GuardContext } from "../../src/shell.ts";
import type { HarnessId } from "../../src/types.ts";
import { propertyOptions } from "./generators.ts";

// The shell guard reports a PREGATE_* variable that forges approval as `approval`, never as a
// hook switch or shell-admin. Other PREGATE_* and harness-home variables keep their own cause.
const APPROVAL = [
  "PREGATE_UNATTENDED_APPROVAL",
  "PREGATE_TESTING",
  "PREGATE_TEST_ANSWER",
  "PREGATE_ACCEPT_CONTRACT",
] as const;
const OTHER = [
  "PREGATE_APPROVAL",
  "PREGATE_UNATTENDED",
  "PREGATE_TEST",
  "PREGATE_HOME",
  "PREGATE_STATE",
  "HOME",
  "CODEX_HOME",
  "CI",
] as const;

const context: GuardContext & { machineOnly: boolean; harness: HarnessId } = {
  launcher: null,
  isProtected: () => false,
  inScope: () => false,
  touched: () => false,
  pregateGitHook: () => true,
  machineOnly: false,
  harness: "codex",
};

test("the four approval env vars are approval, never hook-switch or shell-admin", () => {
  const name = fc.oneof(fc.constantFrom(...APPROVAL), fc.constantFrom(...OTHER));
  const command = fc.constantFrom("true", "git status", "npm test");
  fc.assert(fc.property(name, command, (variable, rest) => {
    const cause = guard(`${variable}=1 ${rest}`, "/repo", context);
    if ((APPROVAL as readonly string[]).includes(variable)) expect(cause, variable).toBe("approval");
    else expect(cause, variable).not.toBe("approval");
  }), propertyOptions);
});

// `git config core.hooksPath` is a hook switch only when it sets the key. A literal read
// (`--get`, `--get-all`, `--get-regexp`, `--list`, one-argument get) is allowed. A write denies
// when the installed hook is PREGATE's.
const READS = [
  "git config --get core.hooksPath",
  "git config --get-all core.hooksPath",
  "git config --get-regexp ^core\\.hooksPath$",
  "git config --list",
  "git config -l",
  "git config --show-origin --get core.hooksPath",
  "git -C /repo config --get core.hooksPath",
  "git config core.hooksPath",
];
const WRITES = [
  "git config core.hooksPath /dev/null",
  "git config --global core.hooksPath /dev/null",
  "git config --unset core.hooksPath",
  "git config --unset-all core.hooksPath",
  "git config --add core.hooksPath /dev/null",
  "git config --replace-all core.hooksPath /dev/null",
  "git config core.hooksPath --get",
];

test("read-only git config queries are allowed and writes are shell-admin", () => {
  const command = fc.oneof(
    fc.constantFrom(...READS).map((text) => ({ text, allowed: true })),
    fc.constantFrom(...WRITES).map((text) => ({ text, allowed: false })),
  );
  fc.assert(fc.property(command, ({ text, allowed }) => {
    expect(guard(text, "/repo", context), text).toBe(allowed ? null : "shell-admin");
  }), propertyOptions);
});
