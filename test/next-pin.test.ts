import { expect, test } from "bun:test";
import { dependencyPinHit, pinWindows } from "../src/package-version.ts";

const ranges = [
  { introduced: "0.0.0", fixed: "15.5.29" },
  { introduced: "16.0.0", fixed: "16.4.5" },
];

function line(spec: string): number | null {
  const text = `{\n  "dependencies": {\n    "next": "${spec}"\n  }\n}\n`;
  return dependencyPinHit("package.json", text, "next", ranges);
}

test("NEXT-PIN-001 windows flag <=15.5.28 and 16.0.0 through 16.4.4", () => {
  expect(line("15.5.28")).toBe(3);
  expect(line("14.2.5")).toBe(3);
  expect(line("16.0.0")).toBe(3);
  expect(line("16.4.4")).toBe(3);
  expect(line("^16.0.0")).toBe(3);
  expect(line(">=15.5.29")).toBe(3);
  expect(line("15.5.29")).toBeNull();
  expect(line("^15.5.29")).toBeNull();
  expect(line("16.4.5")).toBeNull();
  expect(line("^16.4.5")).toBeNull();
  expect(line("15.5.29 || 16.4.5")).toBeNull();
  expect(line("*")).toBeNull();
  const other = `{\n  "dependencies": {\n    "eslint-config-next": "15.5.28",\n    "next": "16.4.5"\n  }\n}\n`;
  expect(dependencyPinHit("package.json", other, "next", ranges)).toBeNull();
});

test("a single introduced and fixed pair stays one window", () => {
  const params = { package: "mongodb", introduced: "6.7.0", fixed: "7.9.0" };
  expect(pinWindows(params)).toEqual([{ introduced: "6.7.0", fixed: "7.9.0" }]);
  expect(pinWindows({ package: "next", ranges })).toEqual(ranges);
  const text = `{\n  "dependencies": {\n    "mongodb": "7.8.1"\n  }\n}\n`;
  expect(dependencyPinHit("package.json", text, "mongodb", pinWindows(params))).toBe(3);
});

test("a lockfile name that ends in /next is another package", () => {
  const pnpm = (key: string) => dependencyPinHit("pnpm-lock.yaml", `packages:\n\n  ${key}:\n    resolution: {integrity: sha512-A}\n`, "next", ranges);
  const berry = (name: string) => dependencyPinHit("yarn.lock", `"${name}@npm:^15.0.0":\n  version: 15.0.0\n  resolution: "${name}@npm:15.0.0"\n`, "next", ranges);
  const bun = (name: string) => dependencyPinHit("bun.lock", `{\n  "packages": {\n    "x": ["${name}@15.0.0", "", {}, "sha512-A"],\n  }\n}\n`, "next", ranges);
  expect(["'@example/next@5.1.17'", "/@example/next@5.1.17", "/@example/next/5.1.17", "registry.example.com/@example/next@5.1.17"].map(pnpm)).toEqual([null, null, null, null]);
  expect(["next@15.0.0", "'next@15.0.0'", "/next@15.0.0(react@19.0.0)", "/next/15.0.0", "registry.example.com/next@15.0.0"].map(pnpm)).toEqual([3, 3, 3, 3, 3]);
  expect([berry("@example/next"), berry("next"), bun("@example/next"), bun("next")]).toEqual([null, 3, null, 3]);
});
