// The rules of the lock over one file in one state (ARCHITECTURE §6.3): patterns, metrics, imports
// and the counts the diff rules compare; placement() parses only a possible generated marker.
import { compilePattern, type Compiled, findAll } from "./match.ts";
import { declaredNodeMajor } from "./node-target.ts";
import { inScope, layerOf, matches, REQUESTS, ruleApplies as applies } from "./paths.ts";
import { type Edge, importEdges, loadTsPaths, reexportTargets } from "./resolve.ts";
import { heritageDepths } from "./heritage.ts";
import { importCycles } from "./import-cycles.ts";
import { astHash, classes, fileMeasure, functions, grammarOf, imports, nestings, type Node, type Parsed, parse, publicExports, suggestFunctionSplit, suggestNestingFix, symbolBodies, symbolOf, symbols } from "./ts.ts";
import type { Analysis, Form, Grammar, Host, Impl, Lock, LockRule, PatternConfig, Phase, Placement, Read, Severity, Violation } from "./types.ts";
import { languageApplies } from "./languages.ts";
import { markerLocations, markersRead } from "./markers.ts";
import { unboundedDrizzleSelects } from "./drizzle-query.ts";
import { intervalsWithoutCleanup } from "./interval-cleanup.ts";
import { reactIndexKeys } from "./react-index-key.ts";
import { credentialLiterals } from "./credential-literal.ts";
import { gatedSeverity } from "./typescript-version.ts";
import { dependencyBelow, dependencySatisfies } from "./dependency-since.ts";
import { pythonLegacyHits } from "./python-legacy.ts";
import { tsconfigFindings, typescriptFactNodes } from "./typescript-facts.ts";
import { dependencyPinHit, pinWindows, versionGateMatches } from "./package-version.ts";
import { cacheComponentsEnabled } from "./next-config.ts";
import { hasSiblingTest, importsFeatureFlag, longestFunction, nonBlankLines } from "./proxy-checks.ts";
import { nodePinDetail, staleNodePins } from "./node-security-pin.ts";

const MODULE = "<module>";
const TSCONFIG_INVALID = "tsconfig.json, or a local config it extends, is missing or invalid, so a bare import may be an alias of any path. Fix the tsconfig, or import by a relative path.";

// The closed primitive vocabulary mirrors types.ts `Impl` and schema/check.v1.json. analyze
// evaluates EVALUATED here; the others have one other home and are skipped on purpose:
// layer-edge and banned-import in checkImports below, placement in placement(), fitness in the
// fitness gate. node-pin is evaluated here and also carries a fitness requirement.
// Anything outside the vocabulary is a hand-edited or mistyped lock: fail closed
// (throw) instead of silently never evaluating the rule.
const NODE_PRIMITIVES: readonly string[] = ["metric", "drizzle-bounded-select", "interval-cleanup", "react-index-key", "credential-literal", "python-legacy"];
const EVALUATED_PRIMITIVES: readonly string[] = ["diff", "typescript-fact", "sibling-test", "required-import", "churn-ratchet", "forbidden-path", "dependency-pin", "node-pin", ...NODE_PRIMITIVES];
const IMPORT_PRIMITIVES: readonly string[] = ["layer-edge", "banned-import", "drizzle-bounded-select"];
const KNOWN_PRIMITIVES: ReadonlySet<string> = new Set([...EVALUATED_PRIMITIVES, "layer-edge", "banned-import", "placement", "fitness", "adr-touch"]);
const compiled = new WeakMap<PatternConfig, Partial<Record<Grammar, Compiled>>>();

