import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { approvalDeadline, pendingContract, proposeContract } from "./approval.ts";
import { disabledNotice, enabled, enforcedHere, explicitlyDisabled } from "./consent.ts";
import { bundledBetween, contractDiff, sourceDiff, validateContract, visible } from "./contract.ts";
import { compileHere, evaluationProgress, form, fromDisk, globsOf, grammars, inputOf, type Loaded, locate, locatedForm, lockOf, recompiled, settle, sourceDirs, sourcesOf, verify } from "./contract-diagnostic.ts";
import { blocking, decide, merge } from "./decide.ts";
import { dependencyChangeRelevant, dependencyReviews, dependencyRules, type ImportMemo, memoizedImports, needsDependencyReview } from "./dependencies.ts";
import { openDependencyCache } from "./dependency-cache.ts";
import { scriptControlCause } from "./control.ts";
import { acceptedByEnvironment, loosening, looseningText } from "./loosening.ts";
import { canonical, escapedRoot, findRoot, readTree, samePlace } from "./disk.ts";
import { analyze, placement, readsText } from "./evaluate.ts";
import { cachedAnalysis, checkpointResults, COLLECT_BYTES, saveAuditCache, sourceReader } from "./audit-cache.ts";
import { type CheckResult, openCheckCache, rememberReview, treeReviews } from "./check-cache.ts";
import { causeFix } from "./fix.ts";
import { ruleEnforcements } from "./enforcement.ts";
import { adoptedFitness, fitnessViolations, projectFitness } from "./fitness-command.ts";
import { catFileBytesBatch, git } from "./git.ts";
import { type Call, clock, isCause, json, launcher, LOCK, NOTHING, PRESET, PROTECTED, readText, type Rooted, told, VERSIONS, within } from "./admission.ts";
import { grammarOf } from "./languages.ts";
import { isNodePinFile } from "./node-security-pin.ts";
import { adviseText, denyText, formText, syntaxAdvisory, unresolvedAdvisory, warnText } from "./message.ts";
import { absolutePath, inScope, matches, pathKey, protects, relativePath as relative, REQUESTS, scopeUnder } from "./paths.ts";
import { isDependencyPinFile } from "./package-version.ts";
import { WINDOWS } from "./platform.ts";
import { checkpoint, importReviewProgress } from "./progress.ts";
import { adrTouch, measuresCycles, usesPrimitive } from "./proxy-checks.ts";
import { commitCounts, worktreePaths } from "./proxy-diff.ts";
import { comparedLock, comparesBefore, introduced } from "./ratchet.ts";
import { apply, normalize, window } from "./reconstruct.ts";
import type { Recorded } from "./report.ts";
import { sarifFailure, sarifReport } from "./sarif.ts";
import { validate } from "./schema.ts";
import * as state from "./state.ts";
import { eventFiles, readEvent, sha256, snapshotRoots } from "./state.ts";
import { astHash, errorIn, type Parsed, parse, sfcScript } from "./ts.ts";
import type { Analysis, BaselineRead, CallEvent, Cause, Decision, DisputeMark, Form, Host, Lock, Phase, ProposedChange, Read, Session, Snapshot, Violation } from "./types.ts";
import { accepted, changed, changes, contextFile, type FileState, type Folders, overlaid, type Overlay, owned, projectFolders, reader, revisionReader, snapshotReader, stdinFile, textOf, tracked, workspacePaths } from "./workspace.ts";

export interface Finding { id: string; session: string; folder: string; event: CallEvent }

// An 8.3 short name and the long name are one project. Callers that filter on `event.root`
// would otherwise drop a finding recorded under the other spelling.
export function unifyRoot(records: Recorded[], root: string): Recorded[] {
  return records.map(record => {
    const found = record.event.root;
    if (!found || found === root || !samePlace(found, root)) return record;
    return { ...record, event: { ...record.event, root } };
  });
}
export type CheckMode = { kind: "stdin"; path: string; text: string } | { kind: "staged" } | { kind: "base"; sha: string; ratchet?: boolean; noFitness?: boolean } | { kind: "tree"; noFitness?: boolean };
export interface JudgeContext { beforeRead?: BaselineRead; importsOf?: ImportMemo; changed?: readonly string[]; commits?: (rel: string) => number | null; list?: () => readonly string[]; recordsBefore?: boolean; graph?: Host["graph"] }
export type JudgedFile = Omit<FileState, "before"> & { before: string | null | BaselineRead };
export interface Review { violations: Violation[]; form: Form | null; astHash: string | null; before?: string | null }
interface Planned { c: ProposedChange; abs: string; disk: string | null; current: string | null; r: ReturnType<typeof apply> }
interface Output { format: "agent" | "sarif"; refused: string | null; notes: string[] }
interface Placed extends Planned { beside: boolean }   // a file of a call, and whether an earlier one already has a note
interface DependencyAdmission { contract: Loaded | Cause; importsOf: ImportMemo; beside: boolean }

export const CLEAN: Review = { violations: [], form: null, astHash: null };

// Reports and feedback share the same dated selection and legacy root inference. A session of this
// project can hold events of others: the caller still selects by root.
export function records(root: string, since = 0): Recorded[] {
  return state.projectSessions(root).flatMap(({ session, folder }) => {
    if (!existsSync(join(folder, "events"))) return [];
    let roots: string[] | undefined;
    const legacyRoots = () => roots ??= snapshotRoots(folder);
    return eventFiles(folder, since).map(readEvent).filter((event) => event !== null).map((event) => {
      event.root ??= legacyRoots().filter((r) => event.path?.startsWith(r + "/")).sort((a, b) => b.length - a.length)[0]
        ?? (legacyRoots().length === 1 ? legacyRoots()[0]! : null);
      return { session: WINDOWS ? session.replaceAll("~", ":") : session, event };
    });
  });
}

