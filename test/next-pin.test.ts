import { expect, test } from "bun:test";
import { allowsBelow, dependencyPinHit, entirelyAtLeast, pinWindows } from "../src/package-version.ts";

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

test("a yarn lockfile entry with quotes, several ranges or a range with spaces is read", () => {
  const entry = (key: string, name: string, version: string) => dependencyPinHit("yarn.lock", `# yarn lockfile v1\n\n${key}:\n  version "${version}"\n  resolved "https://registry.example.com/x.tgz"\n`, name, ranges);
  expect(entry("next@^15.0.0", "next", "15.0.0")).toBe(4);
  expect(entry('"next@>=13 <16", next@^15.0.0', "next", "15.0.0")).toBe(4);
  expect(entry('"next@^15.0.0", "next@npm:^15"', "next", "15.0.0")).toBe(4);
  expect(entry('"@trpc/server@^10.0.0"', "@trpc/server", "10.1.0")).toBe(4);
  expect(entry('"@trpc/server@^10.0.0"', "server", "10.1.0")).toBeNull();
  expect(entry("eslint-config-next@^15.0.0", "next", "15.0.0")).toBeNull();
  expect(entry('"@example/next@^15.0.0"', "next", "15.0.0")).toBeNull();
});

// npm's own range semantics decide: every release a range allows is at or after the floor, or one is below it.
test("version ranges agree with npm semver, also with a space, a wildcard or a missing part", () => {
  const releases = [0, 1, 14, 15, 16, 17].flatMap((major) => [0, 1, 5, 9].flatMap((minor) => [0, 1, 9].map((patch) => `${major}.${minor}.${patch}`)));
  const floor = { major: 16, minor: 0, patch: 0 };
  const versions = ["16", "16.x", "16.0", "16.0.x", "16.0.0", "16.1", "15", "15.x", "15.5", "15.5.1", "0", "0.0", "0.5", "0.5.x"];
  const specs = ["", "=", "^", "~", ">=", "> ", ">= ", "^ ", "<=", "<", ">"].flatMap((op) => versions.map((version) => op + version))
    .concat(">= 15.1.0 < 17", "16.0.0 - 17", "15 - 16.x", "15 || 16.x", ">=16 <=17.x");
  for (const spec of specs) {
    const allowed = releases.filter((version) => Bun.semver.satisfies(version, spec));
    if (allowed.length === 0) continue;   // `<0` allows no release
    const below = allowed.some((version) => Number(version.split(".")[0]) < 16);
    expect(`${spec}: ${allowsBelow(spec, "16.0.0")}`).toBe(`${spec}: ${below}`);
    expect(`${spec}: ${entirelyAtLeast(spec, floor)}`).toBe(`${spec}: ${!below}`);
  }
});