// state null: the file does not exist in this state; only the diff rules have something to count
// (0). A caller that already parsed the text hands over its Parsed, so the file is parsed once.
// `host.now` times the regexes that can give up (match.ts).
export function analyze(lock: Lock, phase: Phase, rel: string, state: string | Parsed | null, host: Host): Analysis | Form {
  const gated = new Map<string, Severity>();
  const rules = (inScope(lock, rel) ? applicable(lock, phase, rel, host) : []).filter((rule) => {
    const severity = ruleSeverity(rule, rel, host);
    if (severity === null) return false;
    gated.set(rule.id, severity);
    return true;
  });
  const p = typeof state !== "string" ? state : grammarOf(rel) !== null ? parse(rel, state) : null;
  const text = typeof state === "string" ? state : state?.text ?? null;
  const found: Violation[] = [];
  const counts: Record<string, number> = {};
  const sizes: NonNullable<Analysis["sizes"]> = {};
  const markerSites: NonNullable<Analysis["markerSites"]> = {};
  const report = (r: LockRule, line: number, symbol: string, measured: number | null = null, limit: number | null = null): Violation => {
    const v: Violation = { rule: r.id, path: rel, line, symbol, measured, limit, atSessionStart: null, severity: gated.get(r.id) ?? r.severity };
    found.push(v);
    return v;
  };
  const measurements: Measurements = { report };
  for (const r of rules) {
    const impl = r.impl;
    if (impl.kind === "primitive" && !KNOWN_PRIMITIVES.has(impl.primitive)) throw new Error(`unknown primitive "${impl.primitive}" in rule ${r.id}: refusing to skip it silently`);
    if (impl.kind === "primitive" && !EVALUATED_PRIMITIVES.includes(impl.primitive)) continue;
    const form = readable(host, r, () => ruleProgress(host, r, (): Form | null => {
      if (impl.kind === "pattern") {
        const g = grammarOf(rel);
        const form = p && g && matched(r, impl.patterns[g === "tsx" ? "typescript" : g] ?? [], p, host, report);
        if (form) return form;
      } else if (impl.primitive === "typescript-fact") {
        if (impl.fact === "tsconfig") {
          if (text !== null) for (const hit of tsconfigFindings(rel, text, host.read)) {
            const found = report(r, hit.line, MODULE);
            if (hit.warn) found.severity = "warn";
          }
        } else if (p) for (const node of typescriptFactNodes(impl.fact, p)) report(r, node.startPosition.row + 1, symbolOf(node));
      } else if (impl.primitive === "diff") {
        if (impl.count === "import-cycles") {
          const cycles = p ? importCycles(lock, r, p, host) : { size: 0, sites: [] };
          counts[r.id] = cycles.size;
          markerSites[r.id] = cycles.sites;
        } else {
          const sites = impl.count === "markers" && text !== null ? markerLocations(rel, text, r.params.markers as string[], p, lock.generatedMarkers) : [];
          const n = impl.count === "markers" ? sites.length : count(impl.count, p, host);
          if (typeof n !== "number") return n;
          counts[r.id] = n;
          if (impl.count === "markers" && text !== null) markerSites[r.id] = sites;
        }
      } else if (impl.primitive === "churn-ratchet") {
        if (text !== null) {
          const fn = p ? longestFunction(p) : { lines: 0, line: 1 };
          sizes[r.id] = { file: nonBlankLines(text), fn: fn.lines, fnLine: fn.line };
        }
      } else if (impl.primitive === "sibling-test") {
        if (!hasSiblingTest(rel, host.read)) report(r, 1, MODULE);
      } else if (impl.primitive === "required-import") {
        const specifiers = r.params.specifiers;
        if (p && Array.isArray(specifiers) && specifiers.every((item) => typeof item === "string") && !importsFeatureFlag(p, specifiers)) report(r, 1, MODULE);
      } else if (impl.primitive === "forbidden-path") {
        const globs = Array.isArray(r.params.globs) ? r.params.globs.filter((glob): glob is string => typeof glob === "string") : [];
        if (text !== null && globs.some((glob) => matches(glob, rel))) report(r, 1, MODULE);
      } else if (impl.primitive === "node-pin") {
        if (text !== null) for (const hit of staleNodePins(rel, text, impl.releases)) {
          const found = report(r, hit.line, hit.floor);
          found.severity = "warn";
          found.detail = nodePinDetail(hit.floor);
        }
      } else if (p) measureRule(r, p, host, measurements);
      // The pin runs on raw text, which has no parse. It stays in this return so the function
      // stays at the length it already had; a new statement here is a new clean-code warning.
      return impl.kind === "primitive" && impl.primitive === "dependency-pin" ? (reportDependencyPin(r, rel, text, report), null) : null;
    }));
    if (form) return form;
  }
  const importRules = rules.filter(r => isImportRule(r) && !(r.impl.kind === "primitive" && r.impl.primitive === "drizzle-bounded-select"));
  const form = p && importRules.length ? checkImports(lock, p, importRules, host, report) : null;
  if (form) return form;
  const named = rules.some((r) => r.impl.kind === "pattern" || (r.impl.kind === "primitive" && NODE_PRIMITIVES.includes(r.impl.primitive)));
  // Body hashes only when the ratchet has a violation to follow across a rename, move or extraction:
  // a "before" with none frees nothing, and an "after" with none claims nothing.
  const watchesChurn = rules.some((rule) => rule.impl.kind === "primitive" && rule.impl.primitive === "churn-ratchet");
  const analysis: Analysis = {
    get symbols() { return p ? (named ? symbols(p) : [MODULE]) : []; },
    violations: found, counts, sizes, markerSites,
    ...(watchesChurn ? { commits: host.commits?.(rel) ?? null } : {}),
    get symbolBodies() { return p?.root && found.length > 0 ? symbolBodies(p) : {}; },
    astHash: p && host.hash !== false ? astHash(p) : null,
  };
  return analysis;
}