// The findings a human disputed since `since`, one per call and rule.
export function disputes(root: string, since = 0): DisputeMark[] {
  return state.projectSessions(root).flatMap(({ folder }) => state.disputeMarks(folder))
    .filter((mark) => mark.at >= since && (mark.root === root || samePlace(mark.root, root)));
}

export function findings(root: string): Finding[] {
  return state.projectSessions(root).flatMap(({ session, folder }) => {
    if (!existsSync(join(folder, "events"))) return [];
    return eventFiles(folder).flatMap((file) => {
      const event = readEvent(file);
      return event?.root === root && (event.form !== null || event.violations.length > 0)
        ? [{ id: sha256(`${session}\0${basename(file)}`).slice(0, 24), session: WINDOWS ? session.replaceAll("~", ":") : session, folder, event }] : [];
    });
  }).sort((a, b) => b.event.at - a.event.at || a.id.localeCompare(b.id));
}

export function findingContent(finding: Finding, hash: string): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("Recorded content has an invalid blob hash.");
  const text = readFileSync(join(finding.folder, "blobs", hash), "utf8");
  if (sha256(text) !== hash) throw new Error("Recorded content blob does not match its recorded hash.");
  return text;
}

// ── Evaluation of one file (Pre, Stop, check) ───────────────────────────────────────────

// Placement (no parse) and, in scope, the ratcheted rules. An unchanged file introduces nothing.
export function review(lock: Lock, phase: Phase, f: FileState, read: Read, beforeRead: Read = read, extra: Omit<JudgeContext, "beforeRead"> = {}): Review {
  if (f.from === undefined && f.after !== null && f.before !== null && normalize(f.before) === f.after) return CLEAN;
  const placed = f.after === null ? [] : placement(lock, phase, f.rel, f.base === null || f.from !== undefined, f.base);
  if (!inScope(lock, f.rel)) return { ...CLEAN, violations: placed };
  const j = judge(lock, phase, f, read, { beforeRead, ...extra });
  return { ...j, violations: [...placed, ...j.violations] };
}

// Steps 10 to 13: syntax in the changed window, then analyze both states and keep what is new. The
// "after" is parsed once for both; the "before" runs only the rules the ratchet compares.
export function judge(lock: Lock, phase: Phase, f: JudgedFile, read: Read, context: JudgeContext = {}): Review {
  checkpoint("parse");
  const parsed = f.after === null || grammarOf(f.rel) === null ? null : parse(f.rel, f.after);
  try { return judgeTrees(lock, phase, f, read, context, parsed); }
  finally { parsed?.root.tree.delete(); }
}

function judgeTrees(lock: Lock, phase: Phase, f: JudgedFile, read: Read, context: JudgeContext, parsed: Parsed | null): Review {
  const beforeRead: BaselineRead = context.beforeRead ?? read;
  const { importsOf, list, graph } = context;
  if (parsed !== null) importsOf?.remember(parsed);
  const line = parsed === null ? null : syntaxLine(parsed, f.base);
  checkpoint("rules");
  const dependencies = new Set<string>(), unread = new Map<string, string>();
  const after = line === null ? analyze(lock, phase, f.rel, parsed ?? f.after, { unread: (rule, reason) => unread.set(rule, reason), read: (rel) => { dependencies.add(rel); return read(rel); }, now: clock, hash: false, importsOf, list, graph, commits: context.commits, ...evaluationProgress() }) : null;
  const deferred = typeof f.before === "function";
  const adr = adrTouch(lock, phase, f.rel, context.changed);
  // A clean result needs no "before": no Git process and no second parse. A finding made outside
  // this function still records it.
  if (after !== null && !("cause" in after) && adr.length === 0 && context.recordsBefore !== true && !comparesBefore(lock, after)) {
    return { ...CLEAN, form: unreadForm(unread), ...(typeof f.before === "function" ? {} : { before: f.before }) };
  }
  const primed = deferred || f.before !== null ? beforeRead.prime?.([...(deferred ? [f.rel] : []), ...dependencies]) : undefined;
  if (primed !== undefined) return { ...CLEAN, form: form(primed) };
  const beforeText = typeof f.before === "function" ? f.before(f.rel) : f.before;
  if (deferred && isCause(beforeText)) return { ...CLEAN, form: form(beforeText) };
  if (after === null) return { ...CLEAN, form: { cause: "syntax", line } };
  if ("cause" in after) return { ...CLEAN, form: after };
  const was = f.from ?? f.rel;
  const baseline = beforeText === null ? null : grammarOf(was) === null ? normalize(beforeText) : parse(was, normalize(beforeText));
  try {
    if (baseline !== null && typeof baseline !== "string") importsOf?.remember(baseline);
    const before = baseline === null ? null : analyze(comparedLock(lock, after), phase, was, baseline, { unread: () => {}, read: beforeRead, now: clock, hash: false, importsOf, list, commits: context.commits, ...evaluationProgress() });
    // A "before" that cannot be analyzed counts as absent: all of `after` is new (strict), which the
    // agent can still clear, unlike a deny over text it cannot change.
    const base: Analysis | null = before === null || "cause" in before ? null : before;
    const violations = [...introduced(lock, f.rel, base, after), ...adr];
    return { violations, form: unreadForm(unread), astHash: parsed !== null && violations.length > 0 ? astHash(parsed) : null, before: beforeText };
  } finally {
    if (baseline !== null && typeof baseline !== "string") baseline.root.tree.delete();
  }
}

// The rules this engine could not read, beside the findings of every other rule.
function unreadForm(unread: ReadonlyMap<string, string>): Form | null {
  if (unread.size === 0) return null;
  const rules = [...unread].map(([rule, reason]) => `${rule} (${visible(reason)})`).join("; ");
  return { cause: "rule-unreadable", line: null, said: `this engine cannot read ${rules}, so it was not checked. The other rules were checked. \`pregate update --project --preview\` proposes the repair.` };
}

