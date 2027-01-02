// skill-install-contract: v1
// sha256: b128e9ab026464c22c0d93fc7c6d71554369680eabe8cdf3a294cd25adc9d430
// skill-place.mjs — skill install contract v1
// Node stdlib only. Four verbs: install, cleanup_legacy, doctor, uninstall.
// The header above the body records the contract version and the SHA-256 of this body.

import { spawnSync } from "node:child_process";
import {
  cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const CONTRACT_VERSION = "v1";

const GLOBAL_ROOTS = [
  ".agents/skills", ".claude/skills", ".codex/skills", ".grok/skills", ".cursor/skills", ".fx/skills",
  ".opencode/skills", ".config/opencode/skills", ".qwen/skills", ".orca/skills", ".gemini/skills",
  ".gemini/config/skills", ".gemini/antigravity-cli/skills", ".gemini/antigravity/skills",
  ".copilot/skills", ".config/devin/skills", ".codeium/windsurf/skills",
];

const PROJECT_ROOTS = [
  ".agents/skills", ".claude/skills", ".codex/skills", ".grok/skills", ".cursor/skills", ".fx/skills",
  ".opencode/skills", ".qwen/skills", ".gemini/skills", ".github/skills", ".windsurf/skills",
  ".devin/skills", ".agent/skills",
];

const CANONICAL_ROOT = ".agents/skills";
const CLAUDE_ROOT = ".claude/skills";

function envOf(opts) {
  return opts.env ?? process.env;
}

function homeOf(opts) {
  const env = envOf(opts);
  return opts.home ?? env.HOME ?? env.USERPROFILE ?? homedir();
}

function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function lstat(path) {
  try { return lstatSync(path); } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return null;
    throw error;
  }
}

function exists(path) {
  return lstat(path) !== null;
}

function real(path) {
  try { return realpathSync(path); } catch { return null; }
}

function isJunction(path) {
  const st = lstat(path);
  if (st === null) return false;
  if (typeof st.isSymbolicLink === "function" && st.isSymbolicLink()) {
    if (process.platform !== "win32") return false;
  }
  if (process.platform === "win32") {
    const tag = st.reparseTag ?? st.reparse_tag;
    if (tag === 0xA0000003) return true;
    try {
      const target = readlinkSync(path);
      return Boolean(target) && st.isDirectory() && !st.isSymbolicLink();
    } catch { return false; }
  }
  return false;
}

function isLink(path) {
  const st = lstat(path);
  if (st === null) return false;
  if (st.isSymbolicLink()) return true;
  return isJunction(path);
}