interface Measurements { report: Report; functions?: ReturnType<typeof functions> }

// fn.lines and fn.params share one fact pass; node primitives report their own sites.
function measureRule(rule: LockRule, parsed: Parsed, host: Host, measurements: Measurements): void {
  const impl = rule.impl;
  if (impl.kind !== "primitive") return;
  const { report } = measurements;
  if (impl.primitive === "metric") {
    if (impl.metric === "control.nesting") metric(rule, nestings(parsed), report, (line) => suggestNestingFix(parsed, line));
    else if (impl.metric === "class.publicMethods") metric(rule, classes(parsed).map(c => ({ ...c, measured: c.publicMethods, own: null })), report);
    else if (impl.metric === "file.lines") metric(rule, [{ symbol: MODULE, line: 1, measured: fileMeasure(parsed), own: null }], report);
    else if (impl.metric === "file.publicExports") {
      const found = publicExports(parsed);
      metric(rule, [{ symbol: MODULE, line: found.line, measured: found.count, own: null }], report);
    } else if (impl.metric === "heritage.depth") metric(rule, heritageDepths(parsed, host.read), report);
    else metric(rule, owned(measurements.functions ??= functions(parsed)).filter((f) => impl.metric === "fn.lines" ? !f.test : !(f.callback && exemptsCallbacks(rule))).map(f => ({ ...f, measured: impl.metric === "fn.lines" ? f.lines : countsNamedOnce(rule) ? f.named ?? f.params : f.params })), report, impl.metric === "fn.lines" ? (line, max) => suggestFunctionSplit(parsed, line, max) : undefined);
    return;
  }
  if (impl.primitive === "python-legacy") {
    for (const hit of pythonLegacyHits(parsed, host.read, String(rule.params.api ?? ""))) {
      const found = report(rule, hit.node.startPosition.row + 1, symbolOf(hit.node));
      if (hit.severity === "deny") found.severity = "deny";
    }
    return;
  }
  const nodes = impl.primitive === "drizzle-bounded-select" ? unboundedDrizzleSelects(parsed, host)
    : impl.primitive === "interval-cleanup" ? intervalsWithoutCleanup(parsed)
    : impl.primitive === "react-index-key" ? reactIndexKeys(parsed)
    : impl.primitive === "credential-literal" ? credentialLiterals(parsed) : [];
  for (const node of nodes) report(rule, node.startPosition.row + 1, symbolOf(node));
}

// Rules whose findings depend on other files, for unchanged-importer review.
export function isImportRule(r: LockRule): boolean {
  return r.impl.kind === "primitive" && IMPORT_PRIMITIVES.includes(r.impl.primitive);
}

// created: the file did not exist before this change; current: its content before it (null if new).
// A file without a grammar inside a layer escapes only when it is code: params.extensions lists the
// languages, "" standing for no extension (O34); a stylesheet, a README or an image is not denied.
interface PlacementInfo { phases: Set<Phase>; rules: LockRule[]; covering: LockRule[] }
const PLACEMENT_INFO = new WeakMap<Lock, PlacementInfo>();

