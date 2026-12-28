import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runAsync } from "./run-async.ts";

const root = join(import.meta.dir, "..");
setDefaultTimeout(120_000);

test("generated docs and the README catalog do not depend on the process locale", async () => {
  const index = readFileSync(join(root, "docs/README.md"), "utf8");
  expect(index).toContain("[benchmarks/false-positives.md](benchmarks/false-positives.md)");
  expect(index).toContain("| [benchmarks/false-positives.md](benchmarks/false-positives.md) | Measurement record |");
  // Eight processes that only read: they run together.
  const runs = ["C", "C.UTF-8", "en_US.UTF-8", "POSIX"].flatMap((locale) =>
    ["scripts/docs-reference.ts", "scripts/readme-catalog.ts"].map(async (script) => ({
      where: `${script} ${locale}`,
      result: await runAsync([process.execPath, script, "--check"], { cwd: root, env: { ...process.env, LANG: locale, LC_ALL: locale }, timeout: 60_000 }),
    })));
  for (const { where, result } of await Promise.all(runs)) {
    expect(result.stderr, where).not.toContain("stale");
    expect(result.code, `${where}\n${result.stderr}\n${result.stdout}`).toBe(0);
  }
});
