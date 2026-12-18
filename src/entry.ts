import { writeAll } from "./write-all.ts";
import { EVERYDAY, USAGE, versionText } from "./usage.ts";

// Compiled binary entry. Hook traffic stays in main.ts (the adapters, gate and their checks);
// every other command goes straight to cli.ts. Exact --version / --help forms do not load either
// module, so the CLI's fixed startup cost stays small (S10).
function boot(): Promise<number> {
  const raw = process.argv.slice(2);
  if (raw.length === 1 && raw[0] === "--version") {
    writeAll(1, Buffer.from(`${versionText()}\n`, "utf8"));
    return Promise.resolve(0);
  }
  if (raw.length === 1 && (raw[0] === "--help" || raw[0] === "-h")) {
    writeAll(1, Buffer.from(`${EVERYDAY}\n`, "utf8"));
    return Promise.resolve(0);
  }
  if (raw.length === 2 && raw[0] === "--help" && raw[1] === "--all") {
    writeAll(1, Buffer.from(`${USAGE}\n`, "utf8"));
    return Promise.resolve(0);
  }
  // main.ts owns its process exit (including the agy fail-open error path); keep this promise
  // pending so entry.ts never exits first.
  if (raw[0] === "hook" || raw[0] === "--hook-json" || raw[0] === "--supervise") {
    void import("./main.ts");
    return new Promise<number>(() => {});
  }
  // Empty arguments open the guide only on an interactive terminal; redirected input keeps the
  // command rejection path (the same rule as main.ts).
  const argv = raw.length === 0 && process.stdin.isTTY && process.stdout.isTTY && !process.env.CI ? ["guide"] : raw;
  return import("./cli.ts").then(({ run }) => run(argv));
}

boot().then((code) => {
  process.exit(code);
}, (error: unknown) => {
  writeAll(2, `pregate: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