function placementInfo(lock: Lock): PlacementInfo {
  let info = PLACEMENT_INFO.get(lock);
  if (!info) {
    const rules = lock.rules.filter((r) => r.impl.kind === "primitive" && r.impl.primitive === "placement");
    const covering = lock.rules.filter((r) => r.impl.kind === "pattern" || (r.impl.kind === "primitive" && (r.impl.primitive === "metric" || IMPORT_PRIMITIVES.includes(r.impl.primitive) || NODE_PRIMITIVES.includes(r.impl.primitive))));
    info = { phases: new Set(rules.flatMap((r) => r.phases)), rules, covering };
    PLACEMENT_INFO.set(lock, info);
  }
  return info;
}

export function placement(lock: Lock, phase: Phase, rel: string, created: boolean, current: string | null): Violation[] {
  // Request drafts are the agent-writable exception under a protected, usually excluded, .pregate/.
  if (matches(REQUESTS, rel)) return [];
  const info = placementInfo(lock);
  if (!info.phases.has(phase)) return [];
  const rules = running(lock, phase, rel, info.rules).flatMap((r) => r.impl.kind === "primitive" && r.impl.primitive === "placement" ? [[r, r.impl.cases] as const] : []);
  if (rules.length === 0) return [];
  const excluded = lock.scope.exclude.some((glob) => matches(glob, rel));
  const grammar = grammarOf(rel);
  const foreign = grammar === "python" || grammar === "go" || grammar === "rust";
  const needsUnparsed = rules.some(([, cases]) => cases.includes("no-language-pack-in-layer"));
  const covered = !needsUnparsed || info.covering.some((r) => languageApplies(r, rel) && applies(r, rel));
  const unparsed = needsUnparsed && layerOf(lock, rel) !== null && (grammar === null || (foreign && !covered));
  const ext = /\.([^./]+)$/.exec(rel)?.[1]?.toLowerCase() ?? "";
  const needsGenerated = rules.some(([, cases]) => cases.includes("edit-generated-or-excluded")) && !created && !excluded && current !== null;
  const generated = needsGenerated && markerLocations(rel, current, lock.generatedMarkers, null, lock.generatedMarkers).length > 0;
  const hit = (r: LockRule, c: Placement): boolean => c === "new-in-exclude" ? created && excluded
    : c === "edit-generated-or-excluded" ? !created && (excluded || generated)
    : unparsed && (r.params.extensions as string[]).includes(ext);
  return rules.flatMap(([r, cases]) => {
    const placed = cases.find((c) => hit(r, c));
    return placed === undefined ? [] : [{ rule: r.id, path: rel, line: 1, symbol: MODULE, measured: null, limit: null, atSessionStart: null, severity: r.severity, placed }];
  });
}

// The rules that run on `rel` in this phase: PREGATE's, not ArkGate's, and whose paths take it in.
function running(lock: Lock, phase: Phase, rel: string, rules: readonly LockRule[] = lock.rules): LockRule[] {
  return rules.filter((r) => r.phases.includes(phase) && !lock.ownedByArkgate.includes(r.id) && applies(r, rel) && languageApplies(r, rel));
}

// Primitives evaluated outside analyze(): file placement (review), project fitness (fitness gate)
// and architectural change guards (adrTouch). Filter them before path/severity checks: a lock with
// dozens of fitness requirements would otherwise match every rule's globs for every file.
const OUTSIDE_ANALYZE = new Set(["fitness", "placement", "adr-touch"]);
const ANALYZED_RULES = new WeakMap<Lock, LockRule[]>();
function analyzedRules(lock: Lock): LockRule[] {
  let rules = ANALYZED_RULES.get(lock);
  if (!rules) {
    rules = lock.rules.filter((rule) => rule.impl.kind === "pattern" || (rule.impl.kind === "primitive" && !OUTSIDE_ANALYZE.has(rule.impl.primitive)));
    ANALYZED_RULES.set(lock, rules);
  }
  return rules;
}