// A19 + O15: an error that intersects the changed window, or any error when `base` parsed clean.
function syntaxLine(after: Parsed, base: string | null): number | null {
  const changed = window(base === null ? null : sfcScript(after.rel, normalize(base)), after.text);
  if (changed === null) return null;
  const inWindow = errorIn(after, changed);
  if (inWindow !== null || base === null) return inWindow;
  const anywhere = errorIn(after, null);
  if (anywhere === null) return null;
  const before = parse(after.rel, normalize(base));
  try { return errorIn(before, null) === null ? anywhere : null; }
  finally { before.root.tree.delete(); }
}

// ── check: pre-check, pre-commit and CI (§4.5) ────────────────────────────────────

// A forbidden path is not source, so the ordinary tree walk never opens it. When a rule names one,
// `check --all` judges that path too. A diff check already sees it when the change includes it.
// A lockfile is not a grammar, so the ordinary tree walk never opens yarn, pnpm, or bun locks.
// package.json and package-lock.json are already JSON context files. When a pin rule is on,
// the other lockfiles are judged too. A project without that rule keeps the previous walk.
function withDependencyPins(root: string, lock: Lock, files: TreeFile[], folders: Folders): TreeFile[] {
  if (!usesPrimitive(lock, "dependency-pin")) return files;
  const have = new Set(files.map((file) => file.rel));
  const extra = workspacePaths(root, (rel) => !have.has(rel) && isDependencyPinFile(rel) && inScope(lock, rel), undefined, folders);
  return [...files, ...extra.map((rel) => ({ rel, base: null, before: null, after: "" }))];
}

function withForbidden(root: string, lock: Lock, files: TreeFile[], folders: Folders): TreeFile[] {
  const rules = lock.rules.filter((rule) => rule.impl.kind === "primitive" && rule.impl.primitive === "forbidden-path");
  if (!rules.length) return files;
  const have = new Set(files.map((file) => file.rel));
  const extra = workspacePaths(root, (rel) => !have.has(rel) && rules.some((rule) => {
    const globs = Array.isArray(rule.params.globs) ? rule.params.globs.filter((glob): glob is string => typeof glob === "string") : [];
    return globs.some((glob) => matches(glob, rel));
  }), undefined, folders);
  return [...files, ...extra.map((rel) => ({ rel, base: null, before: null, after: "" }))];
}

// A Node pin file is not source, so the ordinary tree walk never opens it. When a node-pin
// rule is active, `check --all` judges that path too. A diff check already sees it when the change includes it.
function withNodePins(root: string, lock: Lock, files: TreeFile[], folders: Folders): TreeFile[] {
  if (!lock.rules.some((rule) => rule.impl.kind === "primitive" && rule.impl.primitive === "node-pin")) return files;
  const have = new Set(files.map((file) => file.rel));
  const extra = workspacePaths(root, (rel) => !have.has(rel) && isNodePinFile(rel), undefined, folders);
  return [...files, ...extra.map((rel) => ({ rel, base: null, before: null, after: "" }))];
}

// Tree checks only need files the contract can judge, plus excluded/layer paths when a CI placement
// rule exists. Skipping unrelated directories avoids walking and reading large fixture trees.
// `unread`: only the path is judged, so its content stays closed. Every other text is read when its
// turn comes and let go after it.
type TreeFile = FileState & { unread?: true };
function treeFiles(root: string, lock: Lock, folders: Folders): TreeFile[] {
  const placement = lock.rules.some((rule) => rule.phases.includes("ci") && rule.impl.kind === "primitive" && rule.impl.primitive === "placement");
  const scope = placement ? { ...lock, scope: { ...lock.scope, include: [...lock.scope.include, ...lock.scope.exclude, ...Object.values(lock.layers).flatMap((layer) => layer.paths)] } } : lock;
  const paths = workspacePaths(root, placement ? contextFile : (rel) => contextFile(rel) && inScope(lock, rel), (dir) => !scopeUnder(scope, dir), folders);
  return paths.map((rel) => ({ rel, base: null, before: null, after: "", ...(placement && !inScope(lock, rel) ? { unread: true as const } : {}) }));
}

// Resolution asks for the same configs and barrels again and again; the rest is not worth keeping.
const READ_CACHE_BYTES = 8 * 1024 * 1024;
export function boundedRead(read: Read): Read {
  const seen = new Map<string, string | null>();
  let bytes = 0;
  return (rel) => {
    if (seen.has(rel)) return seen.get(rel)!;
    const text = read(rel), size = (text?.length ?? 0) * 2;
    if (seen.size < 8192 && bytes + size <= READ_CACHE_BYTES) { seen.set(rel, text); bytes += size; }
    return text;
  };
}

let evaluatorId: string | null = null;
export function checkEvaluator(): string {
  return evaluatorId ??= (require("./embedded.ts") as typeof import("./embedded.ts")).evaluator();
}

