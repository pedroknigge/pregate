// `bun build --compile` hard-links its cache into the working directory as an ~88 MB
// `.hash-*.bun-build` file it never removes. A test or build that runs in the repository root
// leaves it behind, so CI checks the root after the suite. Build in a temporary directory instead.
import { readdirSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const scratch = readdirSync(root).filter((name) => /^\..*\.bun-build$/.test(name));
if (scratch.length > 0) {
  console.error(`Build scratch in the repository root:\n${scratch.map((name) => `  ${name}`).join("\n")}\nRun bun run clean.`);
  process.exit(1);
}
console.log("No build scratch in the repository root.");