// Whether a rule of this phase can read the text of `rel`. The other rules judge the path alone, so
// an edit whose result is unknown still gets their complete answer.
const PATH_ONLY: ReadonlySet<string> = new Set(["forbidden-path", "sibling-test"]);
export function readsText(lock: Lock, phase: Phase, rel: string): boolean {
  return running(lock, phase, rel, analyzedRules(lock)).some(({ impl }) => impl.kind === "pattern"
    || (impl.primitive === "diff" && impl.count === "markers" ? markersRead(rel) : !PATH_ONLY.has(impl.primitive)));
}

// params.minNode is the first Node.js major a removal or deprecation applies to. The rule stays
// quiet when the project does not declare that major, or when any pin still allows an older one.
function applicable(lock: Lock, phase: Phase, rel: string, host: Host): LockRule[] {
  const rules = running(lock, phase, rel, analyzedRules(lock));
  if (!rules.some((rule) => typeof rule.params.minNode === "number")) return rules;
  const major = declaredNodeMajor(rel, host.read);
  return rules.filter((rule) => {
    const min = rule.params.minNode;
    return typeof min !== "number" || (major !== null && major >= min);
  });
}

// A pack versionGate reads the nearest package.json. It composes with the TypeScript `when` gate:
// either one can keep the rule quiet. Placement has no file read, so it keeps the alias severity.
function ruleSeverity(rule: LockRule, rel: string, host: Host): Severity | null {
  const base = gatedSeverity(rule, rel, host.read);
  const gate = rule.versionGate;
  if (base === null || gate === undefined) return base;
  if (versionGateMatches(host.read, rel, gate)) return gate.severity;
  return gate.unmatched === "skip" ? null : base;
}

// Reports every match of a pattern rule except those `params.allow` declares pure; a regex that gave
// up voids the whole search.
function matched(r: LockRule, configs: PatternConfig[], p: Parsed, host: Host, report: Report): Form | null {
  const allow = (r.params.allow as string[] | undefined) ?? [];
  let cacheComponents: boolean | undefined;
  const enabled = (): boolean => cacheComponents ??= cacheComponentsEnabled(host.read);
  for (const c of configs) {
    if (!current(c, p.rel, host.read)) continue;
    if (c.when !== undefined && (c.when.cacheComponents === "on") !== enabled()) continue;
    const hits = findAll(p, pattern(c, grammarOf(p.rel)!), host.now);
    if (!Array.isArray(hits)) return hits;
    for (const m of hits) if (!pure(m.node, allow)) report(r, m.node.startPosition.row + 1, symbolOf(m.node));
  }
  return null;
}

// Pattern counts use the same matcher as ordinary pattern rules; marker counts share their sites.
function count(what: Extract<Extract<Impl, { primitive: "diff" }>["count"], { pattern: PatternConfig }>, p: Parsed | null, host: Host): number | Form {
  if (p && !current(what.pattern, p.rel, host.read)) return 0;
  if (p && what.pattern.when !== undefined && (what.pattern.when.cacheComponents === "on") !== cacheComponentsEnabled(host.read)) return 0;
  const hits = p ? findAll(p, pattern(what.pattern, grammarOf(p.rel)!), host.now) : [];
  return Array.isArray(hits) ? hits.length : hits;
}

// `since` stays quiet until the package is known to be at least that version.
// `until` stays quiet unless the package is known to allow a version below that one.
// Missing or unreadable evidence stays quiet for either gate.
function current(c: PatternConfig, rel: string, read: Read): boolean {
  if (c.since !== undefined && !dependencySatisfies(read, rel, c.since)) return false;
  if (c.until !== undefined && !dependencyBelow(read, rel, c.until)) return false;
  return true;
}

// params.allow names qualified references a project declares pure: a match is allowed when the member
// chain it heads (Bun.Glob in new Bun.Glob(x).match(p)) reaches an entry; bracket access never does.
function pure(n: Node, allow: string[]): boolean {
  if (!allow.length) return false;
  let name = n.text;
  for (let at = n, up = n.parent; up?.type === "member_expression" && up.childForFieldName("object")?.id === at.id; at = up, up = up.parent) {
    name += `.${up.childForFieldName("property")!.text}`;
    if (allow.includes(name)) return true;
  }
  return false;
}

