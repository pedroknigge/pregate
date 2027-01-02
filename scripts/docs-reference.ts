import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CAPABILITIES, LANGUAGE_COVERAGE } from "../src/capabilities.ts";
import { INIT_PRESET_NAMES } from "../src/init-presets.ts";
import { evidenceLabel } from "../src/pack-evidence.ts";
import type { Check, RuleRelation } from "../src/types.ts";
import { RATIO_LIMIT, REGRESSION } from "./latency-gate.ts";
import { readmeCatalogBegin, readmeCatalogBlock, readmeCatalogEnd } from "./readme-catalog.ts";

const root = resolve(import.meta.dir, "..");

// localeCompare follows the process locale, so the same tree sorted differently under C than under
// en_US. Fold ASCII letters, then compare code units. That order does not depend on LANG or LC_ALL.
function compareName(a: string, b: string): number {
  const fold = (value: string) => value.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
  const left = fold(a), right = fold(b);
  if (left < right) return -1;
  if (left > right) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
const checking = process.argv.includes("--check");
const marker = "<!-- BEGIN generated reference -->";
const endMarker = "<!-- END generated reference -->";
const categories = JSON.parse(readFileSync(join(root, "schema/source.v1.json"), "utf8")).properties.category.enum as string[];
type Manifest = { id: string; version: string; status: string; invariants: Rule[] };
type Rule = { id: string; check: string; severity: string; defaults: object; why: string; fixHint: string; avoid: string; source: object; relations?: RuleRelation[]; versionGate?: { package: string; range: string; severity: string; unmatched: string } };
type Source = { ns: string; version: string; category?: string };
type Pack = { path: string; source: Source; methodologies: Manifest[]; checks: number; obligations: number; definitions: Map<string, { path: string; data: Check }> };

function json(path: string) { return JSON.parse(readFileSync(join(root, path), "utf8")); }
function pack(path: string): Pack {
  const source = json(`${path}/source.json`) as Source;
  const methodologies = readdirSync(join(root, path, "methodologies")).filter((p) => p.endsWith(".json"))
    .sort().map((p) => json(`${path}/methodologies/${p}`) as Manifest);
  const definitions = new Map(documents(`${path}/checks`, ".json").filter((p) => p.endsWith("/check.json"))
    .map((p) => { const data = json(p) as Check; return [data.id, { path: p, data }] as const; }));
  const obligations = [...definitions.values()].filter(({ data }) => data.impl.kind === "primitive" && data.impl.primitive === "fitness").length;
  return { path, source, methodologies, checks: definitions.size - obligations, obligations, definitions };
}
const packs = readdirSync(join(root, "packs")).filter((p) => existsSync(join(root, "packs", p, "source.json")))
  .sort().map((p) => pack(`packs/${p}`));
const core = pack("catalog");
const engine = json("package.json").version as string;
const usage = readFileSync(join(root, "src/usage.ts"), "utf8").replaceAll("\r\n", "\n").match(/const USAGE = `([\s\S]*?)`;/)![1]!;
const generated = "Generated from the current CLI and source manifests by `bun scripts/docs-reference.ts`. Do not edit this section by hand.";
const dirty: string[] = [];

function emit(path: string, text: string) {
  const before = existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n") : "";
  if (before === text) return;
  if (checking) dirty.push(path);
  else { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
}
function section(path: string, text: string): string {
  const before = readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");
  const start = before.indexOf(marker), end = before.indexOf(endMarker);
  if ((start < 0) !== (end < 0)) throw new Error(`Incomplete generated markers in ${path}`);
  const block = `${marker}\n\n${generated}\n\n${text}\n${endMarker}`;
  const updated = start < 0 ? before.trimEnd() + `\n\n${block}\n` : before.slice(0, start) + block + before.slice(end + endMarker.length);
  emit(path, updated);
  return updated;
}
function methods(p: Pack): string {
  return p.methodologies.map((m) => `\`${m.id}\` (${m.status})`).join(", ");
}
function inventory(): string {
  const count = packs.reduce((n, p) => n + p.checks, 0);
  const definitions = packs.flatMap((p) => [...p.definitions.values()].map(({ data }) => data));
  const fitness = packs.reduce((n, p) => n + p.obligations, 0);
  const metrics = definitions.filter((c) => c.impl.kind === "primitive" && c.impl.primitive === "metric").length;
  const rows = packs.map((p) => `| [${p.source.ns}](../${p.path}/README.md) | ${p.source.category ?? "unclassified"} | ${p.source.version} | ${p.checks} | ${p.obligations} | ${evidenceLabel(p.source.ns)} | ${methods(p)} |`);
  return ["## Bundled library inventory", "", `${packs.length} optional packs; ${count} static checks and ${fitness} project obligations. An obligation checks nothing until a project binds a command. Counts do not measure semantic coverage or precision.`, "",
    "| Family | Count | Evidence needed for enforcement |", "| --- | ---: | --- |",
    `| Project fitness obligations | ${fitness} | Reviewed current project assertions; unbound means UNVERIFIED |`,
    `| Static pattern, import and change checks | ${count - metrics} | Precise applicability, valid alternatives and passing/failing/trap controls |`,
    `| Metrics | ${metrics} | A measured project budget; a threshold is not a universal invariant |`, "",
    "These are implementation counts, not a certified enforce-ready total. Prefer stable conditions to prescribed mechanisms; keep contextual policies optional and heuristics advisory until admitted. See [invariant enforcement criteria](guides/invariant-enforcement.md).", "",
    "| Pack | Category | Version | Checks | Obligations | Evidence | Methodologies and manifest status |", "| --- | --- | --- | ---: | ---: | --- | --- |", ...rows].join("\n");
}
function rule(r: Rule, p: Pack): string {
  const definition = p.definitions.get(r.check);
  if (!definition) throw new Error(`Missing check ${r.check} in ${p.path}`);
  const c = definition.data;
  const languages = c.impl.kind === "pattern" ? Object.keys(c.impl.patterns) : c.languages ?? ["typescript (includes JavaScript)"];
  const fitness = c.impl.kind === "primitive" && c.impl.primitive === "fitness";
  const nodePin = c.impl.kind === "primitive" && c.impl.primitive === "node-pin";
  const guard = c.impl.kind === "primitive" && (c.impl.primitive === "placement" || (c.impl.primitive === "diff" && c.impl.count === "markers"));
  const link = p.path === "catalog" ? `../${definition.path}` : definition.path.slice(p.path.length + 1);
  const gate = r.versionGate
    ? ` Version gate: **${r.versionGate.severity}** when the nearest \`${r.versionGate.package}\` declaration is entirely \`${r.versionGate.range}\`; otherwise ${r.versionGate.unmatched === "skip" ? "the rule does not run" : `severity stays **${r.severity}**`}. A specifier that can still install an older release, or that cannot be read, does not match.`
    : "";
  return [`### ${p.source.ns}/${r.id}`, "", `Check: [\`${r.check}@${c.version}\`](${link}). Default severity: **${r.severity}**.${gate}`, "",
    `Implementation: \`${c.impl.kind === "primitive" ? c.impl.primitive : "pattern"}\`. Phases: ${c.phase.map((v) => `\`${v}\``).join(", ")}.`, "",
    `Languages: ${fitness ? "language-independent project verification" : nodePin ? "language-independent Node.js pin files" : guard ? "language-independent change guard" : languages.map((v) => `\`${v}\``).join(", ")}. Cardinality: \`${c.cardinality}\`. Dimension: \`${c.dimension}\`. Minimum severity: \`${c.minSeverity ?? "none"}\`.`, "",
    r.why, "", `Default parameters: \`${JSON.stringify(r.defaults)}\`.`, "", `**Repair:** ${r.fixHint}`, "",
    `**Scope and limits:** ${r.avoid}`, "", ...relations(r), fitness ? "Check-specific parameter schema (project fitness cannot be narrowed with per-file `paths`, `exclude` or `within`):" : "Check-specific parameter schema (this check also accepts `paths`, `exclude` and intersecting `within` globs):", "",
    "```json", JSON.stringify(c.params, null, 2), "```", "", "Source metadata:", "", "```json", JSON.stringify(r.source, null, 2), "```", ""].join("\n");
}
function relations(r: Rule): string[] {
  if (!r.relations?.length) return [];
  const label = { contradicts: "Contradicts", duplicates: "Duplicates", idiom: "Works against the conventions of" };
  return ["**Interactions when active together:**", "",
    ...r.relations.map((x) => `- ${label[x.kind]} \`${x.with}\`${x.kind === "contradicts" ? " (compiles only once the preset records it in `settled`)" : ""}: ${x.why} Settle: ${x.settle}`), ""];
}
function catalog(p: Pack): string {
  return [`# ${p.source.ns} pack reference`, "", generated, "", `Version: \`${p.source.version}\`. Category: **${p.source.category ?? "unclassified (current core mixes integrity and engineering policies)"}**.`, "",
    "These are manifest defaults. All core rules activate automatically and enforce unless explicitly disabled in the reviewed preset, except the heuristic requirements whose default severity is `warn`: they advise until a reviewed promote or override raises them. Optional packs activate only when selected. `pregate preset show` gives the effective contract. A manifest's `complete` label refers to that manifest, not full library or methodology compliance.", "",
    ...p.methodologies.flatMap((m) => [`## ${m.id}`, "", `Manifest version: \`${m.version}\`. Status: **${m.status}**.`, "", ...m.invariants.map((r) => rule(r, p))])].join("\n");
}
function presets(): string {
  const init = new Set<string>(INIT_PRESET_NAMES);
  const entries = ["catalog/presets", "packs/presets"].flatMap((path) => readdirSync(join(root, path))
    .filter((p) => p.endsWith(".json")).sort().map((p) => ({ path: `${path}/${p}`, data: json(`${path}/${p}`) })));
  return ["## Preset recipes", "",
    `\`guide --preset\` accepts only: ${INIT_PRESET_NAMES.map((n) => `\`${n}\``).join(", ")}. Other JSON files are example contracts (copy or \`preset apply\`; see [preset recipes](../packs/presets/README.md)). \`guide\` starts new projects in advisor mode (the agent sees findings; nothing blocks); \`--enforcement enforce\` blocks and \`--enforcement shadow\` observes silently. Existing projects keep their recorded mode. The legacy \`init --preset\` starts optional rules in shadow when a starter recipe is selected. All ${core.checks} core requirements are active by default; the heuristic requirements among them start advisory (\`warn\`), the rest enforce. Use \`fitness plan\` to group missing evidence and \`fitness bind <id[,id]> ... --preview\` for requirements genuinely covered by one assertion. Unbound requirements stay active and unverified without blocking work, while adopted assertions require current passing evidence. Review effective scope and policy after approval.`, "",
    "| Recipe | `guide --preset` | Recipe enforcement | Methodologies |", "| --- | --- | --- | --- |",
    ...entries.map(({ path, data }) => `| [${data.name}](../${path}) | ${init.has(data.name) ? "yes" : "manual"} | ${data.enforcement ?? "enforce"} | ${data.methodologies.map((m: string) => `\`${m}\``).join(", ")} |`)].join("\n");
}
function documents(path: string, suffix = ".md"): string[] {
  // Fixtures are nearly all the files of a pack, and hold no check and no document.
  return readdirSync(join(root, path), { withFileTypes: true }).filter((p) => p.name !== "fixtures").sort((a, b) => compareName(a.name, b.name))
    .flatMap((p) => p.isDirectory() ? documents(`${path}/${p.name}`, suffix) : p.name.endsWith(suffix) ? [`${path}/${p.name}`] : []);
}
function documentIndex(): string {
  const rows = documents("docs").filter((p) => !p.includes("/_generators/") && p !== "docs/README.md")
    .map((p) => {
      const kind = p.includes("/research/") ? "Dated research/evidence" : p.includes("/inputs/") ? "Original input"
        : p.includes("/pilot/") ? "Pilot record" : p.includes("/examples/") ? "Executable example"
        : p.includes("/benchmarks/") ? "Measurement record"
        : readFileSync(join(root, p), "utf8").includes("\n> **Superseded.**") ? "Historical, superseded" : "Product/reference";
      return `| [${p.slice(5)}](${p.slice(5)}) | ${kind} |`;
    });
  return ["## Complete document index", "", "| Document | Role |", "| --- | --- |", ...rows].join("\n");
}
const commandIntro = ["# Command reference", "", generated, "", "Run `pregate --help --all` for this synopsis. `pregate --help` and `pregate -h` print the seven everyday commands. Options are command-specific; the CLI rejects unknown forms. Each known public command path also accepts a trailing `--help` or `-h`, without other operands or options.", "",
  "```text", usage, "```", "", "## Sections", "", "- [Approval and effects](#approval-and-effects)", "- [Evaluation modes and exit codes](#evaluation-modes-and-exit-codes)", "- [Hook protocol entry points](#hook-protocol-entry-points)", "", "## Approval and effects", "",
  "`guide --preview --full` expands the compact review. `--custom-from-docs` proposes a local data-only pack from explicit documented requirements during new-project setup; it records source provenance, does not invent project tests and requires the same approval. `guide --preview --packs <ns,ns>` can combine migration with selected additions. Discovery includes the entire catalog and reports historical new/changed packs only when the old immutable engine is available. See [guided workflow](features/guided-project-workflow.md) and [using the pregate skill](guides/pregate-skill.md).", "",
  "`fitness plan [--candidates <path>] [--json|--template [--auto]]` groups nonpassing requirements and shows project-authored candidate conditions, controls, assumptions and gaps, without execution or compliance claims. The stdout template has empty commands/inputs by default (`--auto` pre-populates candidate test-slice commands, input globs and assertion counts from repository test files) and needs actual reviewed assertions. `fitness bind --candidates <path> [--only <assertion-id,...>] --preview` prepares different commands in one digest review; selected partial-coverage claims cannot be adopted as complete requirements. The candidate manifest joins the reviewed fingerprint. Existing comma-ID `fitness bind` remains available and accepts a freshness budget with `--max-age-ms`; each selected condition must actually be covered. One invalid selection rejects the whole proposal. See [project fitness](features/project-fitness.md).", "",
  "`session rebase <harness:session-id> --preview` reviews the retained-baseline-to-HEAD diff in a clean committed Git worktree, leaving out files that arrived from a base that existed at session start. Only the human applies its exact digest; original snapshots and events remain. It adopts existing debt, does not prove authorship or fix violations and expires after 24 hours. It counts those arrived files and names committed changes no text diff shows (file mode, symlink, binary bytes). Above 8 MiB of diff it lists each file (status, +/- lines, size), deletions and test changes first and never cut by the 200-file cap, with the `git diff` command to inspect, and the digest binds both sides of every file; above 128 MiB of content it refuses. Changed contract, tree or baseline invalidates it. See [Stop guarantees](features/harness-and-shell-guarantees.md).", "",
  "The guided coordinator is included in 0.0.20. Bare `pregate` opens it only when stdin and stdout are terminals and CI is unset; redirected no-argument input retains hook auto. `guide --json` inspects project state and recommendations without proposals or consent changes. On a new project, `guide --preview` prepares one combined candidate: the contract, the layer map derived from folder names (or the map imported from `ark.config.json` when that file exists, including `coexist.arkgate`), and the rules `compile` can make from `AGENTS.md`, `CLAUDE.md` and `.cursorrules`, plus detected scope, selected packs and repeatable local `--custom-pack` paths. `--layers <layers.json>` replaces that derived map when `ark.config.json` is absent, and repeatable `--compile <proposals.json>` adds rules the agent completed with examples; both join the same review. After a contract exists those two flags are refused, and `layers apply`, `compile apply` and `import arkgate` each prepare their own review. Selection flags require preview and cannot mix with `--json` or `--projects`; `--packs none` skips additional optional packs, retaining recipe policy. When an inferred pack cannot be given one include/exclude scope, `guide --preview --packs <ns,ns>` names the packs this review keeps and omits that pack. `guide --json` includes that scope error and exits 1; inspection still changes nothing. A failure with no contract says that none exists yet, so none was changed. Test apps and fixtures under `packages/<name>/test/` stay inside the owning package, so a nested manifest there does not block onboarding. `guide --projects <path...>` offers one human terminal confirmation of all displayed digests, preflights all candidates, preserves disabled consent and lists later per-project failures for retry. There is no guide --yes. Without a terminal, guide displays next actions; the agent presents choices and prepares a preview, then the human approves its exact digest in this shell. In an interactive Claude Code parent session, or an interactive agy session, the agent may propose that command so the human gets the permission prompt. The agent must not run the approval command in any other session. Successful configuration or activation offers an audit and freeze/repair choices. See [guided workflow](features/guided-project-workflow.md).", "",
  "`ci detect` lists the CI providers configured in the repository. `ci status` reads GitHub commit statuses and check runs for HEAD or `--sha` and fails closed when a required provider is missing, still running, or failing. `ci wait` polls until every required provider has passed or the timeout ends. GitHub Actions is the Pregate workflow check. Vercel is the `Vercel` and `Vercel – <project>` deployment status (Ready passes; Error, Canceled, and a missing status do not). A repository can require either provider or both. See [Vercel CI](guides/vercel-ci.md).", "",
  "In a project with no contract, `pregate enable` sets it up in one step: it prepares the advisor contract that `guide --preview` proposes, shows a short summary (scope, packs, rules, mode) and applies it on the human's `y` or `--yes`. In advisor mode every rule informs and none blocks. That first setup does not scan for folders to leave out. `pregate enable` in a project that already has a contract does: it proposes folders that should stay out of analysis: vendored code, generated output, dependency directories, fixtures and snapshots, minified bundles, git submodules, and directories named by `.gitignore`. Each candidate names a reason and the evidence. Accepting that review appends those globs to `scope.exclude`. `--yes` accepts them only with `PREGATE_UNATTENDED_APPROVAL=1` (`CI` alone does not); otherwise the human answers on a terminal. `pregate audit` repeats the scan and prints new folders with `pregate approve --yes --digest <sha>`, which runs from the harness shell. Audit does not write the contract. `check`, the pre-write gate and audit skip an excluded path through the same scope predicate. Placement still denies creating or editing a file in an excluded folder. See [folders left out of analysis](features/onboarding-scope.md#folders-left-out-of-analysis).", "",
  "`status`, `scan`, `explain`, `preset show`, `preset diagnose`, `preset schema`, `check`, `audit`, `report`, `pack list/show`, `ci`, `doctor` and `--version` inspect or evaluate. Checks and doctor can create local evaluation/canary state. `audit --incremental` reuses content/dependency-validated file results and resumes checkpoints; `--fresh` bypasses reuse and refreshes the disposable local cache. Default audit remains cold. Both cache options preserve full contract validation, fitness evaluation and coverage/exit codes. Cache JSON reports actual reuse, invalidation, checkpoint outcome and limits; see [incremental auditing](features/whole-project-audit.md#incremental-audits-and-checkpoint-resume). `rules test` executes declarative fixtures, never pack-supplied code.", "",
  "`demo [--language python|go|rust|all] [--json]` is included; default `all` runs generated samples through the compiled production binary and its isolated launcher. It needs Git. It creates and deletes its own temporary projects, installation, settings and consent, and never accepts a consumer project path. Automated sample approval is not a human approval test. Existing debt is tolerated by no-new, a new dependency is denied before writing, and a valid repair is accepted. Native tools run only if already present; missing tools are explicitly not verified. Core fitness requirements stay unverified. See [the demo guide](guides/demo.md).", "",
  "Project migration: `update --project --preview` and `pack update --all --preview` use the installed engine to prepare one engine/core/registered-pack review without changing preset, lock or consent. A global update automatically prepares one `update --projects ... --preview` review of every enabled registered project (this machine's consent records, their worktrees and the current project) whose lock pins an older engine; a newer pin is never downgraded. It then removes installed engines that neither the new, previous or running engine nor any registered project or worktree pins; a hook does not need a pruned engine, because any engine version reads any project. When the lock was written by another engine or core version, is behind the preset, or is missing, the engine rebuilds it in memory from `.pregate/preset.json` and judges with that. No hook call is redirected to a pinned engine, and no project needs that review to keep working. The project launcher at `.pregate/bin/` is the exception: it runs the engine the lock names. `update --project --preview` names other registered projects with older pins. The short `status` is three lines: the state (`Pregate is on in <root>: advisor mode. N rules block, M inform.`), a `Needs attention:` or `Note:` line when there is one, and `Next:` with one step. In a directory with no contract it says Pregate is not set up there and names `pregate enable`. `status --verbose` leads with enforced deny rules, advisor or monitor-only rules, unverified requirements (no passing project evidence, or not adopted when no verifier is bound), and harnesses gated versus channels not covered; catalog totals for the lock follow, then the full report. `status --json` adds `mode`. `doctor` prints only errors and warnings by default, then one line that names `--verbose`; the default does not spawn harness versions, query Codex trust or run the runtime canaries. `doctor --verbose` runs them and reports Codex or agy without a binary on PATH as INFO, the scope of each registration and every canary. A missing or stale `/pregate` skill, a bad Claude adapter, or leftover copies is one line, not one per folder. `pregate skills doctor` lists leftover copies; `--fix` moves owned leftovers to trash. `setup` writes the Codex hooks and installs the `pregate-global` plugin so IDE/App surfaces remain protected. `preset diagnose --json` and `preset schema` remain available for invalid contracts; `preset show --json` reads the editable document without asserting admission. See [availability and limits](features/project-update.md).", "",
  "`update --projects <path...> [--preview|--yes [--no-commit]]` prepares explicit existing projects from any directory, deduplicating resolved roots. Default is preview. All paths/candidates preflight before application. Human --yes prepares fresh full reviews and applies exactly those per project through the approval path, preserving disabled consent; later failures can leave earlier successful updates. Each applied project is committed as one contract commit (`--no-commit` opts out) and reported on one Updated/Current/Failed line. With two or more reviews, the preview prints one batch code: the human runs `pregate approve <code>` in this shell, from any directory. A code or `--yes` needs no terminal. In an interactive Claude Code parent session, or an interactive agy session, the agent may propose that command so the human gets the permission prompt. The agent must not run it in any other session. It revalidates every project first and applies none if any changed then; each is then applied and committed on its own like a single approval, and consent never changes. Current contracts are no-ops. This does not download a release. See [multi-project updates](features/project-update.md#update-several-projects-from-one-directory).", "",
  "`audit --jsonl` streams `start` and per-file finding/error records, then an `end` with exit code and aggregate report without a findings array. No `end` means interrupted/failed; an end with code 2 means that a file or the contract could not be judged, or, with `--strict`, that a file or a requirement has no evaluation. Final content/contract and fitness checks remain mandatory. JSONL supports cache flags but rejects `--json` and `--plan`; plans require a complete buffered report. It avoids retaining every finding, not all inventory/cache memory. `audit --sarif` writes the findings as SARIF 2.1.0 with the same exit code; it cannot be combined with `--json`, `--jsonl`, `--full` or `--plan`. See [streaming results](features/whole-project-audit.md#streaming-results).", "",
  "`init --preview`, `preset apply <request.json> --preview` and pack operations with `--preview` prepare a reviewed pending candidate without changing the active contract or consent. Request preview validates the patch and full candidate, displays the diff and binds approval to its digest. Invalid requests preserve any existing pending candidate. Codex 0.166 reports the command working directory. A relative request path resolves there; name a file outside that directory with an absolute path. Pack fetching may populate a local cache. Draft commands and `pack init` write local drafts/scaffolds.", "",
  "`project launcher` and `project hooks --harness claude-code` write reviewed files into the project and nothing into a harness home: `--preview` prepares the review and a human approves it. The launcher at `.pregate/bin/` runs the engine the lock pins from the cache. The hooks go into the project's own `.claude/settings.json`, run that launcher through `$CLAUDE_PROJECT_DIR`, keep every other entry of the file and leave an already registered file byte for byte. They need the launcher first, and they do not enable the project: consent stays `pregate enable`. `doctor --verbose` reports the Claude Code scope as project-local only, global only, both (each call is evaluated twice) or neither. A real Claude Code session is not part of the automated tests. See the [installation guide](guides/installation.md#project-local-claude-code-hooks).", "",
  "`project hooks --harness codex` writes five Codex hooks into the project's own `.codex/hooks.json`: PreToolUse, Stop, SessionStart, SubagentStart and SubagentStop. It grants no Codex trust and writes no file in the Codex home: the human reviews the hooks in Codex with `/hooks`. Project-local hooks load only for a trusted project; a headless session needs `codex exec --trust`. The PreToolUse handler sets `onFailure` to `block` when Codex is 0.173.0 or newer, or when no Codex binary was detected. A detected older Codex omits the key. The command finds the launcher by walking up from its working directory, so it works when Codex starts below the repository root. With Codex on PATH, `doctor` queries effective project hook discovery, enablement and trust through read-only app-server requests; without it, review stays unknown. `status` remains file-only and does not infer live project hook trust. See the native observations in the [installation guide](guides/installation.md#project-local-codex-hooks).", "",
  "`project hooks --harness cursor` writes Cursor's native `preToolUse`, `stop` and `sessionStart` hooks into the project's own `.cursor/hooks.json` through the same review. They run the project launcher through `$CURSOR_PROJECT_DIR` and the engine pin from the lock, with no global or PATH fallback. `preToolUse` matches `Write`, `Delete`, `Shell` and every `MCP:` tool, answers with Cursor's `permission` JSON (`allow`, or `deny` with `user_message` and `agent_message`), and sets `failClosed`, so a hook that crashes or times out blocks on Cursor versions that honor that field. A missing pinned engine answers allow unless the preset sets `\"uncertainty\": \"closed\"`. Allow is `{\"permission\":\"allow\"}`. `sessionStart` is for the local IDE; a write is judged on `preToolUse` alone, which is the hook cloud agents run. When the project also has Claude hooks, that project Claude hook stands aside in Cursor for an event the native hook owns, so the tool call is evaluated once. A global registration beside the project one still evaluates the call again. Cursor runs project hooks only in a trusted workspace, and its cloud agents load the file from the repository: there the hooks check nothing until the pinned engine is cached, and enforce nothing without local consent. `doctor --verbose` and `status` report the Cursor scope as project-local only, global only, both or neither. See the [installation guide](guides/installation.md#project-local-cursor-hooks).", "",
  "`project hooks --harness agy` writes the `pregate-project` named hook into the project's own `.agents/hooks.json` through the same review. It registers `PreToolUse`, `PostInvocation`, `Stop` and `SessionStart` on the project launcher, walking up from its working directory (`.agents`) or `workspacePaths[0]` with no machine path in the file. Foreign named hooks stay, and `doctor --verbose` and `status` report the Antigravity scope as project-local only, global only, both or neither. See the [installation guide](guides/installation.md#project-local-antigravity-hooks).", "",
  "`pregate --help` prints seven everyday commands: `enable`, `status`, `check`, `explain <rule>`, `update`, `disable` and `doctor`. `pregate --help --all` prints the full usage. Neither needs a preset, request file, stdin or approval. Each known public command path accepts a trailing `--help` or `-h` and prints the full usage, including `preset apply --help`, `check --help`, `update --help`, `pack update --help` and `fitness bind --help`. Output writes remain subject to the shell guard.", "",
  "`enable` and `disable` are human commands. A hook denies them when an agent runs them. Without `--yes` they ask for `y` on a terminal: stdin must be interactive and the human types `y` on `/dev/tty` (`CONIN$` on Windows). A pipe, including one that contains `y`, does not qualify. `enable --yes` applies without a terminal, so a Claude Code `!` line can run it. `disable --yes`, and an `enable --yes` that would add excluded folders, skip the question only when `PREGATE_UNATTENDED_APPROVAL=1` is already set in the environment (an unattended CI job; `CI` alone does not count). `enable` in a project with no contract applies the advisor contract it proposes on `y` or `--yes`. `uninstall`, plain `preset apply`, a `preset compile` that writes a looser lock, pack activation, `feedback apply`, `storage apply` and `issue submit` ask for `y` on a terminal or take `--yes`. `--yes` is not agent authorization. A looser contract needs no approval record on the machine. Stop does not compare contracts, `check --staged` prints a `PREGATE NOTE contract-loosened` and does not refuse the commit, and `check --ratchet --base <sha>` in CI fails until `PREGATE_ACCEPT_CONTRACT` lists that loosening's digest. The pull request review is the approval. A repository without that CI check has nothing that holds a loosened contract. `pregate approve` with a code or `--yes` applies in the harness shell with no terminal. A bare `pregate approve` still asks for `y`. `setup/update/uninstall` change the global installation; `install` adds selected Git and CI backstops (`--ci github`, `--ci vercel`, or `--ci github,vercel`). The GitHub template has two jobs, `pregate` and `pregate-fitness`; make both required checks. A workflow installed before 0.0.30 keeps its one job until `pregate install --ci github` runs again. Issue submission publishes to PREGATE's native GitHub repository.", "",
  "`pregate issue list` prints recorded events and local drafts. A draft line starts with `draft` and names the report. It does not print the digest. `pregate issue show` prints the latest draft for this repository, and `pregate issue show <digest>` prints that draft. The digest appears in a human terminal. An agent shell sees it withheld. `pregate issue submit <digest> --yes` publishes the reviewed draft.", "",
  "Digest-bound approval: review `pregate approve --preview` (the approval command, the mode, one line per pack, every loosening or removal, the written paths and the digest; `--full` adds the whole diff and every per-rule change), then the human runs the displayed `pregate approve <code>` (the first 12 hex digits of the digest) in this shell, including a harness `!` line, on Claude Code, Codex, Grok, Cursor, OpenCode and agy. A code or `--yes` (optional `--digest`) needs no terminal. An agent could run that command. Pregate records a non-terminal approval in the approval log as via yes instead of making it impossible. In an interactive Claude Code parent session, or an interactive agy session, the agent may propose that command so the human gets the permission prompt. The agent must not run it in any other session. Approval commits exactly the contract files it wrote (`--no-commit` keeps them uncommitted) and removes the applied and stale requests. `--yes` on the other commands that ask, except `disable`, also needs no terminal and prints the review. See [approval routes](features/approval-in-harness.md).", "",
  "The tested Cursor Shell Mode reaches gated Pre without a trusted human-origin marker. The exact `pregate approve` form is allowed there anyway. An agent could run it; the approval log records that. The agent must not run the approval command.", "",
  "## Evaluation modes and exit codes", "",
  "`check` compares with HEAD in a Git repository and evaluates the current tree without Git. `--all` evaluates the complete selected tree; `--staged` compares the index with HEAD; `--ratchet --base <sha>` compares against a Git base. `--stdin --path <file>` checks proposed contents read from stdin; the input must be valid UTF-8, at most 16 MiB and reach EOF within five seconds after the engine starts reading. Pre-engine wrapper buffering is outside this deadline. These stdin limits do not limit the whole-project audit size. `--format` accepts `agent` or `sarif`. A SARIF report is always valid SARIF 2.1.0: a check that could not judge the project (invalid contract, stale lock, Git failure) has `executionSuccessful: false` and the reason as an error notification of the invocation, and notes and a loosening digest are notifications too. The exit code is the same in both formats. Evaluation modes are mutually exclusive. `--no-fitness` leaves the adopted fitness assertions to a separate job that runs `pregate fitness run --all`, and prints a note with their number; `--stdin` and `--staged` refuse it. A file Git reports as renamed is compared with its old path in `--staged` and `--base`, so its old findings are not new. Bare `--ratchet` uses the default mode.", "",
  "A hook (pre-edit, pre-command, Stop) blocks on two things only: a rule the project set to `enforce`, and a control cause (`protected-path`, `request-invalid`, `shell-admin`, `hook-switch`, `approval`). Every other cause is one `PREGATE NOTE <cause>` line in a hook, and the call goes through. A shell command that spells out a complete file (`cat > file <<'EOF'`, `echo … > file`) is judged like an edit before it runs, except on Windows and in the PowerShell tool; Stop judges what other commands write. See [literal shell writes](guarantees.md#literal-shell-writes). `check` stays strict and fails on those causes. See [what blocks locally](guarantees.md#what-blocks-locally).", "",
  "`check` returns 0 when no selected finding blocks and 1 when it denies or cannot evaluate. Warnings and ordinary shadow findings do not make it fail. Unbound fitness requirements never block work and are not repeated on every check or Stop; `audit` and `fitness status` list them, and a passing check does not certify them. For adopted bindings of an enforcing rule with severity `deny`, missing/stale/incomplete or failed evidence blocks check and Stop independently of the ratchet; in advisor mode it is reported and check returns 0. `audit` returns 0 when nothing blocks, 1 for findings that block under live policy (enforce mode, ignoring the ratchet) or failed/unproven adopted assertions, and 2 for invalid arguments or incomplete analysis. `audit --strict` restores the complete-compliance codes: 2 also for unsupported/uncovered files and unverified requirements, and 1 for any finding, including shadow, advisor and warnings. Incomplete evaluation takes priority over findings; inspect JSON fitness, coverage and analysis errors. Other public commands generally use 0 for success and 1 for failure. Hook exit codes are harness-specific.", "",
  "`pregate project setup` merges repository-owned Claude Code hooks into `.claude/settings.json` after `pregate prepare` and `pregate project launcher`. The hooks run that project's launcher for the lock's engine pin. They do not use a global launcher or a `pregate` on PATH. The command does not write the home directory, accept Claude workspace trust, or grant policy consent (`pregate enable`). The PreToolUse handler sets `onFailure` to `block` (Claude Code 2.1.295 and newer, including Code Mode since 2.1.329). Stop, SubagentStop and SessionStart do not. The project launcher exits 0 before starting the engine when `pregate enable` has not run, and after `pregate disable`. `pregate doctor --verbose` warns when Claude Code is below 2.1.295. A second run leaves the file byte for byte unchanged and leaves foreign hook groups in place. `pregate doctor --verbose` reports that project scope on its own and reports workspace trust separately from policy consent. A global Claude registration is not a fallback for those repository hooks.", "",
  "`pregate setup` exits 0 when at least one harness was wired. A detected harness that could not be wired, including Codex when trust is not confirmed, is a warning with the next step and does not by itself fail the command. Codex's warning says to approve the PREGATE hooks in `/hooks` and rerun `pregate setup`; `hooks.json` is left unchanged. Setup exits 1 when no harness was wired, or on a real error (a config it must not rewrite, a trust rollback that would drop someone else's hooks, an app-server that does not answer, a failed engine install). `install.sh` and `install.ps1` use that exit code: a warning with another harness wired does not fail the install. `pregate guide` still applies a reviewed contract after a warning-only setup and says agent-edit protection remains degraded until a harness is wired. `pregate update` still switches the launcher and prepares project reviews in that case. Either command stops when setup prints a line that starts with `ERROR:`.", "",
  "Local Git commands have a five-second deadline per invocation, including batched object reads. An exceeded deadline terminates the Git process and rejects partial output with an error; it does not select a no-Git inventory or a different revision. This is not a whole-command deadline. Git pack fetching has its separate 60-second clone budget. Hook supervision can terminate the engine earlier within its own budget.", "",
  "`fitness fingerprint <glob...>` reads verifier files and returns their checksum; use it as the reviewed binding's verificationHash. `fitness status [--json]` reports current project verification without executing commands and returns 1 for failed or unverified requirements. `fitness run <verifier|--all>` executes only command arrays bound in the reviewed preset; `--all` selects adopted bindings of active rules, leaving unbound requirements unverified. With no adopted binding, `--all` runs nothing, says so and returns 0; a named verifier that is not bound returns 1. It returns 0 when the selected assertions pass, and 1 for a missing selection or nonpassing selected evidence. Timeout is at most 120000 ms. At the configured timeout it forcibly terminates the immediate verifier process, including one that ignores SIGTERM, and rejects its evidence. The engine also terminates the immediate verifier if either output channel exceeds 16 MiB, retaining at most the first 4096 bytes per channel in failure diagnostics. Exactly 16 MiB on each channel together remain valid. Input hashing and contract validation are outside this subprocess timeout; it is not a whole-command deadline or a subprocess-tree sandbox. Changed verifier inputs require a reviewed checksum change before execution. Identical commands/input sets/budgets run once for multiple requirements. Evidence is bound to the current contract and selected input tree; edits/additions/deletions invalidate it. A passing reviewed verifier is bounded evidence, not a general semantic proof. See [project fitness](features/project-fitness.md).", "",
  "`report` and `feedback list/draft` default to a seven-day window. `--days` accepts a positive finite number up to 36500. Reports are observations; `check --all` or `audit` evaluates current code. `storage prune --older-than` uses the same positive day bound; preview/recover only draft a plan, and apply requires its digest.", "",
  "`report --json` includes `sessionBaselines` for sessions with observations in the selected window: retained `head`, `currentHead`, `startedWithSession`, `dirtyFiles`, `createdAt` in Unix milliseconds, `status` and `reason`. Legacy capture times stay null; missing/invalid snapshots are disclosed without recreation. Stop retains its session baseline across commits, while CLI check uses HEAD/index/merge-base. A clean CLI check does not clear a Stop finding. The report reads metadata, not snapshot contents, and does not reset history. Legacy events without a root still need readable snapshots for root inference.", "",
  "`report --json` also includes `outcomes`, one row per rule from recorded events alone: `told`, `gone`, `goneLater`, `ignored`, `open` and `disputed`. `outcomesBasis` defines them. `noisyRules` lists a rule when at least 5 findings have an outcome and most were ignored, or when human labels put its reviewed precision below 70%, with the next step. Neither changes the contract. A noisy rule, a rule with a human false-positive label and a rule disputed in the window are not in `enforceCandidates`, in the session-start offer, or in the list `audit` and `promote` propose; `audit --json` names them in `heldCandidates`, and `promote --rule <id>` still proposes one.", "",
  "`dispute` drafts a regression case from a call that told the agent about a rule: a denial, an advisory or a warning. `--last` is the most recent one, `--rule` is needed when the call told several, and `--last --rule <id>` is the last call that told that rule. The report counts a disputed finding once.", "",
  "`preset compile` validates source fixtures and refreshes the lock; it does not grant local consent or migrate pins. Compilation and update previews report interactive import-review cost. Shadow/warn rules do not initiate unchanged-importer sweeps on Pre/Stop or stdin checks; direct-file observations and audit/commit/CI remain. In this checkout, enforcing dependency review can reuse a disposable persistent cache of exact resolver reads after validating importer content, policy context, dependency content and path identity. Affected importers are evaluated again; findings and passing verdicts are never cached. Missing, invalid or unavailable cache state falls back to fresh resolution. `pack add` registers a source and, in the same review, selects its complete methodologies that compile (skipped ones are named; `--source-only` only registers). `pack enable` selects methodologies/rules and adds a missing bundled source in the same review. `rules add \"<sentence>\"` selects a matching catalog rule or drafts a project rule with generated fixtures into `.pregate/packs/project`, as one review. `--only` is a comma-separated list of alias IDs. Library update uses the installed engine's bundled source; Git update proposes remote HEAD. Pins never activate automatically.", "",
  "`scan [--json|--plan]` reads stack/dependency facts and proposes optional packs and custom-rule candidates. Recommendations are advisory; custom candidates are not executable rules. `--plan` emits editable JSON for `pack apply <plan.json> --preview`: library/path/Git sources and selected methodologies enter one validated candidate and one human digest approval. Scan also reports supported source-file scope coverage and can include a proposed `scope` in that same plan, preserving explicit exclusions. Scope coverage does not prove rule or semantic coverage. Conventional layer folders (domain, application, ports, infra, adapters and similar) under any source root suggest the language's architecture methodology; when the project declares no layers, the plan includes `layers` derived from those folders for review. Scan and guide name declared layer paths that match no files, because layer rules check nothing there. Frameworks are suggested from `dependencies` and `peerDependencies`. A `devDependencies` entry suggests testing when it names a test runner. `vue` and `react` are also suggested from `devDependencies`, because a server app often compiles that frontend and does not import the package at runtime. A `.vue` file also suggests Vue, and that file does not add a package owner. A similarly named package, such as `vue-router` or `eslint-plugin-vue`, does not. Svelte is also suggested when the package name is `svelte`, a `.svelte` file is present, or `svelte.config.*` is present. Exact `svelte` and `@sveltejs/*` dependencies and peer dependencies use the owning package, as other frameworks do. A Svelte devDependency does not. Astro is suggested only from an exact `astro` dependency or peer dependency. A devDependency, `astro.config.*`, or a `.astro` file does not select it, and the engine does not parse `.astro` templates. Exact `@tanstack/react-query`, `@tanstack/vue-query`, `@tanstack/solid-query`, `@tanstack/svelte-query`, `@tanstack/angular-query`, and `@tanstack/angular-query-experimental` dependencies and peer dependencies suggest `tanstack-query` in the owning package. A devDependency does not, and neither do `@tanstack/query-core` or the devtools packages on their own. An exact `hono` dependency or peer dependency recommends the Hono pack (`hono/routing` and `hono/middleware`); a devDependency, a package named `hono` that does not depend on `hono`, and a similarly named package do not. A language, dependency, `.vue` file, `.svelte` file, or `svelte.config.*` that appears only under a docs site, examples tree, fixtures tree, or website folder (`docs/`, `packages/docs`, `website/`, `examples/`, `fixtures/`, and those folder names at any depth, including `fixture`), only under `.github/`, or only in a `scripts/` directory of at most three inventoried files does not suggest a pack. The same evidence in primary source still does, including a Next.js application at the repository root or in a primary app package such as `apps/web`, a primary Vue app, a primary Svelte app, an Astro app, a TanStack Query app, a Hono app, and a Python project outside those folders. Existing overrides remain. `pack restore` fetches exact committed Git pins, checks namespace/hash/fixtures and changes no preset, lock or local consent. It does not choose upstream HEAD. See [guided adoption](features/guided-pack-adoption.md).", "",
  "Fitness bindings can set a positive integer `maxAgeMs`. At that age evidence becomes unverified even on unchanged inputs; future or malformed recording times also fail. Source-only bindings can omit it. Remote drift between runs is not detected: assertions must inspect their declared environment and authenticate external evidence. Optional shadow remains diagnostic; explicitly review enforcing overrides for adopted optional readiness gates.", "",
  "The preset is the contract. A hook judges with the lock compiled from the current preset and sources. A lock file that matches that compilation is used as written. A lock that is missing, behind the preset, altered, or written by another engine or core version is rebuilt in memory, and the hook does not block for it. `check` without `--staged` fails when a lock this engine version wrote does not match that compilation; regenerate it with `preset compile` and commit it. A lock another version wrote is judged from the preset. A preset this engine cannot compile is a `lock-stale` or `version-mismatch` note in a hook and a failure in `check`. An engine crash, a timeout and a missing launcher let a hook call through unless the preset sets `\"uncertainty\": \"closed\"`; the default is open. None of this grants consent or passing fitness evidence.", "",
  "`rules test <dir>` tests that source; without a directory it tests registered path, Git and library sources. `--library` selects one bundled pack. `--fixture` replays a reduced directory or public `repro.json`; it does not certify a full pack.", "",
  "## Hook protocol entry points", "",
  "Installation manages `pregate hook pre|post-invocation|stop|session-start|auto [--harness <id>]`. IDs: `claude-code`, `codex`, `cursor`, `grok`, `agy`, `opencode`, `fx`. Hooks consume valid UTF-8 native JSON on stdin, with a 16 MiB input budget and a five-second EOF deadline inside the engine. Invalid encoding, oversized input and stalled producers are a `payload-unrecognized` note in a known consenting project, and the call goes through; inactive projects remain inert. A supervisor Pre failure lets the call through unless the preset sets `\"uncertainty\": \"closed\"`; then it uses the selected harness's native denial format. Pre-engine wrapper buffering is outside the read deadline. Redirected no-argument input selects hook auto; empty no-argument input prints a one-line hint and exits 0; interactive human no-argument input opens guide. Where `pregate enable` is not in effect, pre-command and pre-edit exit 0. A directory that was never enabled does not load the guard; only SessionStart reaches the engine, for its one-line setup notice. A checkout that was disabled loads the gate only to print one line that it is disabled. A pending review does not turn enforcement on. A session that already reached another project does not enforce this directory; a literal write into that other project is still that project's write. `--supervise` is an internal launcher protocol, not a user approval command.", "",
  "See [pack inventory](packs.md), [daily use](guides/daily-use.md), [installation](guides/installation.md) and [configuration](features/pack-composition.md).", ""].join("\n");

