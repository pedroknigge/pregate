import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fixtureLock, patternsOf } from "./compile.ts";
import { canonical, findRoot, writeAtomic } from "./disk.ts";
import { blockedCalls, unsaid } from "./report.ts";
import { equal } from "./schema.ts";
import { grammarOf } from "./languages.ts";
import { eventFiles, markDisputed, projectSessions, readEvent, sha256 } from "./state.ts";
import type { CallEvent, Files, Fixture, RuleLanguage } from "./types.ts";
import { pathKey } from "./paths.ts";

const USAGE = "usage: pregate dispute [--last | <event id>] [--rule <id>]";
interface Told { id: string; folder: string; event: CallEvent; rules: string[] }

// The rules a call told the agent about: a denial, an advisory or a warning. Older events have no
// `told`; there only a denial by a rule is known to have reached the agent.
function rulesTold(event: CallEvent): string[] {
  return event.told ?? (event.verdict === "deny" && event.form === null
    ? [...new Set(event.violations.map((v) => v.rule).filter((rule) => (event.enforcement?.[rule] ?? "enforce") === "enforce"))] : []);
}

function toldCalls(root: string): Told[] {
  return projectSessions(root).flatMap(({ session, folder }) => {
    if (!existsSync(join(folder, "events"))) return [];
    const recorded = eventFiles(folder).flatMap((file) => {
      const event = readEvent(file);
      return event === null ? [] : [{ file, session, event }];
    });
    const blocked = blockedCalls(recorded);
    return recorded.flatMap(({ file, event }) => {
      const rules = event.root === root && event.kind === "pre-edit" && !unsaid(blocked, { session, event }) ? rulesTold(event) : [];
      return rules.length > 0 ? [{ id: sha256(`${session}\0${basename(file)}`).slice(0, 24), folder, event, rules }] : [];
    });
  }).sort((a, b) => b.event.at - a.event.at || a.id.localeCompare(b.id));
}

function content(call: Told, hash: string): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("Recorded content has an invalid blob hash.");
  const path = join(call.folder, "blobs", hash);
  if (!existsSync(path)) throw new Error("The recorded source is gone (pruned storage). Reproduce the finding first.");
  const text = readFileSync(path, "utf8");
  if (sha256(text) !== hash) throw new Error("Recorded content blob does not match its recorded hash.");
  return text;
}

function selection(args: string[]): { id: string | null; rule: string | null } | null {
  let id: string | null = null, rule: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--rule" && rule === null && /^[\w/-]+$/.test(args[i + 1] ?? "")) rule = args[++i]!;
    else if (id === null && (arg === "--last" || /^[0-9a-f]{24}$/.test(arg))) id = arg;
    else return null;
  }
  return { id: id === "--last" ? null : id, rule };
}

export function dispute(args: string[]): { code: number; text: string } {
  const wanted = selection(args);
  if (wanted === null) return { code: 1, text: USAGE };
  const root = findRoot(canonical(process.cwd()), () => true);
  if (root === null) return { code: 1, text: "Dispute needs a repository with a PREGATE preset." };
  const matches = (rule: string) => wanted.rule === null || rule === wanted.rule || rule.endsWith(`/${wanted.rule}`);
  const selected = toldCalls(root).find((c) => (wanted.id === null || c.id === wanted.id) && c.rules.some(matches));
  if (selected === undefined) return { code: 1, text: `No matching finding recorded for this repository. Dispute takes a call that told the agent about a rule${wanted.rule === null ? "" : `; ${wanted.rule} is not in one`}.` };
  const { event } = selected;
  // A dispute says one rule was wrong here. A call that told several leaves the others alone.
  const [rule, ...others] = selected.rules.filter(matches);
  if (others.length > 0) return { code: 1, text: `This call told several rules. Dispute the wrong one:\n${[rule, ...others].map((r) => `  pregate dispute ${selected.id} --rule ${r}`).join("\n")}` };
  if (event.afterSha === null || !event.dispute?.rules.some((r) => r.id === rule)) return { code: 1, text: "This finding has no replayable rule/content record. Reproduce it with the current engine first." };
  return draftDispute(root, selected, rule!, event.afterSha);
}