function pattern(c: PatternConfig, g: Grammar): Compiled {
  const byGrammar = compiled.get(c) ?? {};
  compiled.set(c, byGrammar);
  try { return (byGrammar[g] ??= compilePattern(c, g)); }
  catch (e) { throw new UnreadableRule((e as Error).message); }
}

class UnreadableRule extends Error {}

// One rule this engine cannot read must not stop the others: a host that listens is told, and the
// rule alone is skipped. Every other error, and a host that does not listen, still throws.
function readable(host: Host, r: LockRule, run: () => Form | null): Form | null {
  try { return run(); }
  catch (e) {
    if (!(e instanceof UnreadableRule) || host.unread === undefined) throw e;
    host.unread(r.id, e.message);
    return null;
  }
}

type Report = (r: LockRule, line: number, symbol: string, measured?: number | null, limit?: number | null) => Violation;

function reportDependencyPin(rule: LockRule, rel: string, text: string | null, report: Report): void {
  const name = rule.params.package;
  if (text === null || typeof name !== "string") return;
  const line = dependencyPinHit(rel, text, name, pinWindows(rule.params));
  if (line !== null) report(rule, line, MODULE);
}
function ruleProgress<T>(host: Host, r: LockRule, run: () => T): T {
  return host.ruleProgress ? host.ruleProgress(r.id, run) : run();
}
function resolutionProgress<T>(host: Host, run: () => T): T {
  return host.resolutionProgress ? host.resolutionProgress(run) : run();
}

// `exempt` names a function by its own name only: one nested without a name carries its container's
// symbol, and the container comes first in document order.
function metric(r: LockRule, items: { symbol: string; line: number; measured: number; own: string | null }[], report: Report, repairOf?: (line: number, max: number) => string | null): void {
  const max = r.params.max as number;
  const exempt = new Set((r.params.exempt as string[] | undefined) ?? []);
  for (const x of items) if (x.measured > max && !(x.own !== null && exempt.has(x.own))) {
    const v = report(r, x.line, x.symbol, x.measured, max);
    const repair = repairOf?.(x.line, max);
    if (repair) v.repair = repair;
  }
}

// `<callback>` is not a name a function can have: it stands for every function whose parameters another contract fixes.
function exemptsCallbacks(rule: LockRule): boolean {
  return Array.isArray(rule.params.exempt) && rule.params.exempt.includes("<callback>");
}

// `<named-fields>` stands for the fields of an object parameter: the object then counts as one input.
function countsNamedOnce(rule: LockRule): boolean {
  return Array.isArray(rule.params.exempt) && rule.params.exempt.includes("<named-fields>");
}

function owned<T extends { symbol: string }>(fns: T[]): (T & { own: string | null })[] {
  const seen = new Set<string>();
  return fns.map((f) => {
    const own = seen.has(f.symbol) ? null : f.symbol.split(".").pop()!;
    seen.add(f.symbol);
    return { ...f, own };
  });
}