// Same evaluation as the hook, without session state or counters, but every cause `blocking` keeps fails;
// whole-tree checks may reuse the disposable per-file result cache in the engine state dir.
export async function check(root: string, m: CheckMode, format: "agent" | "sarif" = "agent"): Promise<{ code: 0 | 1; text: string }> {
  root = canonical(root);
  const failed = (text: string): { code: 1; text: string } => ({ code: 1, text: format === "sarif" ? sarifFailure(VERSIONS.engine, text) : text });
  const loaded = m.kind === "stdin" ? fromDisk(root) : recompiled(root, m.kind === "staged");
  if ("errors" in loaded) return failed(loaded.errors.join("\n"));
  if (m.kind === "tree") Bun.gc(true);
  const folders = projectFolders(root);
  const files = m.kind === "stdin" ? stdinFile(root, m.path, m.text) : m.kind === "tree"
    ? withNodePins(root, loaded.lock, withDependencyPins(root, loaded.lock, withForbidden(root, loaded.lock, treeFiles(root, loaded.lock, folders), folders), folders), folders) : changes(root, m);
  if (isCause(files)) return failed(formText(form(files), null).full);
  const phase: Phase = m.kind === "stdin" ? "pre" : m.kind === "staged" ? "commit" : "ci";
  const disk = reader(root, m.kind === "staged");
  const read: Read = m.kind === "stdin" ? (rel) => rel === m.path ? normalize(m.text) : disk(rel) : disk;
  const revision = m.kind === "base" ? git(root, ["merge-base", m.sha, "HEAD"])?.trim() ?? null : "HEAD";
  const before = m.kind === "tree" ? () => null : revisionReader(root, revision);
  // Non-stdin contract bytes were already compared with the compiler's complete output.
  // They are policy data, not source containing the suppression strings that policy defines.
  const wantsAdr = usesPrimitive(loaded.lock, "adr-touch");
  const diff = !wantsAdr || m.kind === "tree" ? undefined : m.kind === "stdin" ? worktreePaths(root) : files.flatMap((f) => f.from === undefined ? [f.rel] : [f.rel, f.from]);
  const diffPaths = diff === undefined || diff === null ? undefined : [...new Set([...diff, ...files.map((f) => f.rel)])];
  const commits = usesPrimitive(loaded.lock, "churn-ratchet") ? commitCounts(root) : undefined;
  let listed: readonly string[] | undefined;
  const list = () => listed ??= workspacePaths(root, undefined, undefined, folders);
  // Whole-tree results depend on the texts each analysis read, except for the rules that read history.
  const tree = m.kind === "tree" ? sourceReader(root, folders, { file: Infinity, cache: READ_CACHE_BYTES }) : null;
  const lasting = tree !== null && !["adr-touch", "churn-ratchet"].some((primitive) => usesPrimitive(loaded.lock, primitive));
  const cyclic = lasting && measuresCycles(loaded.lock), identity = lasting ? sha256(JSON.stringify([checkEvaluator(), loaded.hash, phase])) : "";
  const cache = lasting && !cyclic ? openCheckCache(root, identity) : null;
  const items = files.filter((f) => m.kind === "stdin" || (f.rel !== PRESET && f.rel !== LOCK));
  const reviews: (Review & { rel: string })[] = [];
  const changedFiles = new Set(files.map((f) => f.rel));
  const needsDependencies = m.kind !== "tree" && needsDependencyReview(loaded.lock, phase, changedFiles);
  const importsOf = memoizedImports(!needsDependencies);
  const source = tree?.read ?? boundedRead(disk), graph: Host["graph"] = tree === null ? undefined : new Map();
  let parsedBytes = 0;
  const whole = cyclic && !items.some((f) => (f as TreeFile).unread === true)
    ? treeReviews(root, identity, [list(), items.map((f) => [f.rel, tree!.hashOf(f.rel)])], tree!.hashOf) : null;
  if (whole?.found) reviews.push(...whole.found as (CheckResult & { rel: string })[]);
  for (const f of whole?.found ? [] : items) {
    const inputs: Record<string, string | null> = whole?.inputs ?? Object.create(null);
    let hash: string | null = null, read = source;
    const unread = (f as TreeFile).unread === true;
    if (tree !== null && !unread) {
      const content = tree.load(f.rel);
      hash = content?.hash ?? null;
      const hit = cache === null || hash === null ? null : cachedAnalysis(cache, f.rel, hash, tree.hashOf);
      if (hit) { reviews.push({ rel: f.rel, ...hit }); continue; }
      f.after = content?.text() ?? null;
      read = (rel) => { const text = source(rel); inputs[rel] = tree.hashOf(rel); return text; };
    }
    if (!unread) await grammars();
    const result = review(loaded.lock, phase, f, read, before, { changed: diffPaths, commits, list, graph, importsOf });
    reviews.push({ rel: f.rel, ...result });
    if (cache !== null && hash !== null) {
      rememberReview(cache, f.rel, hash, inputs, result);
      if (tree!.stable()) checkpointResults(cache);
    }
    // WASM tree-sitter wrappers and the pattern tree are short-lived per file; explicit periodic
    // collection bounds peak RSS in bulk checks without waiting for the young-generation limit.
    if (grammarOf(f.rel) !== null && (parsedBytes += f.after?.length ?? 0) > COLLECT_BYTES) { parsedBytes = 0; Bun.gc(true); }
    f.after = null;
  }
  if (cache !== null && tree!.stable()) saveAuditCache(cache);
  if (whole?.found === null && tree!.stable()) whole.save(reviews);
  const paths = m.kind === "staged" ? changed(root, ["ls-files", "-z", "--", "."]) ?? [] : [];
  if (needsDependencies) {
    checkpoint("dependency-review");
    // One Git process for the baselines of all changed files, not one for each.
    (before as BaselineRead).prime?.([...changedFiles]);
    reviews.push(...importReviewProgress(dependencyRules(loaded.lock, phase).map(rule => rule.id), () =>
      dependencyReviews(() => m.kind === "staged" ? owned(root, paths, tracked) : owned(root, workspacePaths(root, undefined, undefined, folders), tracked, folders), { lock: loaded.lock, phase, changed: changedFiles, read, before, now: clock,
        cache: openDependencyCache(root), ...evaluationProgress(),
        ...(m.kind === "staged" ? {} : { identity: (rel: string) => relative(root, canonical(join(root, rel))) }) })));
  }
  // Evidence lives in local state, which a fresh CI runner does not have. The job that made it runs
  // project code, so it cannot be this one: `--no-fitness` says what it leaves there and judges the rest.
  const separate = (m.kind === "base" || m.kind === "tree") && m.noFitness === true;
  const deferred = separate ? adoptedFitness(loaded.lock, phase) : 0;
  const fitness = phase === "pre" || separate ? [] : projectFitness(root, loaded.lock, phase,
    m.kind === "staged" ? (rel) => catFileBytesBatch(root, [`:./${rel}`])?.[0] ?? null : undefined, m.kind === "staged" ? paths : undefined);
  reviews.push({ rel: ".pregate/preset.json", ...CLEAN, violations: fitnessViolations(loaded.lock, fitness) });
  // A looser contract fails the check against the base revision only: that is the pull request,
  // where a reviewer accepts it. A local commit carries it there and is told, not refused.
  // Only the ratchet holds a looser contract: `check --ratchet --base <sha>`, which CI runs. A plain
  // `check` and the pre-commit check say it in a note and judge the rules.
  const ratchet = m.kind === "base" && m.ratchet === true;
  const contract = m.kind === "staged" || m.kind === "base" ? refusedLoosening(root, ratchet ? "base" : "staged", loaded, before, read) : null;
  const notes = [...(ratchet || contract === null ? [] : [contract]),
    ...(deferred === 0 ? [] : [`PREGATE NOTE fitness: ${deferred} adopted assertion${deferred === 1 ? "" : "s"} not judged here (--no-fitness); left to the separate job that runs \`pregate fitness run --all\`.`])];
  return report(loaded, reviews, phase, { format, refused: ratchet ? contract : null, notes });
}

