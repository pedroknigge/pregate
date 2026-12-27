import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { sharedEngine } from "./compiled-engine.ts";

const binary = sharedEngine();

const root = join(import.meta.dir, "..");
const run = (entry: string, argv: string[]) => {
  const out = spawnSync(process.execPath, [join(root, "src", entry), ...argv], { cwd: root, encoding: "utf8", timeout: 30_000 });
  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
};

test("entry fast paths match main.ts for help and version", () => {
  for (const argv of [["--version"], ["--help"], ["-h"], ["--help", "--all"], ["--version", "extra"], ["--help", "nope"]]) {
    expect(run("entry.ts", argv), argv.join(" ")).toEqual(run("main.ts", argv));
  }
});

test("entry routes normal CLI commands through cli.ts", () => {
  expect(run("entry.ts", ["status", "--help"])).toEqual(run("main.ts", ["status", "--help"]));
  expect(run("entry.ts", ["no-such-command"])).toEqual(run("main.ts", ["no-such-command"]));
});

test("the compiled engine starts through entry.ts and prints the same version and help", () => {
  for (const argv of [["--version"], ["--help"], ["--help", "--all"], ["status", "--help"], ["no-such-command"]]) {
    const out = spawnSync(binary, argv, { cwd: root, encoding: "utf8", timeout: 30_000 });
    const source = run("entry.ts", argv);
    expect({ status: out.status, stdout: out.stdout, stderr: out.stderr }, argv.join(" ")).toEqual(source);
  }
});
