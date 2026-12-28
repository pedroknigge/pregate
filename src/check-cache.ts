import { cachedAnalysis, openResults, rememberResult, type ResultCache, saveAuditCache } from "./audit-cache.ts";
import { sha256 } from "./state.ts";
import type { BaselineRead, Form, Read, Violation } from "./types.ts";

// `rel`: the file, where one result is about several.
export interface CheckResult { rel?: string; violations: Violation[]; form: Form | null; astHash: string | null }
export type CheckCache = ResultCache<CheckResult>;

// The per-file results of `check --all`, in the same disposable store as the audit's.
export function openCheckCache(root: string, identity: string): CheckCache {
  return openResults("checks", { root, identity, valid: validResult }, false);
}

// A regex that ran out of time on a busy machine can finish on the next run: that is no result.
const SETTLED = new Set(["syntax", "unresolvable-import", "rule-unreadable"]);
export function rememberReview(cache: CheckCache, path: string, hash: string, inputs: Record<string, string | null>, result: CheckResult): void {
  rememberResult(cache, path, hash, inputs, validResult(path, result) && settled(result) ? result : null);
}
function settled({ form }: CheckResult): boolean { return form === null || SETTLED.has(form.cause); }

function validResult(_path: string, result: unknown): result is CheckResult {
  if (result === null || typeof result !== "object") return false;
  const r = result as CheckResult;
  return Array.isArray(r.violations) && r.violations.every((v) => v !== null && typeof v === "object" && typeof v.rule === "string" && typeof v.path === "string")
    && (r.form === null || (typeof r.form === "object" && typeof r.form.cause === "string" && (r.form.line === null || Number.isInteger(r.form.line))))
    && (r.astHash === null || typeof r.astHash === "string") && (r.rel === undefined || typeof r.rel === "string");
}

// One result for the whole tree, for a contract that measures import cycles: the graph is made once for
// all files, so no file alone can name what its result read. Any changed source judges them all again.
const TREE = ".git/pregate-tree";
export interface TreeReviews { found: CheckResult[] | null; inputs: Record<string, string | null>; save(results: CheckResult[]): void }
export function treeReviews(root: string, identity: string, sources: unknown, current: (path: string) => string | null): TreeReviews {
  const cache = openResults<CheckResult[]>("checks", { root, identity, valid: (path, result): result is CheckResult[] =>
    Array.isArray(result) && result.every((one) => validResult(path, one)) }, false);
  const key = sha256(JSON.stringify(sources)), inputs: Record<string, string | null> = Object.create(null);
  return { found: cachedAnalysis(cache, TREE, key, current), inputs,
    save: (results) => {
      rememberResult(cache, TREE, key, inputs, results.every((one) => validResult(TREE, one) && settled(one)) ? results : null);
      saveAuditCache(cache);
    } };
}

// What the end of a turn found in one project, kept for the next one. A session ends many turns, and
// each judges again every file changed since the session began, in every worktree the session reached:
// most of them hold what they held a turn ago. A result is reused while its own texts (`parts`), every
// file its analysis read and every baseline text it read are the same.
export interface KeptReviews {
  results(name: string, parts: unknown[], make: (read: Read, before: BaselineRead) => CheckResult[]): CheckResult[];
  fact(name: string, parts: unknown[], make: () => boolean): boolean;
  save(): void;
}
// No rule reads a path in .git, so these names cannot meet the name of a file.
const BASELINE = ".git/pregate-baseline/";
export const IMPORTERS = ".git/pregate-importers", RESOLUTION = ".git/pregate-resolution/";
// The project's files, and those it owns, as texts that only a result which used them depends on.
export const PROJECT_FILES = ".git/pregate-listed", OWNED_FILES = ".git/pregate-owned";

// `judged`: the files of this turn. The store also holds results of files other sessions changed.
export function keptReviews(root: string, identity: string, read: Read, before: BaselineRead, judged: ReadonlySet<string>): KeptReviews {
  const cache = openResults<CheckResult[] | boolean>("stops", { root, identity, valid: (path, result): result is CheckResult[] | boolean =>
    typeof result === "boolean" || (Array.isArray(result) && result.every((one) => validResult(path, one))) }, false);
  const hashes = new Map<string, string | null>();
  const noted = (path: string, text: string | null): string | null => {
    let hash = hashes.get(path);
    if (hash === undefined) hashes.set(path, hash = text === null ? null : sha256(text));
    return hash;
  };
  let primed = false;
  const hashOf = (path: string): string | null => {
    if (hashes.has(path)) return hashes.get(path)!;
    if (!path.startsWith(BASELINE)) return noted(path, read(path));
    if (!primed) {   // one Git process for all of them; a failure shows again at the read below
      primed = true;
      const wanted = new Set([...cache.available.values()].flatMap(({ path: name, inputs }) =>
        name === IMPORTERS || judged.has(name) ? inputs.map((id) => cache.inputs[id]!.path) : []));
      before.prime?.([...wanted].flatMap((input) => input.startsWith(BASELINE) ? [input.slice(BASELINE.length)] : []));
    }
    return noted(path, before(path.slice(BASELINE.length)));
  };
  const kept = <R extends CheckResult[] | boolean>(name: string, parts: unknown[], make: (inputs: Record<string, string | null>) => R, keep: (result: R) => boolean): R => {
    const key = sha256(JSON.stringify(parts)), hit = cachedAnalysis(cache, name, key, hashOf);
    if (hit !== null) return hit as R;
    const inputs: Record<string, string | null> = Object.create(null), result = make(inputs);
    rememberResult(cache, name, key, inputs, keep(result) ? result : null);
    return result;
  };
  return {
    results: (name, parts, make) => kept(name, parts, (inputs) => {
      const now: Read = (rel) => { const text = read(rel); inputs[rel] = noted(rel, text); return text; };
      const was: BaselineRead = (rel) => { const text = before(rel), path = BASELINE + rel; inputs[path] = noted(path, text); return text; };
      was.prime = before.prime;
      return make(now, was);
    }, (all) => all.every(settled)),
    fact: (name, parts, make) => kept(name, parts, make, () => true),
    save: () => saveAuditCache(cache),
  };
}