// A contract loosened since the last commit (staged) or the base revision (CI), unless the exact
// digest is in PREGATE_ACCEPT_CONTRACT. No record on this machine accepts or refuses one.
function refusedLoosening(root: string, where: "staged" | "base", loaded: Loaded, before: Read, read: Read): string | null {
  // The base side is the contract that was in effect there. Its lock file may be missing, behind
  // its preset, or from another engine version, so the base preset is compiled the way the head is.
  const basePreset = before(PRESET);
  const compiledBase = basePreset === null ? null : compileHere(basePreset, sourcesOf(root));
  const baseLock = compiledBase !== null && !("errors" in compiledBase) ? compiledBase.text : before(LOCK);
  const found = loosening({ lockText: baseLock, presetText: basePreset }, { lock: loaded.lock, hash: loaded.hash, presetText: read(PRESET) });
  if (found === null || acceptedByEnvironment(found.digest)) return null;
  return looseningText(found, where);
}

// Exit 1 for anything blocking: a kept form cause, a blocking violation or a refused loosening;
// advisor and warn only inform. `notes` are said and never change the exit code.
function report(loaded: Loaded, reviews: (Review & { rel: string })[], phase: Phase, out: Output): { code: 0 | 1; text: string } {
  const forms = [...(out.refused === null ? [] : [out.refused]),
    ...reviews.flatMap((r) => (r.form !== null && blocking(loaded.lock, [], r.form.cause, { rel: r.rel, phase }).cause !== null ? [r.form.cause === "rule-unreadable" ? `PREGATE ${r.form.cause}: ${r.form.said}` : formText(r.form, r.rel).full] : []))]
    .filter((text, i, all) => all.indexOf(text) === i); // an unreadable rule says the same for every file
  const found = reviews.flatMap((r) => r.violations);
  const blocked = blocking(loaded.lock, found, null).violations;
  const held = reviews.flatMap((r) => {
    const cause = r.form;
    if (loaded.lock.enforcement !== "advisor" || (cause?.cause !== "syntax" && cause?.cause !== "unresolvable-import")) return [];
    if (blocking(loaded.lock, [], cause.cause, { rel: r.rel, phase }).cause !== null) return [];
    return [cause.cause === "syntax" ? syntaxAdvisory(cause, r.rel).full : unresolvedAdvisory(cause, r.rel).full];
  });
  const code = forms.length > 0 || blocked.length > 0 ? 1 : 0;
  if (out.format === "sarif") return { code, text: sarifReport(loaded.lock, found, forms.length === 0 && held.length === 0, [
    ...forms.map((text) => ({ level: "error" as const, text })), ...held.map((text) => ({ level: "warning" as const, text })),
    ...out.notes.map((text) => ({ level: "note" as const, text })),
  ]) };
  const policies = ruleEnforcements(loaded.lock);
  const advised = found.filter((v) => (policies[v.rule] ?? loaded.lock.enforcement) === "advisor");
  // The CLI pre-check is where "+N more" points, so it lists every finding (rule lines stay capped).
  const ctx = { launcher: launcher(), lockHash: loaded.hash, max: Infinity };
  const text = [
    ...forms,
    ...held,
    denyText(blocked, loaded.lock, 1, "retry", ctx).full,
    adviseText(advised, loaded.lock, ctx, forms.length > 0 || blocked.length > 0).full,
    warnText(found.filter((v) => v.severity === "warn" && (policies[v.rule] ?? loaded.lock.enforcement) !== "advisor"), loaded.lock).full,
  ].filter((t) => t !== "");
  return { code, text: [...(text.length === 0 ? ["PREGATE: no introduced violations."] : text), ...out.notes].join("\n\n") };
}

// Directories that show this hook was started for an enabled project, even when the edited
// path itself is outside that project and the session has not registered a root yet.
function invocationRoots(session: Session): string[] {
  const found = new Set<string>();
  for (const dir of [process.cwd(), process.env.CLAUDE_PROJECT_DIR, process.env.CURSOR_PROJECT_DIR, process.env.GROK_WORKSPACE_ROOT]) {
    if (typeof dir !== "string" || !absolutePath(dir)) continue;
    try {
      if (enforcedHere(dir)) {
        const root = findRoot(canonical(dir), enabled);
        if (root !== null) found.add(root);
      }
    } catch (error) {
      // A path with no existing ancestor is not a project. A symlink loop or any other
      // failure stays a failure: canonical() throws them on purpose.
      if (error instanceof Error && error.message.endsWith(": no existing ancestor")) continue;
      throw error;
    }
  }
  return [...found];
}

