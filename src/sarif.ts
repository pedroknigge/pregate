import { enforcementOf } from "./enforcement.ts";
import { ruleFix } from "./fix.ts";
import { violationMessage } from "./message.ts";
import type { Lock, LockRule, Violation } from "./types.ts";

const SARIF_SCHEMA = "https://json.schemastore.org/sarif-2.1.0.json";
const REPO_URI = "https://github.com/pedroknigge/pregate";

// What the text report says outside its findings: a cause, a refused loosening or a note. SARIF
// carries it as a notification of the invocation, so the file never hides why a check failed.
interface SarifNotice { level: "error" | "warning" | "note"; text: string }

function sarifLevel(lock: Lock, rule: LockRule | undefined, v: Violation): "error" | "warning" | "note" {
  const enforcement = rule ? enforcementOf(lock, rule) : lock.enforcement;
  if (enforcement === "shadow") return "note";
  if (v.severity === "warn" || enforcement === "advisor") return "warning";
  return "error";
}

function descriptor(lock: Lock, rule: LockRule) {
  const enforcement = enforcementOf(lock, rule);
  const level = enforcement === "shadow" ? "note" : rule.severity === "warn" || enforcement === "advisor" ? "warning" : "error";
  const avoid = rule.text.avoid ? `\n\nAvoid: ${rule.text.avoid}` : "";
  return {
    id: rule.id,
    name: rule.check,
    shortDescription: { text: rule.text.why },
    fullDescription: { text: `${rule.text.why} Fix: ${rule.text.fix}` },
    help: { text: `${rule.text.why}\n\nFix: ${rule.text.fix}${avoid}\n\nSource: ${rule.text.source}` },
    defaultConfiguration: { level },
  };
}

export function sarifReport(lock: Lock, violations: Violation[], executionSuccessful = true, notices: SarifNotice[] = []): string {
  const byId = new Map(lock.rules.map((r) => [r.id, r]));
  const results = violations.map((v) => {
    const rule = byId.get(v.rule);
    const msg = violationMessage(v, lock);
    const fix = ` Fix: ${ruleFix(v, lock).text}`;
    return {
      ruleId: v.rule,
      level: sarifLevel(lock, rule, v),
      message: { text: `${msg}${fix}` },
      locations: [{
        physicalLocation: {
          artifactLocation: { uri: v.path, uriBaseId: "%SRCROOT%" },
          region: { startLine: Math.max(1, v.line) },
        },
      }],
    };
  });
  return sarifLog({ version: lock.engine, rules: lock.rules.map((r) => descriptor(lock, r)) }, results, executionSuccessful, notices);
}

// A check that could not judge the project (invalid contract, stale lock, Git failure) has no rules
// and no results. The report is still valid SARIF: the reason is its error notification.
export function sarifFailure(engine: string, text: string): string {
  return sarifLog({ version: engine, rules: [] }, [], false, [{ level: "error", text }]);
}

function sarifLog(driver: { version: string; rules: object[] }, results: object[], executionSuccessful: boolean, notices: SarifNotice[]): string {
  return JSON.stringify({
    $schema: SARIF_SCHEMA,
    version: "2.1.0",
    runs: [{
      tool: {
        driver: {
          name: "PREGATE",
          version: driver.version,
          informationUri: REPO_URI,
          rules: driver.rules,
        },
      },
      invocations: [{
        executionSuccessful,
        ...(notices.length === 0 ? {} : { toolExecutionNotifications: notices.map((n) => ({ level: n.level, message: { text: n.text } })) }),
      }],
      results,
    }],
  }, null, 2);
}
