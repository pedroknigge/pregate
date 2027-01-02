import { VERSIONS } from "./versions.ts";

export const USAGE = `usage:
  pregate guide [--json|--preview [--full]] [--packs <ns,ns|none>] [--custom-pack <path>] [--custom-from-docs] [--layers <layers.json>] [--compile <proposals.json>] [--enforcement shadow|advisor|enforce] [--preset <name>]
  pregate guide [--json|--preview [--full]] --projects <path...>
  pregate check [--all] [--no-fitness] [--format agent|sarif]
  pregate audit [--repo <path>] [--json|--jsonl|--sarif|--full] [--plan] [--incremental] [--fresh] [--strict]
  pregate promote [--rule <id,id>] [--repo <path>] [--preview|--yes]
  pregate fitness status [--json] | plan [--candidates <path>] [--json|--template [--auto]] | run <verifier|--all>
  pregate fitness fingerprint <glob...>
  pregate fitness bind <rule-id[,rule-id]> --command-json <argv-array> --inputs <glob,glob> --rationale <text> [--timeout-ms <n>] [--max-age-ms <n>] --preview
  pregate fitness bind --candidates <path> [--only <assertion-id,...>] --preview
  pregate check --stdin --path <file> [--format agent|sarif]
  pregate check --staged [--ratchet]
  pregate check --ratchet --base <sha> [--no-fitness] [--format agent|sarif]
  pregate explain <rule> | --path <file>
  pregate preset show [--json] | request-schema | compile [--yes] | apply <request.json> [--preview|--yes]
  pregate preset diagnose [--json] | schema
  pregate rules test [<dir> | --library <ns> | --fixture <dir|repro.json>]
  pregate rules add "<sentence>" [--fail <code>]... [--pass <code>]... [--files <glob>] [--rule <ns/ID>] [--draft]
  pregate compile <rules.md> [--json|--template|--preview] | compile apply <proposals.json> --preview
  pregate rules draft <pack-dir> <area>/<name> [--pattern <rule.json|auto> --message <text> --why <text> --fix <text>] [--files <glob>] [--fail <file>]... [--pass <file>]... [--trap <file> --trap-note <text>]...
  pregate storage inspect [--json] | prune --older-than <days> [--preview] | recover [--preview] | show <digest> | apply <digest> [--yes]
  pregate enable | disable [--project] [--yes] | status [--json|--verbose]
  pregate approve --preview [--full] | <code> [--no-commit] | [--yes] [--digest <sha256>] [--no-commit]
  pregate scan [--json|--plan|--verbose]
  pregate layers [--json] | layers apply <layers.json> --preview [--complete]
  pregate import arkgate --preview [--config <path>]
  pregate demo [--language python|go|rust|all] [--json]
  pregate report [--days <n>] [--repo <path>] [--json]
  pregate session rebase <harness:session-id> --preview | rebase <harness:session-id> --digest <sha256> [--yes]
  pregate feedback list [--days <n>] [--json]
  pregate feedback draft <finding-id> --as correct|false-positive|uncertain [--note <text>] [--days <n>]
  pregate feedback show | apply <digest> [--yes]
  pregate dispute [--last | <event id>] [--rule <id>]
  pregate issue list
  pregate issue draft (--last | <event id>) [--include-code | --repro <dir|repro.json>] [--note <text>] [--title <text>]
  pregate issue draft --no-event --title <text> --note <text> [--repro <dir|repro.json>]
  pregate issue show [<digest>]
  pregate issue submit <digest> [--yes]
  pregate pack list [--library] [--category invariants|language|pattern|library|practice|process] [--json]
  pregate pack show [--library] <ns|methodology> [--json] | show --path <dir> [--json]
  pregate pack add --library <ns> [--source-only] [--preview|--yes]
  pregate pack init <ns> | add <url>@<ref> [--source-only] [--preview|--yes] | add --path <dir> [--source-only] [--preview|--yes]
  pregate pack enable <ns/methodology> [--only <id,id>] [--preview|--yes]
  pregate pack apply <plan.json> [--preview|--yes] | restore
  pregate pack disable <ns/methodology> | remove <ns> | update <ns> [--preview|--yes]
  pregate pack update --all [--preview|--yes]
  pregate install [--git-hook] [--ci github|vercel|github,vercel]
  pregate ci detect [--json]
  pregate ci status [--sha <sha>] [--require github-actions|vercel] [--json]
  pregate ci wait [--sha <sha>] [--timeout <seconds>] [--interval <seconds>] [--require github-actions|vercel] [--json]
  pregate prepare [--local] [--version <v> | --engine <v>]
  pregate project launcher [--preview|--yes]
  pregate project hooks --harness claude-code [--preview|--yes]
  pregate project hooks --harness grok [--preview|--yes]
  pregate project hooks --harness codex [--preview|--yes]
  pregate project hooks --harness cursor [--preview|--yes]
  pregate project hooks --harness agy [--preview|--yes]
  pregate project setup
  pregate setup [--fx-dev-hooks] | update [--version <v> | --engine <v>] | uninstall [--purge] [--yes] | doctor [--verbose]
  pregate skills install [--global|--project|--root PATH] | doctor [--fix] [--json] [--global|--project|--root PATH]
  pregate doctor --skills [--fix] [--json] [--global|--project|--root PATH]
  pregate update --project [--preview|--yes]
  pregate update --projects <path...> [--preview|--yes [--no-commit]]
  pregate --version | --help [--all] | -h`;
// What a person needs day to day. Every other command is in `pregate --help --all`.
export const EVERYDAY = `Pregate checks an agent's edits against the rules in .pregate/ before they land.

  pregate enable          set this project up (advisor mode: it informs, nothing blocks)
  pregate status          what is on here, what needs attention, and the next step
  pregate check           check the changed files now (--all: every file; CI runs this)
  pregate explain <rule>  why a rule exists and how to fix a finding
  pregate update          install the newest engine
  pregate disable         switch Pregate off for this checkout (--project: every checkout)
  pregate doctor          verify the installation and hooks; --verbose lists every check

All commands: pregate --help --all`;
export function versionText(): string {
  return `pregate ${VERSIONS.engine} (core ${VERSIONS.core})`;
}