// User-level harness settings and the launcher, for a call whose files sit outside every
// enabled root. In-project paths stay on the normal pre-edit path.
function machineEdit(changes: ProposedChange[], paths: string[], startedAt: number): Decision | null {
  const session = changes[0]?.session;
  if (session === undefined) return null;
  // A file already inside an enabled project takes the normal pre-edit path.
  if (paths.every((abs) => findRoot(dirname(abs), enabled) !== null)) return null;
  const sid = state.key(session);
  const known = invocationRoots(session);
  const root = known[0];
  if (root === undefined) return null;
  const globs = globsOf(sid, root, null);
  for (const [i, c] of changes.entries()) {
    const abs = paths[i]!;
    if (findRoot(dirname(abs), enabled) !== null || !protects(abs, globs)) continue;
    const call: Call = { session: c.session, kind: "pre-edit", callId: c.callId, abs, root, rel: relative(root, abs), startedAt };
    return decide(inputOf(call, { ...NOTHING, form: form("protected-path"), protectedPath: true }));
  }
  return null;
}

// ── Pre edit hook (§4.1) ──────────────────────────────────────────────────────────────

// §4.1 steps 4 and 5 for each file of the call, each judged with the others as the call leaves them
// (MH-09), and one answer for all of them. A single file takes the path it always took.
export async function onPreEdit(changes: ProposedChange[]): Promise<Decision> {
  const startedAt = clock();
  const paths = changes.map((c) => canonical(c.path));
  for (const [i, c] of changes.entries()) {
    const abs = paths[i]!;
    // A judged path whose real target leaves every accepted root cannot take the write. Judged by
    // the spelled path: a target out of this root's scope stays out of scope, as before.
    const escaped = escapedRoot(c.path, abs, enabled);
    if (escaped !== null) {
      const rel = relative(escaped, resolve(c.path));
      const contract = lockOf(escaped);
      if (inScope(isCause(contract) ? null : contract.lock, rel)) {
        const call: Call = { session: c.session, kind: "pre-edit", callId: c.callId, abs, root: escaped, rel, startedAt };
        return decide(inputOf(call, PROTECTED));
      }
    }
  }
  // A fresh session has not registered a root yet. The hook was still started from an enabled
  // project (cwd or the harness project variable): user-level harness files and the launcher
  // are protected there, the same paths the shell guard denies.
  const outside = machineEdit(changes, paths, startedAt);
  if (outside !== null) return outside;
  // A human disabled this checkout. Edits here, including harness settings and `.pregate/`, are not
  // judged. A file in a worktree that is still enabled is not this case. The notice comes first,
  // because a disabled checkout is also not `enforcedHere`.
  const outsideEnabled = changes.every((_, i) => findRoot(dirname(paths[i]!), enabled) === null);
  if (changes.length > 0 && outsideEnabled) {
    const disabledEdit = (i: number): boolean => {
      const dir = dirname(paths[i]!);
      const root = findRoot(dir, () => true);
      return root !== null && explicitlyDisabled(root) && findRoot(dir, enabled) === null;
    };
    const cwdRoot = findRoot(canonical(process.cwd()), () => true);
    const cwdDisabled = cwdRoot !== null && explicitlyDisabled(cwdRoot);
    if (cwdDisabled || changes.every((_, i) => disabledEdit(i))) {
      const root = cwdRoot ?? findRoot(dirname(paths[0]!), () => true);
      return told(null, root === null ? "" : disabledNotice(root));
    }
  }
  // A file outside every enabled project, and a hook that was not started from one, is not
  // enforced. Another project this session reached, and a pending review, do not change that.
  // The invocation walk runs only when the file itself is not enforced.
  const session = changes[0]?.session;
  if (paths.every((abs) => !enforcedHere(dirname(abs)))) {
    const invoked = session === undefined ? [] : invocationRoots(session);
    if (invoked.every((dir) => !enforcedHere(dir))) return told(null);
  }
  const planned = changes.map((c, i) => plan(c, paths[i]!));
  const overlay: Overlay = new Map(planned.filter((p) => p.r.status === "exact").map((p) => [pathKey(p.abs), p.r.after]));
  const approved = await contractEdit(planned, overlay, startedAt);
  if (approved !== null) return approved;
  // One contract per root for this call's overlay and dependency review. A later process may
  // reuse the compiled-lock cache; it still compares that text to the lock and never keeps
  // this call's admission for the next one. Before-edit analysis stays uncached (A12).
  const locks = new Map<string, Loaded | Cause>();
  const load = (root: string): Loaded | Cause => {
    if (!locks.has(root)) locks.set(root, lockOf(root));
    return locks.get(root)!;
  };
  const ds: Decision[] = [];
  const importsOf = memoizedImports();
  for (const p of planned) ds.push(await preEdit({ ...p, beside: noted(ds) }, overlay, startedAt, load, importsOf));
  for (const root of [...new Set(planned.map((p) => findRoot(dirname(p.abs), enabled)).filter((r): r is string => r !== null))]) {
    ds.push(...await preDependencies(root, planned, overlay, startedAt, { contract: load(root), importsOf, beside: noted(ds) }));
  }
  return merge(ds);
}

const noted = (ds: Decision[]) => ds.some((d) => d.full !== "");