function draftDispute(root: string, selected: Told, rule: string, afterSha: string): { code: number; text: string } {
  try {
    const after = content(selected, afterSha);
    const before = selected.event.beforeSha ? content(selected, selected.event.beforeSha) : null;
    const files = disputeFixtures(selected, rule, after, before);
    const drafts = join(root, "pregate-drafts");
    if (pathKey(canonical(drafts)) !== pathKey(drafts)) throw new Error("Drafts directory must not redirect through a symlink.");
    mkdirSync(drafts, { recursive: true });
    const dir = canonical(mkdtempSync(join(drafts, `dispute-${selected.id}-`)));
    for (const [path, text] of Object.entries(files)) {
      const dest = join(dir, path);
      mkdirSync(dirname(dest), { recursive: true });
      writeAtomic(dest, text);
    }
    markDisputed(selected.folder, { event: selected.id, rule, root, at: Date.now() });
    return { code: 0, text: `Fixture candidates: ${dir}\nEvent ID: ${selected.id}\nDisputed: ${rule}\nNext: copy the pass/dispute-${selected.id} case into its check's fixtures/pass/ in the rule source checkout. Fix the check until \`pregate rules test .\` passes there, including this new case and all existing fixtures. Use /pregate to propose the corrected rule/pack and preset; activation requires the D27 one-click human approval. The active contract is unchanged.` };
  } catch (error) {
    return { code: 1, text: `Cannot draft dispute: ${(error as Error).message}` };
  }
}

// Candidates assert the human's intended result; they never change the active contract.
function disputeFixtures({ event, id }: Told, disputed: string, after: string, before: string | null): Files {
  const files: Files = {};
  const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
  for (const rule of (event.dispute?.rules ?? []).filter((r) => r.id === disputed)) {
    const check = rule.check.split("@")[0]!;
    const definition = event.dispute?.checks[rule.id];
    if (definition === undefined || `${definition.id}@${definition.version}` !== rule.check) throw new Error("Dispute needs the recorded check definition.");
    const target = [...event.violations, ...(event.warnings ?? [])].find((v) => v.rule === rule.id)?.path;
    if (target === undefined || target.startsWith("/") || target.split("/").some((p) => p === ".." || p === "." || p === "")) throw new Error("Dispute needs a repo-relative target.");
    if (!/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(check)) throw new Error("Dispute needs a valid check ID.");
    const dir = `${check.split("/")[0]}/checks/${check.split("/").slice(1).join("/")}/fixtures/pass/dispute-${id}`;
    const params = { ...rule.params };
    if (patternsOf(definition.impl).some((p) => p.files !== undefined)) delete params.paths;
    const replay = fixtureLock(definition, params, event.dispute!.context).rules[0]!;
    if (!equal(replay.impl, rule.impl) || !equal(replay.params, rule.params)) throw new Error("Recorded check differs from the told rule.");
    const fixture: Fixture = { language: languageOf(target), params, context: event.dispute!.context,
      target, before: before === null ? null : "before/", expect: { verdict: "pass" } };
    files[`${dir}/fixture.json`] = json(fixture);
    files[`${dir}/CHECK.json`] = json(definition);
    files[`${dir}/files/${target}.fixture`] = after;
    if (before !== null) files[`${dir}/before/${target}.fixture`] = before;
    files[`${dir}/NOTE.md`] = `# Disputed finding\n\nEvent: ${id}\nRule: ${rule.id}\nCheck: ${rule.check}\nTarget: ${target}\n\nThe user disputes this finding. Review why this code should pass, then fix the check\nwith this regression case and preserve its existing pass/fail/trap cases.\nDo not weaken the preset or add an exception to make this case pass.\n`;
  }
  return files;
}

// The fixture schema's language family. A manifest or a config file has no grammar and names
// typescript, as the fixtures of those checks do.
function languageOf(target: string): RuleLanguage {
  const grammar = grammarOf(target);
  return grammar === null || grammar === "tsx" ? "typescript" : grammar;
}
