import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { ASSETS } from "./assets.ts";
import pkg from "../package.json" with { type: "json" };
import { homeDir } from "./platform.ts";
import { doctor, install, uninstall, type DoctorFinding } from "./skill-place.mjs";

function skillText(): string {
  return ASSETS["pregate/SKILL.md"]!.replaceAll("@ENGINE_VERSION@", pkg.version);
}

function placeOpts(scope: "global" | "project" = "global", projectRoot?: string) {
  return {
    name: "pregate",
    files: { "SKILL.md": skillText() },
    scope,
    home: homeDir(),
    env: process.env,
    ...(projectRoot === undefined ? {} : { projectRoot }),
  };
}

function adapterPath(): string {
  const home = homeDir();
  return join(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "skills/pregate/SKILL.md");
}

function canonicalPath(): string {
  return join(homeDir(), ".agents/skills/pregate/SKILL.md");
}

function claudeAliased(): boolean {
  try {
    const home = homeDir();
    const claude = realpathSync(join(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "skills"));
    const agents = realpathSync(join(home, ".agents/skills"));
    return claude === agents;
  } catch {
    return false; // fail-closed: unreadable skill roots are not treated as the same directory
  }
}

// Readable skill files: the canonical copy, plus the Claude adapter when it is a distinct path.
// A read through the adapter resolves to the canonical file.
export function skillFiles(): string[] {
  const files = [canonicalPath()];
  if (!claudeAliased()) files.push(adapterPath());
  return [...new Set(files)];
}

export function installSkill(scope: "global" | "project" = "global", projectRoot?: string): void {
  install(placeOpts(scope, projectRoot));
}

export function removeSkill(): void {
  uninstall(placeOpts());
}

function leftover(finding: DoctorFinding): boolean {
  return ["legacy-copy", "duplicate-copy", "redundant-link", "broken-link", "adapter-missing", "adapter-copy", "canonical-missing", "canonical-stale"].includes(finding.kind);
}

export function skillProblems(): string[] {
  const report = doctor({ ...placeOpts(), json: true }).report;
  const problems: string[] = [];
  const canonical = canonicalPath();
  if (!existsSync(canonical)) problems.push(`Missing /pregate skill at ${canonical}; run pregate setup.`);
  else if (readFileSync(canonical, "utf8") !== skillText()) problems.push(`Stale /pregate skill at ${canonical}; run pregate setup.`);
  if (!claudeAliased() && existsSync(join(process.env.CLAUDE_CONFIG_DIR || join(homeDir(), ".claude")))) {
    const adapterDir = join(process.env.CLAUDE_CONFIG_DIR || join(homeDir(), ".claude"), "skills/pregate");
    let valid = false;
    try {
      const st = lstatSync(adapterDir);
      valid = (st.isSymbolicLink() || st.isDirectory()) && existsSync(adapterPath()) && readFileSync(adapterPath(), "utf8") === skillText();
    } catch { valid = false; /* fail-closed: an unreadable adapter is reported as invalid */ }
    if (!valid) problems.push(`Claude adapter for /pregate is missing or invalid at ${adapterDir}; run pregate setup.`);
  }
  const leftoverPaths = new Set<string>();
  const adapterDir = join(process.env.CLAUDE_CONFIG_DIR || join(homeDir(), ".claude"), "skills/pregate");
  for (const finding of report.findings.filter(leftover)) {
    if (finding.kind === "canonical-missing" || finding.kind === "canonical-stale" || finding.kind === "adapter-missing") continue;
    if (finding.path === adapterDir) continue;
    if (finding.path) leftoverPaths.add(finding.path);
  }
  for (const path of leftoverPaths) problems.push(`Leftover /pregate skill copy at ${path}; run pregate skills doctor --fix.`);
  return [...new Set(problems)];
}

// The report names one cause, not one line per harness home: the fix (pregate setup) rewrites
// every copy, so the exact paths add noise without a different action.
export function skillProblemSummary(): string | null {
  const problems = skillProblems();
  if (problems.length === 0) return null;
  const leftovers = problems.filter((text) => text.startsWith("Leftover ")).length;
  if (leftovers === problems.length) {
    return `The /pregate skill has leftover copies in ${leftovers} folder${leftovers === 1 ? "" : "s"}.`;
  }
  return `The /pregate skill is missing or stale in ${problems.length} harness folder${problems.length === 1 ? "" : "s"}.`;
}

export function skillsDoctor(args: string[]): { code: number; text: string } {
  const parsed: { fix: boolean; json: boolean; scope: "global" | "project"; projectRoot?: string } = {
    fix: false, json: false, scope: "global",
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--fix") parsed.fix = true;
    else if (arg === "--json") parsed.json = true;
    else if (arg === "--global") parsed.scope = "global";
    else if (arg === "--project") { parsed.scope = "project"; parsed.projectRoot = process.cwd(); }
    else if (arg === "--root") {
      const value = args[++i];
      if (value === undefined) return { code: 2, text: "pregate skills doctor --root needs a path." };
      parsed.scope = "project";
      parsed.projectRoot = value;
    } else return { code: 2, text: `Unknown option for pregate skills doctor: ${arg}` };
  }
  const result = doctor({
    ...placeOpts(parsed.scope, parsed.projectRoot),
    names: parsed.fix ? ["pregate"] : undefined,
    name: "pregate",
    json: parsed.json,
    fix: parsed.fix,
  });
  return { code: result.code, text: result.text.trimEnd() };
}

export function skillsInstall(args: string[]): { code: number; text: string } {
  let scope: "global" | "project" = "global";
  let projectRoot: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--global") scope = "global";
    else if (arg === "--project") { scope = "project"; projectRoot = process.cwd(); }
    else if (arg === "--root") {
      const value = args[++i];
      if (value === undefined) return { code: 2, text: "pregate skills install --root needs a path." };
      scope = "project";
      projectRoot = value;
    } else return { code: 2, text: `Unknown option for pregate skills install: ${arg}` };
  }
  installSkill(scope, projectRoot);
  return { code: 0, text: scope === "project" ? `Installed /pregate skill in ${projectRoot}.` : "Installed /pregate skill." };
}