async function preDependencies(root: string, planned: Planned[], overlay: Overlay, startedAt: number, admission: DependencyAdmission): Promise<Decision[]> {
  const { contract, importsOf, beside } = admission;
  const members = planned.filter((p) => within(root, p.abs));
  if (members.length === 0) return [];
  const c = members[0]!.c;
  const sid = state.key(c.session);
  if (isCause(contract)) return [];
  const changed = new Set(members.flatMap((p) => {
    const rel = relative(root, p.abs);
    const key = pathKey(p.abs);
    const texts = [overlay.has(key) ? overlay.get(key)! : p.disk, p.disk, p.current];
    return texts.some((text) => dependencyChangeRelevant(contract.lock, rel, text, null)) ? [rel] : [];
  }));
  if (!needsDependencyReview(contract.lock, "pre", changed)) return [];
  const loaded = verify(sid, root, contract);
  if (isCause(loaded)) return [];
  const snap = state.ensureSnapshot(sid, root, null);
  if (isCause(snap)) return [];
  await grammars();
  const read = overlaid(root, overlay), before = snapshotReader(sid, snap);
  const primed = before.prime?.([...changed]);
  if (primed !== undefined) return [settle(
    { session: c.session, callId: c.callId, kind: "pre-edit", abs: join(root, [...changed][0]!), root, rel: [...changed][0]!, startedAt },
    { ...NOTHING, lock: loaded.lock, lockHash: loaded.hash, form: form(primed) },
  )];
  checkpoint("dependency-review");
  const reviews = importReviewProgress(dependencyRules(loaded.lock, "pre").map(rule => rule.id), () =>
    dependencyReviews(() => owned(root, workspacePaths(root), accepted(sid)), { lock: loaded.lock, phase: "pre", changed, read, before, now: clock, importsOf, cache: openDependencyCache(root), ...evaluationProgress(),
      identity: rel => relative(root, canonical(join(root, rel))) }));
  const ds: Decision[] = [];
  for (const r of reviews.filter((r) => r.form !== null || r.violations.length > 0)) ds.push(settle(
    { session: c.session, callId: c.callId, kind: "pre-edit", abs: join(root, r.rel), root, rel: r.rel, startedAt, beside: beside || noted(ds) },
    { ...NOTHING, lock: loaded.lock, lockHash: loaded.hash, introduced: r.violations, form: r.form, astHash: r.astHash, after: read(r.rel), before: r.form === null ? before(r.rel) : null, importsOnly: true },
  ));
  return ds;
}

async function contractEdit(planned: Planned[], overlay: Overlay, startedAt: number): Promise<Decision | null> {
  const roots = [...new Set(planned.map((p) => findRoot(dirname(p.abs), enabled)).filter((r): r is string => r !== null))];
  for (const root of roots) {
    const source = sourceDirs(readText(join(root, PRESET)) ?? "").map((d) => resolve(root, d));
    const targets = planned.filter((p) => pathKey(p.abs) === pathKey(join(root, PRESET)) || source.some((dir) => within(dir, p.abs)));
    if (targets.length === 0) continue;
    approvalDeadline();
    const c = targets[0]!.c;
    const call: Call = { session: c.session, kind: "pre-edit", callId: c.callId, abs: targets[0]!.abs, root, rel: null, startedAt };
    if (targets.length !== planned.length || targets.some((p) => p.r.status !== "exact" || p.c.from !== null)) return settle(call, PROTECTED);
    const key = pathKey(join(root, PRESET));
    const text = overlay.has(key) ? overlay.get(key)! : readText(join(root, PRESET));
    if (text === null) return settle(call, PROTECTED);
    await grammars();
    const baseSources = sourcesOf(root, true);
    const result = validateContract({ presetText: text, versions: VERSIONS, now: clock, filesOf: (s) => {
      if (s.kind !== "path") return baseSources(s);
      const dir = resolve(root, s.path);
      const files = existsSync(dir) ? readTree(dir, true) : {};
      for (const p of targets.filter((p) => within(dir, p.abs))) {
        const rel = relative(dir, p.abs);
        if (p.r.after === null) delete files[rel]; else files[rel] = p.r.after;
      }
      return files;
    } });
    if ("errors" in result) {
      const settled = settle(call, PROTECTED);
      const fix = settled.fix ?? causeFix("protected-path", ".pregate/preset.json", null, null);
      const full = `PREGATE: invalid contract change:\n${result.errors.join("\n")}\nFix: ${fix.text}`;
      return { ...settled, full, compact: `PREGATE: invalid contract change. Fix: ${fix.text}`.slice(0, 256), fix };
    }
    const before = lockOf(root);
    const diff = contractDiff(isCause(before) ? null : before.lock, result.lock, bundledBetween(readText(join(root, PRESET)), text));
    const writes = targets.map((p) => ({ path: p.abs, before: p.disk, after: p.r.after }));
    if (nativeApproval(c.session)) {
      pendingContract(root, result.text, targets.map((p) => ({ path: p.abs, after: p.r.after })));
      const full = `${diff.warning ? "WARNING: this may weaken protection.\n" : ""}Approve this validated PREGATE contract change?\n${diff.summary.join("\n")}\n${writes.map((w) => sourceDiff(relative(root, w.path), w.before, w.after)).join("\n\n")}`;
      return { ...told(null), verdict: "ask", contractApproval: true, full, compact: full, notice: full, fix: causeFix("approval", null, null, null) };
    }
    proposeContract({ root, lockText: result.text, baseline: state.sha256((readText(join(root, PRESET)) ?? "") + (readText(join(root, LOCK)) ?? "")), writes });
    const instruction = "PREGATE: review this pending contract inside your harness with `pregate approve --preview`, then follow the displayed human approval route (expires in 24 hours). The agent must not approve it itself.";
    const fix = causeFix("approval", null, null, null);
    return { ...settle(call, PROTECTED), full: `${instruction}\nFix: ${fix.text}`, compact: instruction, notice: instruction, fix };
  }
  return null;
}

