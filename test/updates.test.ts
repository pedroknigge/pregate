import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { COOL_DOWN_DAYS, judge, pins, same, type Pin } from "../scripts/updates.ts";

const pin: Pin = { name: "parser", pinned: "1.0.0", source: "npm", at: "parser" };
const now = Date.parse("2026-12-26T00:00:00Z");
const old = { version: "1.1.0", published: "2026-12-01T00:00:00Z" };

test("the review covers the build tool, the development packages, each vendored parser and each action", () => {
  const names = pins().map((row) => row.name);
  expect(names).toContain("bun");
  expect(names).toContain("typescript");
  expect(names).toContain("web-tree-sitter");
  expect(names).toContain("tree-sitter-rust");
  expect(names).toContain("actions/checkout");
  expect(new Set(names).size).toBe(names.length);
});

test("a newer version stays open until it has an answer for that exact version", () => {
  expect(judge(pin, old, {}, now).state).toBe("open");
  expect(judge(pin, old, { parser: { version: "1.1.0", reason: "slower" } }, now).state).toBe("answered");
  expect(judge(pin, old, { parser: { version: "1.1.0", reason: " " } }, now).state).toBe("open");
  expect(judge(pin, old, { parser: { version: "1.0.9", reason: "slower" } }, now).state).toBe("open");
  expect(judge({ ...pin, pinned: "1.1.0" }, old, {}, now).state).toBe("current");
});

test("a version of the last days needs no answer, and a source that does not reply is not current", () => {
  const day = 86_400_000;
  expect(judge(pin, { ...old, published: new Date(now - (COOL_DOWN_DAYS - 1) * day).toISOString() }, {}, now).state).toBe("new");
  expect(judge(pin, { ...old, published: new Date(now - COOL_DOWN_DAYS * day).toISOString() }, {}, now).state).toBe("open");
  expect(judge(pin, null, {}, now).state).toBe("unknown");
});

test("an action pinned to a major line accepts the releases of that line only", () => {
  expect(same("5", "5.0.1")).toBe(true);
  expect(same("5", "50.0.0")).toBe(false);
  expect(same("4.4.0", "4.4.1")).toBe(false);
});

test("a pull request that sets a version runs the review", () => {
  expect(readFileSync(".github/workflows/ci.yml", "utf8")).toContain("bun scripts/updates.ts --check --release-only");
  expect(existsSync("docs/releases/updates.json")).toBe(true);
});