// layer-edge and banned-import share one resolution per import, re-export chains included. In a
// restricted layer (mayImport ≠ ["*"]) an import that cannot be resolved is `unresolvable-import` (§7.2 #12).
function checkImports(lock: Lock, p: Parsed, rules: LockRule[], host: Host, report: Report): Form | null {
  const { read } = host;
  const rel = p.rel;
  const layer = layerOf(lock, rel);
  const restricted = layer !== null && !lock.layers[layer]!.mayImport.includes("*");
  const edgeRules = restricted ? rules.filter((r) => r.impl.kind === "primitive" && r.impl.primitive === "layer-edge") : [];
  const bannedRules = rules.filter((r) => r.impl.kind === "primitive" && r.impl.primitive === "banned-import");
  if (!edgeRules.length && !bannedRules.length) return null;
  const all = resolutionProgress(host, () => host.importsOf ? host.importsOf(rel, p.text).imports : imports(p));
  const grammar = grammarOf(rel);
  if (restricted && ["python", "go", "rust"].includes(grammar!) && all.some((i) => !i.literal)) return { cause: "unresolvable-import", line: all.find((i) => !i.literal)!.line };
  const found = all.filter((x) => x.literal);
  const ts = found.length && (grammar === "typescript" || grammar === "tsx") ? resolutionProgress(host, () => loadTsPaths(read, rel)) : null;
  for (const i of found) {
    const { reached, tooDeep } = reachedEdges(host, rel, i, ts, lock);
    const lost = reached.find((e) => e.to === "unresolved");
    const byTsconfig = ts === "invalid" && lost !== undefined && !/^\.\.?(\/|$)|[?\\]|.#/.test(lost.spec);
    if (restricted && (tooDeep || lost)) return { cause: "unresolvable-import", line: i.line, ...(byTsconfig ? { detail: TSCONFIG_INVALID } : {}) };
    for (const r of bannedRules) {
      ruleProgress(host, r, () => {
        const normalize = ["python", "go", "rust"].includes(grammar!) ? (name: string) => grammar === "rust" ? name.replace(/^::/, "").replaceAll("r#", "") : name : bare;
        const packages = (r.params.packages as string[]).map(normalize);
        // By name even when an alias maps it to a local file: the runtime does not read tsconfig paths.
        if (reached.some((e) => packages.some((pkg) => normalize(e.spec) === pkg || normalize(e.spec).startsWith(pkg + (grammar === "python" ? "." : grammar === "rust" ? "::" : "/"))))) {
          report(r, i.line, MODULE).spec = i.spec;
        }
      });
    }
    for (const r of edgeRules) {
      ruleProgress(host, r, () => {
        const bad = reached.find((e) => typeof e.to === "object" && !allowed(lock, layer!, e.to.rel) && !(e.condition && layerOf(lock, e.to.rel) === null))?.to;
        if (typeof bad === "object") report(r, i.line, MODULE).edge = { from: layer!, to: layerOf(lock, bad.rel), spec: i.spec };
      });
    }
  }
  return null;
}

// Every edge of one import: what it names, then what those modules re-export.
function reachedEdges(host: Host, rel: string, i: { spec: string; base?: string }, ts: ReturnType<typeof loadTsPaths>, lock: Lock): { reached: Edge[]; tooDeep: boolean } {
  const direct = sourceEdges(resolutionProgress(host, () => importEdges(rel, i, ts, host.read)), lock);
  const reached = [...direct], seen = new Set<string>();
  let tooDeep = false;
  for (const { to, condition } of direct) {
    if (typeof to !== "object" || condition || seen.has(to.rel)) continue;
    seen.add(to.rel);
    const chain = resolutionProgress(host, () => reexportTargets(to.rel, ts, host.read, host.importsOf));
    // A workspace package was external before, with no chain at all: a barrel past the caps, or with
    // a re-export that does not resolve, keeps the edges that are known and is not an unresolvable import.
    if (chain !== "too-deep") reached.push(...(to.workspace ? chain.filter((e) => e.to !== "unresolved") : chain));
    else if (!to.workspace) tooDeep = true;
  }
  return { reached, tooDeep };
}

// A `#name` can give the source to one condition and the build output to the others. A file in no layer is
// then that output, and it must not matter whether the project is built: the first source file is the module.
function sourceEdges(edges: Edge[], lock: Lock): Edge[] {
  const layered = (e: Edge): boolean => typeof e.to === "object" && layerOf(lock, e.to.rel) !== null;
  const first = edges.length > 1 ? edges.find(layered) : undefined;
  if (first === undefined || !edges[0]!.spec.startsWith("#") || typeof edges[0]!.to !== "object" || layered(edges[0]!)) return edges;
  return edges.flatMap((e) => e === first ? [{ spec: e.spec, to: e.to }] : typeof e.to === "object" && !layered(e) ? [] : [e]);
}

// fs ≡ node:fs: Node's builtins answer to both names.
function bare(spec: string): string {
  return spec.replace(/^node:/, "");
}

// The core cannot depend on code without a layer (O2).
function allowed(lock: Lock, from: string, rel: string): boolean {
  const to = layerOf(lock, rel);
  return to !== null && (to === from || lock.layers[from]!.mayImport.includes(to));
}