function plan(c: ProposedChange, abs: string): Planned {
  const disk = readText(abs);
  const current = c.from === null ? disk : readText(canonical(c.from));
  return { c, abs, disk, current, r: apply(current, c.edit) };
}

async function preEdit(planned: Placed, overlay: Overlay, startedAt: number, load: (root: string) => Loaded | Cause, importsOf: ImportMemo): Promise<Decision> {
  const { c, abs, disk, current, r, beside } = planned;
  const sid = state.key(c.session);
  const located = locate(sid, dirname(abs));
  const root = isCause(located) ? null : located;
  const rel = root === null ? null : relative(root, abs);
  const call: Call = { session: c.session, kind: "pre-edit", callId: c.callId, abs, root, rel, startedAt, beside };
  if (isCause(located)) return settle(call, { ...NOTHING, form: locatedForm(sid, located, dirname(abs)) });
  // MH-17: a session that reached no root has only the machine's files guarded, and writes nothing.
  if (root === null && state.roots(sid).filter((r) => enabled(r)).length === 0) return told(null);
  const loaded = root === null ? null : load(root);
  if (root !== null) {
    const existing = state.snapshot(sid, root);
    if (existing === null || existing === "missing") {
      const snap = state.ensureSnapshot(sid, root, null);
      if (isCause(snap)) return settle(call, { ...NOTHING, form: form(snap) });
    }
  }
  const deleted = c.edit.form === "delete";
  if (rel !== null && !deleted && matches(REQUESTS, rel)) return request(call, r);
  if (protects(abs, globsOf(sid, root, loaded))) return settle(call, PROTECTED);
  if (!deleted && r.after !== null) {
    const control = scriptControlCause(abs, r.after);
    if (control !== null) return settle(call, { ...NOTHING, form: form(control) });
  }
  // No PREGATE root here: nothing to enforce.
  if (root === null || rel === null || loaded === null) return decide(inputOf(call, NOTHING));
  // MH-10: Stop judges what a delete leaves in the tree.
  if (deleted) return settle(call, NOTHING);
  return edit({ ...call, root, rel }, loaded, { disk, current, r }, overlaid(root, overlay), importsOf);
}

// Whether a rule would read the text this edit leaves, on the file itself or through an importer.
function reads(lock: Lock, rel: string): boolean {
  return readsText(lock, "pre", rel) || (contextFile(rel) && needsDependencyReview(lock, "pre", new Set([rel])));
}

// §4.1 steps 6 to 15, for a path below an accepted root.
async function edit(call: Rooted, lockState: Loaded | Cause, f: Omit<Planned, "c" | "abs">, read: Read, importsOf: ImportMemo): Promise<Decision> {
  const sid = state.key(call.session);
  const loaded = verify(sid, call.root, lockState);
  if (isCause(loaded)) return settle(call, { ...NOTHING, form: form(loaded) });
  const known = { ...NOTHING, lock: loaded.lock, lockHash: loaded.hash };
  const scoped = inScope(loaded.lock, call.rel);
  const marked = f.disk !== null && grammarOf(call.rel) !== null && loaded.lock.generatedMarkers.some(marker => f.disk!.includes(marker));
  const excluded = loaded.lock.scope.exclude.some((glob) => matches(glob, call.rel));
  if (marked && (scoped || !excluded)) await grammars();
  const placed = placement(loaded.lock, "pre", call.rel, f.disk === null, f.disk);
  if (!scoped) return settle(call, { ...known, introduced: placed, after: f.r.after });
  if (f.r.after === null && (f.r.status === "tool-will-fail" || reads(loaded.lock, call.rel))) {
    return settle(call, { ...known, form: form(f.r.status === "tool-will-fail" ? "tool-will-fail" : "cannot-reconstruct") });
  }
  // The result is unknown and no rule reads it: the path rules are the whole answer for any text.
  const after = f.r.after ?? normalize(f.current ?? "");
  const snap = state.ensureSnapshot(sid, call.root, null);
  if (isCause(snap)) return settle(call, { ...known, form: form(snap) });
  const before = snapshotReader(sid, snap);
  if (grammarOf(call.rel) !== null) await grammars();
  const memo = needsDependencyReview(loaded.lock, "pre", new Set([call.rel])) ? importsOf : undefined;
  const touched = usesPrimitive(loaded.lock, "adr-touch") ? worktreePaths(call.root) : undefined;
  let listed: readonly string[] | undefined;
  const list = () => listed ??= workspacePaths(call.root);
  const j = judge(loaded.lock, "pre", { rel: call.rel, base: f.current, before, after }, read, { beforeRead: before, importsOf: memo, list, recordsBefore: placed.length > 0,
    changed: touched === undefined || touched === null ? undefined : [...new Set([...touched, call.rel])],
    commits: usesPrimitive(loaded.lock, "churn-ratchet") ? commitCounts(call.root) : undefined });
  return settle(call, { ...known, introduced: [...placed, ...j.violations], form: j.form, astHash: j.astHash, after: f.r.after, before: j.before ?? null });
}

// The agent may write a request and nothing else under .pregate/ (§4.1 step 5).
function request(call: Call, r: Planned["r"]): Decision {
  if (r.after === null) return settle(call, { ...NOTHING, form: form(r.status === "tool-will-fail" ? "tool-will-fail" : "cannot-reconstruct") });
  const valid = validate("request", json(r.after)).length === 0;
  return settle(call, { ...NOTHING, form: valid ? null : form("request-invalid"), after: r.after });
}

export function nativeApproval(session: Session): boolean {
  return !process.env.CI && session.agentId === null
    && session.harness === "claude-code" && session.interactive;
}