// A command reference is read, not diffed: split a wall of prose into paragraphs of about three
// sentences. The claims, links and code blocks do not change.
function readable(text: string): string {
  return text.split("\n").map((line) => {
    if (line.length < 900 || line.startsWith("|") || line.startsWith("  ") || line.startsWith("```")) return line;
    // Split only after sentence punctuation followed by whitespace. A period inside a URL,
    // a version or inline code has no such whitespace and must not break the line.
    const sentences = line.split(/(?<=[.!?])\s+(?=[A-Z`"'(])/);
    const out: string[] = [];
    for (let i = 0; i < sentences.length; i += 3) out.push(sentences.slice(i, i + 3).join(" ").trim());
    return out.join("\n\n");
  }).join("\n");
}

emit("docs/CLI.md", readable(commandIntro));
emit("docs/packs.md", ["# Packs, categories and presets", "", generated, "",
  `Source inventory for engine \`${engine}\`. Check [release notes](releases/0.0.1.md) and \`pack list --library\` on the installed engine before adoption.`, "", "## Categories", "",
  ...categories.map((category) => `- \`${category}\``), "",
  "Categories describe sources; they do not activate policy. `pack list --library --category <category>` filters bundled sources; omit `--library` to filter registered sources. A local source can omit category and is reported as unclassified. The builtin core is in the invariants category; the category list does not imply that every category already has an optional pack.", "",
  "Discover, inspect and select:", "", "```sh", "pregate pack list --library --category language", "pregate pack show --library typescript --json", "pregate rules test --library typescript", "pregate pack add --library typescript --preview", "# Human reviews and approves the printed digest-bound command.", "pregate pack enable typescript/strict-types --only TS-SWITCH-001 --preview", "```", "",
  "For one combined selection, use `guide --preview --packs <ns,ns>` or an edited `scan --plan` with `pack apply <plan.json> --preview`. Individual `pack add` and `pack enable` operations remain available. Defaults and manifests are listed below; effective parameters, scope and overrides come from `preset show`/`explain`. `deny` blocks under enforcing policy, `ask` requests permission where supported, `warn` reports, and `off` is inactive. Ordinary shadow findings are recorded. Core rules enforce unless explicitly disabled through reviewed overrides. Pack checks have documented static or project-evidence limits, not proof of complete framework compliance.", "",
  inventory(), "", "## Builtin core", "", `The current core has ${core.methodologies.length} methodologies with ${core.checks} general change guards and ${core.obligations} language-independent project fitness requirements, all active by default. See [the complete core reference](core-catalog.md) and [verification setup](features/project-fitness.md). Clean Code, DDD, architecture, testing and TypeScript policies are optional packs.`, "", presets(), ""].join("\n"));
emit("docs/core-catalog.md", catalog(core));
for (const p of packs) {
  section(`${p.path}/README.md`, `## Exact rule contract\n\nCategory: **${p.source.category ?? "unclassified"}**. Version: \`${p.source.version}\`. ${p.checks} static checks${p.obligations === 0 ? "" : ` and ${p.obligations} project obligations`}.\n\nMethodologies: ${methods(p)}.\n\nRun \`pregate pack show --library ${p.source.ns} --json\` for every rule's severity, defaults, provenance, repair guidance and limits. The reviewed preset determines effective policy; these defaults are not a claim of complete framework compliance.`);
}
section("docs/README.md", documentIndex());
const aliases = packs.flatMap((p) => p.methodologies.flatMap((m) => m.invariants));
section("packs/COVERAGE.md", ["## Current manifest inventory", "",
  `${packs.length} packs, ${packs.reduce((n, p) => n + p.checks, 0)} static checks, ${packs.reduce((n, p) => n + p.obligations, 0)} project obligations and ${aliases.length} aliases.`, "",
  "| Default severity | Aliases |", "| --- | ---: |",
  ...["deny", "ask", "warn", "off"].map((s) => `| ${s} | ${aliases.filter((a) => a.severity === s).length} |`), "",
  "These are declarations, not effective project policy or verification of complete semantic requirements. [All defaults, scope, phases and rule limits](../docs/packs.md)."].join("\n"));
// The skill is one page for the agent. Every command form is in docs/CLI.md and `pregate --help --all`.
const skillTemplate = readFileSync(join(root, "assets/pregate/SKILL.md"), "utf8").replaceAll("\r\n", "\n");
emit("skills/pregate/SKILL.md", skillTemplate.replaceAll("@ENGINE_VERSION@", engine));

const readmeFactsBegin = "<!-- BEGIN generated reference -->";
const readmeFactsEnd = "<!-- END generated reference -->";
const HARNESS_LABEL = {
  "claude-code": "Claude Code",
  codex: "Codex CLI",
  cursor: "Cursor",
  grok: "Grok Build",
  agy: "Antigravity (agy)",
  opencode: "OpenCode",
  fx: "fx",
} as const satisfies Record<keyof typeof CAPABILITIES, string>;
// Named in the README because newcomers ask. Drop one when LANGUAGE_COVERAGE grows that extension.
const UNPARSED_EXTENSIONS = [".astro", ".java", ".kt", ".kts", ".swift", ".dart"];

function spliceMarkers(text: string, begin: string, end: string, block: string): string {
  const start = text.indexOf(begin), finish = text.indexOf(end);
  if (start < 0 || finish < start) throw new Error(`README.md is missing ${begin}`);
  return text.slice(0, start) + block + text.slice(finish + end.length);
}
function lack(names: string[], what: string): string {
  if (names.length === 0) return "";
  return `${names.join(", ")} ${names.length === 1 ? "has" : "have"} no ${what}.`;
}
function codexFact(name: string): string {
  const found = readFileSync(join(root, "src/harness/codex.ts"), "utf8").match(new RegExp(`export const ${name} = "(\\d+\\.\\d+\\.\\d+)"`));
  if (!found?.[1]) throw new Error(`src/harness/codex.ts is missing export const ${name}`);
  return found[1];
}
function codexMinimum(): string {
  return codexFact("VERIFIED");
}
function readmeFacts(): string {
  const ids = Object.keys(CAPABILITIES) as (keyof typeof CAPABILITIES)[];
  const labeled = Object.keys(HARNESS_LABEL);
  if (ids.length !== labeled.length || ids.some((id) => !labeled.includes(id))) {
    throw new Error(`Harness labels do not match src/capabilities.ts (${ids.join(", ")})`);
  }
  const rows = ids.map((id) => {
    const caps = CAPABILITIES[id];
    return `| ${HARNESS_LABEL[id]} | \`${id}\` | ${caps.sessionContext ? "yes" : "no"} | ${caps.warnings ? "yes" : "no"} |`;
  });
  const languages = LANGUAGE_COVERAGE.map((row) => {
    const extensions = row.extensions.map((ext) => `\`${ext}\``).join(", ");
    const limits = "limits" in row && row.limits ? ` ${row.limits}` : "";
    return `- \`${row.language}\` — ${extensions}. ${row.parser}.${limits}`;
  });
  const absent = UNPARSED_EXTENSIONS.filter((ext) => !LANGUAGE_COVERAGE.some((row) => row.extensions.includes(ext)));
  const gaps = [
    lack(ids.filter((id) => !CAPABILITIES[id].sessionContext).map((id) => HARNESS_LABEL[id]), "session-start context"),
    lack(ids.filter((id) => !CAPABILITIES[id].warnings).map((id) => HARNESS_LABEL[id]), "advisory warnings"),
  ].filter(Boolean).join(" ");
  const lines = [
    `This page describes engine ${engine}.`,
    "",
    `[Release v${engine}](https://github.com/pedroknigge/pregate/releases/tag/v${engine})`,
    "",
    "Supported harnesses, from `src/capabilities.ts`. A harness that is not in this table is not supported.",
    "",
    "| Harness | Id | Session-start context | Advisory warnings |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
    ...(gaps ? [gaps, ""] : []),
    `Codex CLI ${codexMinimum()} is the minimum supported version (\`src/harness/codex.ts\`). ${codexFact("TESTED")} is the tested release: \`apply_patch\` paths are relative to the payload \`cwd\`, and PreToolUse sets \`onFailure\` to \`block\` from ${codexFact("ON_FAILURE_SINCE")}.`,
    "",
    "Parsed languages, from `src/capabilities.ts`. This is the whole parser list.",
    "",
    ...languages,
  ];
  if (absent.length) lines.push("", `Not in that list: ${absent.map((ext) => `\`${ext}\``).join(", ")}.`);
  return lines.join("\n");
}
function readmePage(): string {
  const before = readFileSync(join(root, "README.md"), "utf8").replaceAll("\r\n", "\n");
  const facts = `${readmeFactsBegin}\n\n${generated}\n\n${readmeFacts()}\n\n${readmeFactsEnd}`;
  return spliceMarkers(spliceMarkers(before, readmeFactsBegin, readmeFactsEnd, facts), readmeCatalogBegin, readmeCatalogEnd, readmeCatalogBlock());
}
function latencyBaselines(): string {
  const baseline = json("bench/latency-baseline.json") as { os: Record<string, { arch: string; runner: string; p95Ms: Record<string, number> }> };
  const rows = Object.entries(baseline.os).sort((a, b) => compareName(a[0], b[0])).flatMap(([platform, os]) =>
    Object.entries(os.p95Ms).map(([route, ms]) => `| \`${platform}\` | \`${os.arch}\` | \`${os.runner}\` | ${route} | ${ms.toFixed(1)} |`));
  return ["## Committed baselines", "",
    `These p95 milliseconds are the absolute gate in \`bench/latency-baseline.json\` for Linux and Windows. CI fails one of those routes when the new median p95 is above ${REGRESSION} times that platform's baseline. The macOS merge gate does not use the darwin rows. It fails when a route's p95 is above ${RATIO_LIMIT} times v0.0.12 measured on the same runner, and it fails if that reference cannot be measured.`, "",
    "| Platform | Architecture | Runner | Route | Baseline p95 ms |", "| --- | --- | --- | --- | ---: |",
    ...rows, ""].join("\n");
}

emit("README.md", readmePage());
section("docs/benchmarks/hook-latency.md", latencyBaselines());
if (dirty.length) {
  console.error(`Documentation is stale:\n${dirty.join("\n")}\nRun bun scripts/docs-reference.ts.`);
  process.exitCode = 1;
} else console.log(`${checking ? "Verified" : "Updated"} command, core, ${packs.length} pack summaries and skill synopsis.`);
