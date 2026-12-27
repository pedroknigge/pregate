import { openResults, rememberResult, type ResultCache } from "./audit-cache.ts";
import type { Form, Violation } from "./types.ts";

export interface CheckResult { violations: Violation[]; form: Form | null; astHash: string | null }
export type CheckCache = ResultCache<CheckResult>;

// The per-file results of `check --all`, in the same disposable store as the audit's.
export function openCheckCache(root: string, identity: string): CheckCache {
  return openResults("checks", { root, identity, valid: validResult }, false);
}

// A regex that ran out of time on a busy machine can finish on the next run: that is no result.
const SETTLED = new Set(["syntax", "unresolvable-import", "rule-unreadable"]);
export function rememberReview(cache: CheckCache, path: string, hash: string, inputs: Record<string, string | null>, result: CheckResult): void {
  rememberResult(cache, path, hash, inputs, validResult(path, result) && (result.form === null || SETTLED.has(result.form.cause)) ? result : null);
}

function validResult(_path: string, result: unknown): result is CheckResult {
  if (result === null || typeof result !== "object") return false;
  const r = result as CheckResult;
  return Array.isArray(r.violations) && r.violations.every((v) => v !== null && typeof v === "object" && typeof v.rule === "string" && typeof v.path === "string")
    && (r.form === null || (typeof r.form === "object" && typeof r.form.cause === "string" && (r.form.line === null || Number.isInteger(r.form.line))))
    && (r.astHash === null || typeof r.astHash === "string");
}
