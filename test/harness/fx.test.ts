import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildChannel, decode, encode, hookList, VERIFIED } from "../../src/harness/fx.ts";
import { enabledWire } from "../../src/harness/wire.ts";
import type { Decision } from "../../src/types.ts";
import { contract, ENV } from "./contract.ts";

const dir = join(import.meta.dir, "../payloads/fx");
const raw = (file: string): string => readFileSync(join(dir, file), "utf8");
const session = { id: "fx-session", harness: "fx" as const, agentId: null, turnId: null, interactive: false };

test("fx VERIFIED is the stable release whose hook sources were read", () => {
  expect(VERIFIED).toBe("0.0.21");
});

test("fx status names the build channel", () => {
  expect(buildChannel("[status] build_channel=stable\n")).toBe("stable");
  expect(buildChannel("[status] build_channel=dev\n")).toBe("dev");
  expect(buildChannel("fx 0.0.21\n")).toBeNull();
  expect(buildChannel('{"build_channel":"dev"}')).toBe("dev");
});

test("fx hook list names waiting and running hooks", () => {
  expect(hookList('{"kind":"hook_list","enabled":true,"hooks":[{"status":"waiting"}]}')).toEqual({ enabled: true, waiting: 1, running: 0 });
  expect(hookList('{"kind":"hook_list","enabled":false,"hooks":[]}')).toEqual({ enabled: false, waiting: 0, running: 0 });
  expect(hookList("not json")).toBeNull();
});

contract("fx", dir, {
  "pre-write.json": {
    event: "pre",
    out: { kind: "pre-edit", changes: [{ session, callId: "fx-write", tool: "write_file", path: "/home/user/project/src/a.ts", edit: { form: "full", content: "export {};\n" }, from: null }] },
  },
  "pre-edit.json": {
    event: "pre",
    out: { kind: "pre-edit", changes: [{ session: { ...session, turnId: "1" }, callId: "fx-edit", tool: "edit_file", path: "/home/user/project/src/a.ts", edit: { form: "oldnew", old: "a", neu: "b", all: false, lines: null }, from: null }] },
  },
  "pre-shell.json": {
    event: "pre",
    out: { kind: "pre-command", command: { session, callId: "fx-shell", tool: "shell", command: "git status", cwd: "/home/user/project" } },
  },
  "session-start.json": { event: "session-start", out: { kind: "session-start", session, cwd: "/home/user/project" } },
  "stop.json": { event: "stop", out: { kind: "stop", session, cwd: "/home/user/project", reentry: false } },
});

const decision = (over: Partial<Decision>): Decision => ({
  verdict: "none", halt: false, cause: null, violations: [], warnings: [], attempt: 0, compact: "", full: "",
  fix: null, notice: null, lockHash: null, shadowed: false, ...over,
});

test("fx deny is permissionDecision deny, stderr, and exit 2; allow is empty stdout", () => {
  const deny = encode("pre-edit", enabledWire(decision({ verdict: "deny", cause: "protected-path", compact: "no", full: "PREGATE DENY protected-path\n" })));
  expect(deny.exit).toBe(2);
  expect(deny.stderr).toContain("PREGATE DENY protected-path");
  expect(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  expect(encode("pre-edit", enabledWire(decision({})))).toEqual({ stdout: "", stderr: "", exit: 0 });
});

test("a read-only fx tool is ignored", () => {
  const payload = JSON.parse(raw("pre-write.json"));
  payload.tool_name = "read_file";
  payload.tool_input = { path: "/home/user/project/src/a.ts" };
  expect(decode("pre", JSON.stringify(payload), ENV)).toBeNull();
});