function readText(path) {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

export function frontmatterName(text) {
  if (typeof text !== "string") return null;
  const normalized = text.replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) return null;
  const end = normalized.indexOf("\n---", 4);
  if (end < 0) return null;
  for (const line of normalized.slice(4, end).split("\n")) {
    const match = /^name:\s*(.*)$/.exec(line);
    if (!match) continue;
    return match[1].trim().replace(/^["']|["']$/g, "");
  }
  return null;
}

function skillNameOf(dir) {
  const text = readText(join(dir, "SKILL.md"));
  if (text === null) return null;
  return frontmatterName(text);
}

function slash(path) {
  return path.replaceAll("\\", "/");
}

function endsWithAgentsSkill(target, name) {
  const plain = slash(target).replace(/\/+$/, "");
  return plain.endsWith(`.agents/skills/${name}`) || plain.endsWith(`.agents/skills/${name}/`);
}

function samePath(a, b) {
  if (a === null || b === null) return false;
  const left = slash(a).replace(/\/+$/, "");
  const right = slash(b).replace(/\/+$/, "");
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function resolveLink(path) {
  try {
    const target = readlinkSync(path);
    return isAbsolute(target) ? target : resolve(dirname(path), target);
  } catch { return null; }
}

function which(bin, env) {
  const path = env.PATH ?? env.Path ?? "";
  const names = process.platform === "win32" ? [`${bin}.exe`, `${bin}.cmd`, `${bin}.bat`, bin] : [bin];
  for (const dir of path.split(process.platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function globalRootPath(home, env, root) {
  if (root === ".claude/skills") return join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "skills");
  if (root === ".codex/skills") return join(env.CODEX_HOME || join(home, ".codex"), "skills");
  if (root === ".grok/skills") return join(env.GROK_HOME || join(home, ".grok"), "skills");
  if (root === ".fx/skills") return join(env.FX_HOME || join(home, ".fx"), "skills");
  if (root === ".config/opencode/skills") return join(env.OPENCODE_CONFIG_DIR || join(home, ".config/opencode"), "skills");
  if (root === ".qwen/skills") return join(env.QWEN_HOME || join(home, ".qwen"), "skills");
  return join(home, root);
}

export function rootsFor(opts) {
  const scope = opts.scope ?? (opts.projectRoot ? "project" : "global");
  if (scope === "project") {
    const base = resolve(opts.projectRoot ?? opts.root ?? process.cwd());
    return PROJECT_ROOTS.map((root) => ({ id: root, path: join(base, root), scope, base }));
  }
  const home = homeOf(opts);
  const env = envOf(opts);
  return GLOBAL_ROOTS.map((root) => ({ id: root, path: globalRootPath(home, env, root), scope: "global", base: home }));
}

function canonicalDir(opts, name) {
  const roots = rootsFor(opts);
  const canonical = roots.find((root) => root.id === CANONICAL_ROOT);
  return join(canonical.path, name);
}

function claudeDir(opts, name) {
  const roots = rootsFor(opts);
  const claude = roots.find((root) => root.id === CLAUDE_ROOT);
  return claude ? join(claude.path, name) : null;
}

function claudeSkillsDir(opts) {
  return rootsFor(opts).find((root) => root.id === CLAUDE_ROOT)?.path ?? null;
}

function agentsSkillsDir(opts) {
  return rootsFor(opts).find((root) => root.id === CANONICAL_ROOT)?.path ?? null;
}

function claudeSkillsAliased(opts) {
  const claude = claudeSkillsDir(opts);
  const agents = agentsSkillsDir(opts);
  if (claude === null || agents === null) return false;
  if (!exists(claude) || !exists(agents)) return false;
  return samePath(real(claude), real(agents));
}

function claudePresent(opts) {
  const env = envOf(opts);
  const home = homeOf(opts);
  const claudeHome = opts.scope === "project"
    ? join(resolve(opts.projectRoot ?? opts.root ?? process.cwd()), ".claude")
    : (env.CLAUDE_CONFIG_DIR || join(home, ".claude"));
  if (exists(claudeHome)) return true;
  const adapter = claudeDir(opts, opts.name ?? "");
  if (opts.name && adapter && exists(adapter)) return true;
  if (opts.scope !== "project" && which("claude", env) !== null) return true;
  return false;
}

function trashRoot(opts) {
  if ((opts.scope ?? (opts.projectRoot ? "project" : "global")) === "project") {
    return join(resolve(opts.projectRoot ?? opts.root ?? process.cwd()), ".agents/.skill-trash");
  }
  return join(homeOf(opts), ".agents/.skill-trash");
}

function trashDest(opts, rootId, name, when) {
  return join(trashRoot(opts), when, rootId, name);
}

function removeLinkOnly(path) {
  try { unlinkSync(path); return; } catch { /* junction or directory link */ }
  rmdirSync(path);
}

function movePath(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  try { renameSync(from, to); return; } catch { /* cross-device or Windows lock */ }
  if (isLink(from)) {
    const target = readlinkSync(from);
    try { symlinkSync(target, to); } catch { cpSync(from, to, { recursive: true, verbatimSymlinks: true }); }
    removeLinkOnly(from);
    return;
  }
  cpSync(from, to, { recursive: true });
  rmSync(from, { recursive: true, force: true });
}

function writeAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

function listSkillNames(rootPath) {
  const st = lstat(rootPath);
  if (st === null || (!st.isDirectory() && !st.isSymbolicLink())) return [];
  let entries = [];
  try { entries = readdirSync(rootPath, { withFileTypes: true }); } catch { return []; }
  return entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink() || entry.name).map((entry) => entry.name)
    .filter((name) => name !== "." && name !== ".." && !name.startsWith("."));
}

function inspectEntry(root, name, canonical) {
  const path = join(root.path, name);
  const st = lstat(path);
  if (st === null) return null;
  const link = isLink(path);
  const target = link ? resolveLink(path) : null;
  const resolved = link ? real(path) : (st.isDirectory() ? real(path) : null);
  const skillFile = join(path, "SKILL.md");
  const skillText = exists(skillFile) || (resolved && exists(join(resolved, "SKILL.md")))
    ? readText(resolved ? join(resolved, "SKILL.md") : skillFile)
    : readText(skillFile);
  const fm = skillText === null ? null : frontmatterName(skillText);
  const canonicalReal = real(canonical);
  const pointsAtCanonical = Boolean(link && canonicalReal && resolved && samePath(resolved, canonicalReal));
  const broken = Boolean(link && (resolved === null || !exists(resolved)));
  const ownedLink = Boolean(link && (pointsAtCanonical || (broken && target && endsWithAgentsSkill(target, name))));
  const ownedFolder = Boolean(!link && st.isDirectory() && fm === name);
  const foreign = !ownedLink && !ownedFolder;
  return {
    path, root: root.id, name, link, target, resolved, fm, skillText, broken, pointsAtCanonical,
    owned: ownedLink || ownedFolder, foreign, directory: st.isDirectory() || link,
    mtime: st.mtimeMs,
  };
}

function classify(entry, canonicalPath, claudeAlias) {
  if (entry.root === CANONICAL_ROOT && !entry.link && entry.owned) return "canonical";
  if (entry.root === CANONICAL_ROOT && entry.link) return entry.broken ? "broken-link" : "redundant-link";
  if (entry.foreign) return "foreign";
  if (entry.root === CLAUDE_ROOT) {
    if (claudeAlias) return "canonical";
    if (entry.link && entry.pointsAtCanonical) return "adapter-ok";
    if (entry.link && entry.broken) return "broken-link";
    if (entry.link) return "redundant-link";
    if (entry.owned) return "legacy-copy";
  }
  if (entry.link && entry.broken) return "broken-link";
  if (entry.link && entry.pointsAtCanonical) return "redundant-link";
  if (entry.link) return "redundant-link";
  if (entry.owned) return entry.root === CANONICAL_ROOT ? "canonical" : "legacy-copy";
  return "foreign";
}

function adapterTarget(opts, name) {
  const link = claudeDir(opts, name);
  const canonical = canonicalDir(opts, name);
  return slash(relative(dirname(link), canonical));
}

function placeAdapter(opts, name, canonical) {
  const link = claudeDir(opts, name);
  if (link === null) return { kind: "skipped", reason: "no-claude-root" };
  if (claudeSkillsAliased(opts)) return { kind: "skipped", reason: "claude-skills-aliased" };
  mkdirSync(dirname(link), { recursive: true });
  const current = inspectEntry({ id: CLAUDE_ROOT, path: dirname(link) }, name, canonical);
  if (current?.pointsAtCanonical) return { kind: "adapter-ok", path: link };
  if (current && current.foreign) return { kind: "foreign", path: link };
  if (current) {
    const when = opts.trashStamp ?? stamp();
    movePath(current.path, trashDest(opts, CLAUDE_ROOT, name, when));
  }
  const relativeTarget = adapterTarget(opts, name);
  if (process.platform === "win32") {
    const abs = resolve(canonical);
    const junction = spawnSync("cmd", ["/c", "mklink", "/J", link, abs], { encoding: "utf8" });
    if (junction.status === 0 && exists(link)) return { kind: "junction", path: link };
    try { symlinkSync(abs, link, "junction"); return { kind: "junction", path: link }; } catch { /* fallback */ }
    try { symlinkSync(relativeTarget, link); return { kind: "symlink", path: link }; } catch { /* fallback */ }
    cpSync(canonical, link, { recursive: true });
    return { kind: "adapter-copy", path: link };
  }
  symlinkSync(relativeTarget, link);
  return { kind: "symlink", path: link };
}

function writeCanonical(opts, name, files) {
  const dir = canonicalDir(opts, name);
  const existing = lstat(dir);
  if (existing && isLink(dir)) {
    throw new Error(`canonical skill path is a link: ${dir}`);
  }
  if (existing && existing.isDirectory()) {
    const fm = skillNameOf(dir);
    if (fm !== null && fm !== name) throw new Error(`canonical path is foreign: ${dir}`);
    if (fm === null && exists(join(dir, "SKILL.md")) === false && readdirSync(dir).length > 0) {
      throw new Error(`canonical path is foreign: ${dir}`);
    }
  }
  mkdirSync(dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    const path = join(dir, rel);
    if (readText(path) === text) continue;
    writeAtomic(path, text);
  }
  return dir;
}

function ownedLegacy(opts, name) {
  const canonical = canonicalDir(opts, name);
  const alias = claudeSkillsAliased(opts);
  const found = [];
  for (const root of rootsFor(opts)) {
    if (root.id === CANONICAL_ROOT) continue;
    if (root.id === CLAUDE_ROOT && alias) continue;
    const entry = inspectEntry(root, name, canonical);
    if (entry === null) continue;
    const kind = classify(entry, canonical, alias);
    if (kind === "adapter-ok") continue;
    if (entry.owned) found.push({ ...entry, kind });
  }
  return found;
}

function newestOwned(entries) {
  return [...entries].sort((a, b) => b.mtime - a.mtime)[0] ?? null;
}

function restoreCanonicalFromLegacy(opts, name) {
  const canonical = canonicalDir(opts, name);
  if (exists(canonical) && skillNameOf(canonical) === name) return null;
  const owned = ownedLegacy(opts, name).filter((entry) => !entry.link);
  const newest = newestOwned(owned);
  if (newest === null) return null;
  mkdirSync(dirname(canonical), { recursive: true });
  movePath(newest.path, canonical);
  return newest.path;
}

function visibleCopies(opts, name) {
  const canonical = canonicalDir(opts, name);
  const alias = claudeSkillsAliased(opts);
  const copies = [];
  for (const root of rootsFor(opts)) {
    if (root.id === CLAUDE_ROOT && alias) continue;
    const entry = inspectEntry(root, name, canonical);
    if (entry === null || entry.foreign) continue;
    if (entry.broken) continue;
    copies.push(entry);
  }
  return copies;
}

function doubleLoad(opts, name) {
  const copies = visibleCopies(opts, name);
  const ids = new Set(copies.map((entry) => entry.root));
  const findings = [];
  const has = (root) => ids.has(root);
  const agents = has(CANONICAL_ROOT);
  const claude = has(CLAUDE_ROOT);
  if (has(".fx/skills") && agents) {
    findings.push({
      kind: "double-load", harness: "fx", severity: "error", name,
      detail: "fx loads .agents/skills and .fx/skills; two skills with the same name make $name load neither",
    });
  } else if ([...ids].filter((id) => id === ".fx/skills" || id === CANONICAL_ROOT).length >= 2) {
    findings.push({
      kind: "double-load", harness: "fx", severity: "error", name,
      detail: "fx sees two or more copies; $name loads neither",
    });
  }
  if (agents && has(".codex/skills")) {
    findings.push({
      kind: "double-load", harness: "codex", severity: "warn", name,
      detail: "Codex can list both .agents/skills and .codex/skills",
    });
  }
  const precedence = [
    ["cursor", [CANONICAL_ROOT, ".cursor/skills", CLAUDE_ROOT]],
    ["grok", [CANONICAL_ROOT, ".grok/skills", CLAUDE_ROOT]],
    ["opencode", [CANONICAL_ROOT, ".opencode/skills", ".config/opencode/skills", CLAUDE_ROOT]],
    ["gemini", [CANONICAL_ROOT, ".gemini/skills", ".gemini/config/skills"]],
    ["agy", [CANONICAL_ROOT, ".gemini/antigravity-cli/skills", ".gemini/antigravity/skills"]],
    ["qwen", [CANONICAL_ROOT, ".qwen/skills"]],
    ["copilot", [CANONICAL_ROOT, ".copilot/skills", ".github/skills", CLAUDE_ROOT]],
    ["windsurf", [CANONICAL_ROOT, ".codeium/windsurf/skills", ".windsurf/skills", ".config/devin/skills", ".devin/skills"]],
  ];
  for (const [harness, roots] of precedence) {
    const seen = roots.filter((root) => ids.has(root));
    const extras = seen.filter((root) => root !== CANONICAL_ROOT && root !== CLAUDE_ROOT);
    if (extras.length >= 1 && seen.length >= 2) {
      findings.push({
        kind: "double-load", harness, severity: "warn", name,
        detail: `${harness} precedence picks one of ${seen.join(", ")}`,
      });
    }
  }
  if (claude && agents) {
    for (const harness of ["grok", "opencode", "agents-window", "copilot"]) {
      findings.push({
        kind: "double-load", harness, severity: "info", name,
        detail: "Claude adapter seen by this harness is possible, unverified",
        unverified: true,
      });
    }
  }
  return findings;
}

function findingLine(finding) {
  const path = finding.path ? ` ${finding.path}` : "";
  const extra = finding.detail ? ` (${finding.detail})` : "";
  return `${finding.kind}${path}${extra}`;
}

export function formatDoctor(report, json) {
  if (json) return `${JSON.stringify(report, null, 2)}\n`;
  const lines = [];
  lines.push(`scope: ${report.scope}`);
  lines.push(`canonical: ${report.canonical.state} ${report.canonical.path}`);
  if (report.adapter) lines.push(`adapter: ${report.adapter.state} ${report.adapter.path}`);
  for (const finding of report.findings) lines.push(findingLine(finding));
  if (report.moved?.length) {
    for (const moved of report.moved) lines.push(`moved ${moved.from} -> ${moved.to}`);
  }
  if (report.findings.length === 0 && !(report.moved?.length)) lines.push("clean");
  return `${lines.join("\n")}\n`;
}

function scan(opts) {
  const names = new Set(opts.names ?? (opts.name ? [opts.name] : []));
  const scanAll = names.size === 0;
  const roots = rootsFor(opts);
  const alias = claudeSkillsAliased(opts);
  const findings = [];
  const entries = [];
  for (const root of roots) {
    const listed = scanAll ? listSkillNames(root.path) : [...names];
    for (const name of listed) {
      const canonical = canonicalDir({ ...opts, name }, name);
      const entry = inspectEntry(root, name, canonical);
      if (entry === null) continue;
      entries.push(entry);
      names.add(name);
      const kind = classify(entry, canonical, alias);
      if (kind === "canonical" || kind === "adapter-ok") continue;
      findings.push({ kind, path: entry.path, name, root: root.id, owned: entry.owned });
      if (kind === "legacy-copy") findings.push({ kind: "duplicate-copy", path: entry.path, name, root: root.id, owned: true });
    }
  }
  const focus = opts.name ? [opts.name] : [...names];
  const reports = [];
  for (const name of focus) {
    const canonical = canonicalDir({ ...opts, name }, name);
    const present = exists(canonical) && !isLink(canonical) && skillNameOf(canonical) === name;
    const adapterPath = claudeDir({ ...opts, name }, name);
    let adapter = null;
    if (adapterPath && !alias) {
      const entry = inspectEntry({ id: CLAUDE_ROOT, path: dirname(adapterPath) }, name, canonical);
      if (entry?.pointsAtCanonical) adapter = { state: "adapter-ok", path: adapterPath };
      else if (entry && !entry.link && entry.owned && readText(join(adapterPath, "SKILL.md")) !== null) {
        adapter = { state: "adapter-copy", path: adapterPath };
        findings.push({ kind: "adapter-copy", path: adapterPath, name, root: CLAUDE_ROOT, owned: true });
      } else if (claudePresent({ ...opts, name }) && present) {
        adapter = { state: "missing", path: adapterPath };
        findings.push({ kind: "adapter-missing", path: adapterPath, name, root: CLAUDE_ROOT, owned: true });
      } else if (entry) adapter = { state: classify(entry, canonical, alias), path: adapterPath };
    } else if (alias) adapter = { state: "aliased", path: adapterPath };
    if (!present) findings.push({ kind: "canonical-missing", path: canonical, name, root: CANONICAL_ROOT, owned: true });
    else if (opts.files) {
      const skill = opts.files["SKILL.md"];
      if (typeof skill === "string" && readText(join(canonical, "SKILL.md")) !== skill) {
        findings.push({ kind: "canonical-stale", path: join(canonical, "SKILL.md"), name, root: CANONICAL_ROOT, owned: true });
      }
    }
    findings.push(...doubleLoad({ ...opts, name }, name));
    reports.push({
      name,
      canonical: { path: canonical, state: present ? "present" : "missing" },
      adapter,
    });
  }
  const unique = [];
  const seen = new Set();
  for (const finding of findings) {
    const key = `${finding.kind}|${finding.path ?? ""}|${finding.harness ?? ""}|${finding.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(finding);
  }
  return { entries, findings: unique, reports, alias };
}

function cleanFindings(findings) {
  return findings.filter((finding) => !(finding.kind === "double-load" && (finding.unverified || finding.severity === "info")));
}

export function doctor(opts = {}) {
  const scope = opts.scope ?? (opts.projectRoot || opts.root ? "project" : "global");
  const resolved = { ...opts, scope };
  if (opts.fix) return doctorFix(resolved);
  const scanned = scan(resolved);
  const findings = scanned.findings;
  const blocking = cleanFindings(findings).filter((finding) => finding.kind !== "foreign");
  const report = {
    ok: blocking.length === 0,
    scope,
    contract: CONTRACT_VERSION,
    canonical: scanned.reports[0]?.canonical ?? { path: canonicalDir(resolved, resolved.name ?? ""), state: "missing" },
    adapter: scanned.reports[0]?.adapter ?? null,
    skills: scanned.reports,
    findings,
    moved: [],
  };
  return { code: blocking.length === 0 ? 0 : 1, report, text: formatDoctor(report, Boolean(opts.json)) };
}

function doctorFix(opts) {
  const names = opts.names ?? (opts.name ? [opts.name] : []);
  if (names.length === 0) {
    const listed = scan({ ...opts, names: undefined });
    for (const finding of listed.findings) {
      if (finding.owned && finding.name) names.push(finding.name);
    }
  }
  const uniqueNames = [...new Set(names)];
  const moved = [];
  const when = stamp();
  for (const name of uniqueNames) {
    const local = { ...opts, name, trashStamp: when };
    const broken = cleanupBrokenLinks(local, name, when);
    moved.push(...broken);
    const restored = restoreCanonicalFromLegacy(local, name);
    if (restored) moved.push({ from: restored, to: canonicalDir(local, name), name });
    if (opts.files) writeCanonical(local, name, opts.files);
    const cleaned = cleanup_legacy({ ...local, trashStamp: when, move: true });
    moved.push(...cleaned.moved);
    if (claudePresent(local) && exists(canonicalDir(local, name)) && !claudeSkillsAliased(local)) {
      const adapterPath = claudeDir(local, name);
      const entry = adapterPath ? inspectEntry({ id: CLAUDE_ROOT, path: dirname(adapterPath) }, name, canonicalDir(local, name)) : null;
      if (!entry || (!entry.pointsAtCanonical && entry.owned) || (entry && entry.broken)) {
        if (!entry || entry.owned || entry.broken) placeAdapter(local, name, canonicalDir(local, name));
      } else if (!entry) placeAdapter(local, name, canonicalDir(local, name));
    }
  }
  const after = doctor({ ...opts, fix: false, names: uniqueNames.length ? uniqueNames : opts.names });
  after.report.moved = moved;
  after.text = formatDoctor(after.report, Boolean(opts.json));
  return after;
}

function cleanupBrokenLinks(opts, name, when) {
  const canonical = canonicalDir(opts, name);
  const alias = claudeSkillsAliased(opts);
  const moved = [];
  for (const root of rootsFor(opts)) {
    if (root.id === CLAUDE_ROOT && alias) continue;
    const entry = inspectEntry(root, name, canonical);
    if (entry === null || !entry.broken || !entry.owned) continue;
    const dest = trashDest(opts, root.id, name, when);
    movePath(entry.path, dest);
    moved.push({ from: entry.path, to: dest, name, kind: "broken-link" });
  }
  return moved;
}

export function cleanup_legacy(opts = {}) {
  const name = opts.name;
  if (!name) throw new Error("cleanup_legacy requires name");
  const canonical = canonicalDir(opts, name);
  const alias = claudeSkillsAliased(opts);
  const when = opts.trashStamp ?? stamp();
  const moved = [];
  for (const entry of ownedLegacy(opts, name)) {
    if (entry.root === CLAUDE_ROOT && entry.pointsAtCanonical) continue;
    if (alias && entry.root === CLAUDE_ROOT) continue;
    const dest = trashDest(opts, entry.root, name, when);
    if (opts.move === false) {
      if (entry.link) removeLinkOnly(entry.path);
      else rmSync(entry.path, { recursive: true, force: true });
    } else {
      movePath(entry.path, dest);
      moved.push({ from: entry.path, to: dest, name, kind: entry.kind });
    }
  }
  return { moved, canonical };
}

export function install(opts = {}) {
  const name = opts.name;
  if (!name) throw new Error("install requires name");
  if (!opts.files || typeof opts.files !== "object") throw new Error("install requires files");
  const scope = opts.scope ?? (opts.projectRoot ? "project" : "global");
  const local = { ...opts, scope, name };
  const fm = frontmatterName(opts.files["SKILL.md"] ?? "");
  if (fm !== name) throw new Error(`SKILL.md frontmatter name must be ${name}`);
  restoreCanonicalFromLegacy(local, name);
  const canonical = writeCanonical(local, name, opts.files);
  let adapter = { kind: "skipped", reason: "claude-absent" };
  if (claudeSkillsAliased(local)) adapter = { kind: "skipped", reason: "claude-skills-aliased" };
  else if (claudePresent(local) || (claudeDir(local, name) && exists(claudeDir(local, name)))) {
    adapter = placeAdapter(local, name, canonical);
  }
  const cleaned = cleanup_legacy(local);
  return { canonical, adapter, moved: cleaned.moved };
}

export function uninstall(opts = {}) {
  const name = opts.name;
  if (!name) throw new Error("uninstall requires name");
  const scope = opts.scope ?? (opts.projectRoot ? "project" : "global");
  const local = { ...opts, scope, name };
  const removed = [];
  const alias = claudeSkillsAliased(local);
  const canonical = canonicalDir(local, name);
  const adapter = claudeDir(local, name);
  if (adapter && !alias && exists(adapter)) {
    const entry = inspectEntry({ id: CLAUDE_ROOT, path: dirname(adapter) }, name, canonical);
    if (entry && (entry.owned || entry.pointsAtCanonical || entry.broken)) {
      if (entry.link) removeLinkOnly(adapter);
      else rmSync(adapter, { recursive: true, force: true });
      removed.push(adapter);
    }
  }
  cleanup_legacy({ ...local, move: false });
  if (exists(canonical) && !isLink(canonical) && skillNameOf(canonical) === name) {
    rmSync(canonical, { recursive: true, force: true });
    removed.push(canonical);
  } else if (exists(canonical) && isLink(canonical)) {
    const target = resolveLink(canonical);
    if (target && endsWithAgentsSkill(target, name)) {
      removeLinkOnly(canonical);
      removed.push(canonical);
    }
  }
  return { removed };
}

export function parseDoctorArgs(argv) {
  const opts = { scope: "global", json: false, fix: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--fix") opts.fix = true;
    else if (arg === "--global") opts.scope = "global";
    else if (arg === "--project") { opts.scope = "project"; opts.projectRoot = process.cwd(); }
    else if (arg === "--root") {
      const value = argv[++i];
      if (!value) return { error: "doctor --root needs a path" };
      opts.scope = "project";
      opts.projectRoot = value;
      opts.root = value;
    } else return { error: `unknown argument: ${arg}` };
  }
  return { opts };
}
