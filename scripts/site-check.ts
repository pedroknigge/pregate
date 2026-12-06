// The site is a static file served by GitHub Pages. It names the release twice: the JSON-LD
// softwareVersion and the release link. Both must match package.json, or the page advertises a
// version that does not exist. A release that bumps package.json and forgets the page fails here.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };

const root = join(import.meta.dir, "..");
const html = readFileSync(join(root, "site/index.html"), "utf8");
const problems: string[] = [];

if (!html.includes(`"softwareVersion": "${pkg.version}"`)) {
  problems.push(`site/index.html softwareVersion is not ${pkg.version}`);
}
if (!html.includes(`releases/tag/v${pkg.version}`)) {
  problems.push(`site/index.html has no release link to v${pkg.version}`);
}
const versions = new Set([...html.matchAll(/\b0\.0\.\d+\b/g)].map((match) => match[0]));
for (const version of versions) {
  if (version !== pkg.version) problems.push(`site/index.html names ${version}, expected ${pkg.version}`);
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  console.error("Update site/index.html; the rest of the page is unchanged by a release.");
  process.exit(1);
}
console.log(`site/index.html matches pregate ${pkg.version}.`);
