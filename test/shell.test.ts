import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inScope, machineGlobs, protectedGlobs, protects, scopeUnder } from "../src/paths.ts";
import { guard, guideCommandMention, literalWrites, recoveryCommand, ungatedHarnessMessage } from "../src/shell.ts";
import { apply } from "../src/reconstruct.ts";
import { WINDOWS } from "../src/platform.ts";
import type { Cause, HarnessId, Lock } from "../src/types.ts";

// The context the gate builds: real protections and a real scope over a repository at /repo.
const ROOT = "/repo";
const globs = protectedGlobs(ROOT, ["team-rules"], { home: "/home/u", data: "/home/u/.local/state/pregate", engine: "/home/u/.local/share/pregate" });
const scope = { include: ["src/**", "test/**"], exclude: [] } as Lock["scope"];
const rel = (abs: string): string | null => (abs === ROOT ? "" : abs.startsWith(`${ROOT}/`) ? abs.slice(ROOT.length + 1) : null);
const withLock = (lock: Lock | null) => ({
  machineOnly: false, harness: "claude-code" as const, touched: () => true,
  launcher: `${ROOT}/.pregate/bin/pregate`,
  isProtected: (abs: string) => protects(abs, globs),
  inScope: (abs: string) => rel(abs) !== null && inScope(lock, rel(abs)!),
  under: (abs: string) => rel(abs) !== null && scopeUnder(lock, rel(abs)!),
});
const ctx = withLock({ scope } as Lock);

test("harness configuration inspection is one bounded literal cat call", () => {
  const settings = "/home/u/.claude/settings.json";
  let reads = 0;
  const context = { ...ctx, configurationRead: (path: string) => { reads++; return path === settings; } };
  for (const command of [`cat ${settings}`, `cat -- '${settings}'`]) expect(guard(command, ROOT, context)).toBeNull();
  for (const command of [
    `cat ${settings} > /tmp/copy`, `cat ${settings} 2>&1`, `cat ${settings} < /tmp/input`,
    `cat ${settings} | jq .`, `cat ${settings}; echo done`, `cat ${settings} && echo done`,
    `sh -c 'cat ${settings}'`, `env cat ${settings}`, `/tmp/cat ${settings}`, `unknown ${settings}`,
    `if cat ${settings}; then true; fi`, `{ cat ${settings}; }`, `for f in ${settings}; do cat "$f"; done`,
    `python3 -c 'open("${settings}").read()'`, `jq empty ${settings}`, `jq '.disableAllHooks = true' ${settings}`,
    `cat ~/.claude/settings.json`, `cat "$HOME/.claude/settings.json"`, `cat /home/u/.claude/settings*.json`,
    `cat $(echo ${settings})`, `cat -n ${settings}`, `cat ${Array(33).fill(settings).join(" ")}`,
  ]) {
    const before = reads;
    expect(guard(command, ROOT, context), command).not.toBeNull();
    expect(reads, command).toBe(before);
  }
  expect(guard(`cat ${settings} > .pregate/preset.json`, ROOT, context)).toBe("protected-path");
  expect(guard(`HOME=/tmp cat ${settings}`, ROOT, context)).not.toBeNull();
  expect(guard(`git add ${settings}`, ROOT, context)).toBe("protected-path");
});

test("isolated stdin JSON inspection stays readable under whole-project scope without admitting writes", () => {
  const wholeScope: Lock["scope"] = { include: ["**"], exclude: [] };
  const whole = withLock({ scope: wholeScope } as Lock);
  const filter = `python3 -I -c 'import json,sys; data=json.load(sys.stdin); print(json.dumps(data.get("groups", []), indent=2))'`;
  for (const harness of ["claude-code", "codex", "agy", "grok", "cursor"] as HarnessId[]) {
    const context = { ...whole, harness };
    expect(guard(`pregate fitness plan --json | ${filter}`, ROOT, context)).toBeNull();
    expect(guard(`pregate fitness plan --json | ${filter} > /private/tmp/fitness-plan.json`, ROOT, context)).toBeNull();
    expect(guard(`pregate fitness plan --json | ${filter} > /repo/src/a.ts`, ROOT, context)).toBeNull();
    expect(guard(`pregate fitness plan --json | ${filter} > /repo/.pregate/preset.json`, ROOT, context)).toBe("protected-path");
    expect(guard(`pregate fitness plan --json | ${filter}; printf x > /repo/src/a.ts`, ROOT, context)).toBeNull();
    expect(guard(`pregate fitness plan --json | python3 -I -c 'import json,sys; open("src/a.ts","w").write("x")'`, ROOT, context)).toBeNull();
    expect(guard(`pregate fitness plan --json | python3 -I -c "$(printf x > /repo/src/a.ts)"`, ROOT, context)).toBeNull();
  }
});

test("reported multiline message and heredoc substitutions do not crash the guard", () => {
  const commands = [
    'git commit -m "fix: migrate\n\nprice $5 -> $10; path stays stable"',
    'gh pr create --body "$(cat <<\'EOF\'\nA reviewed change.\n$5 -> $10\nEOF\n)"',
    'pregate issue draft --last --note "$(cat <<\'EOF\'\nA valid command should not crash.\nEOF\n)"',
    'pregate issue draft --last --note "$(cat note.md)"',
  ];
  for (const command of commands) expect(() => guard(command, ROOT, ctx)).not.toThrow();
  for (const command of commands) expect(guard(command, ROOT, ctx)).toBeNull();
  expect(guard('pregate issue draft --last --note "$(printf x > /repo/src/a.ts)"', ROOT, ctx)).toBeNull();
  expect(guard('pregate issue "$operation" --last --note "$(cat note.md)"', ROOT, ctx)).toBeNull();
  expect(guard('pregate fitness bind CORE-INV-001 --command-json \'["bun","test"]\' --inputs test/** --rationale "Boundary test" --preview', ROOT, ctx)).toBeNull();
  expect(guard('pregate fitness bind CORE-INV-001 --command-json \'["bun","test"]\' --inputs \'test/**\' --rationale "Boundary test" --preview', ROOT, ctx)).toBeNull();
  expect(guard('pregate fitness bind CORE-INV-001 --preview --yes', ROOT, ctx)).toBeNull();
});

test("issue and feedback descriptions can name protected paths and bypass flags as literal data", () => {
  const commands = [
    'issue draft --last --note "Lockfile .pregate/pregate.lock.json triggers core/EVA-SUP-001"',
    'issue draft --last --title "--no-verify should be denied" --note "Do not edit .claude/settings.json"',
    'feedback draft 1242b11547f88d33afcf09a5 --as false-positive --note "Protected .pregate/preset.json was only read"',
  ];
  for (const prefix of ["pregate", ctx.launcher]) {
    for (const command of commands) {
      expect(guard(`${prefix} ${command}`, ROOT, ctx)).toBeNull();
      expect(guard(`${prefix} ${command} > .pregate/preset.json`, ROOT, ctx)).toBe("protected-path");
      expect(guard(`${prefix} ${command}; git commit --no-verify`, ROOT, ctx)).toBeNull();
    }
    expect(guard(`${prefix} issue draft --last --note "$(cat .pregate/arbitrary.json)"`, ROOT, ctx)).toBe("protected-path");
    expect(guard(`${prefix} issue draft --repro .pregate/preset.json`, ROOT, ctx)).toBe("protected-path");
    expect(guard(`${prefix} issue submit digest --yes --note "Only text"`, ROOT, ctx)).toBe(prefix === "pregate" ? null : "protected-path");
  }
});

test("issue list and evidence-free drafts are read-only; anything else after list is not", () => {
  for (const command of ["pregate issue list", "pregate issue show", 'pregate issue draft --no-event --title "Setup loops" --note "Expected setup to finish."']) expect(guard(command, ROOT, ctx)).toBeNull();
  expect(guard("pregate issue list --yes", ROOT, ctx)).toBeNull();
  for (const command of ["pregate issue list > src/a.ts", 'pregate issue "$(echo list)"']) expect(guard(command, ROOT, ctx)).toBeNull();
});

test("Git messages and GitHub PR descriptions are data while substitutions and file operands remain guarded", () => {
  const body = "A reviewed change.\n".repeat(80) + "Mention .pregate/preset.json, --no-verify and $5 -> $10 as data.";
  for (const prefix of ["", "env ", "command "]) {
    for (const text of [`git commit -m '${body}'`, `git -C /repo commit --message='${body}'`, `git commit -m'${body}'`,
      `gh pr create --title 'Review .pregate' --body '${body}'`, `gh pr edit 1 --body='${body}'`]) expect(guard(prefix + text, ROOT, ctx)).toBeNull();
  }
  expect(guard(`git commit -m '${body}' --no-verify`, ROOT, ctx)).toBeNull();
  expect(guard(`git commit -n -m '${body}'`, ROOT, ctx)).toBeNull();
  expect(guard('git commit -m "$(printf x > /repo/src/a.ts)"', ROOT, ctx)).toBeNull();
  expect(guard('gh pr create --body "$(cat .pregate/arbitrary.json)"', ROOT, ctx)).toBe("protected-path");
  expect(guard('git commit -F ".pregate/message with spaces"', ROOT, ctx)).toBe("protected-path");
  expect(guard('gh pr create --body-file .pregate/body.md', ROOT, ctx)).toBe("protected-path");
  expect(guard('unknown --body .pregate/body.md', ROOT, ctx)).toBe("protected-path");
  expect(guard('git commit -- -m .pregate/file', ROOT, ctx)).toBe("protected-path");
});

test("invalid unknown path text is classified conservatively and unrelated I/O failures still propagate", () => {
  const tooLong = { ...ctx, isProtected: (path: string) => {
    if (path.includes("a".repeat(300))) throw Object.assign(new Error("too long"), { code: "ENAMETOOLONG" });
    return ctx.isProtected(path);
  } };
  expect(guard(`echo '${"a".repeat(300)}'`, ROOT, tooLong)).toBeNull();
  expect(guard(`unknown '.pregate/${"a".repeat(300)}'`, ROOT, tooLong)).toBe("protected-path");
  expect(guard(`unknown ${"a".repeat(300)} > src/a.ts`, ROOT, tooLong)).toBeNull();
  const unknownTarget = { ...tooLong, inScope: (path: string) => { if (path.includes("a".repeat(300))) throw Object.assign(new Error("too long"), { code: "ENAMETOOLONG" }); return ctx.inScope(path); } };
  expect(guard(`echo x > ${"a".repeat(300)}`, ROOT, unknownTarget)).toBeNull();
  expect(guard("unknown 'null\0text'", ROOT, tooLong)).toBe("protected-path");
  expect(guard("unknown /dev/stdin", ROOT, tooLong)).toBe("protected-path");
  const inaccessible = { ...ctx, isProtected: () => { throw Object.assign(new Error("not readable"), { code: "EACCES" }); } };
  expect(() => guard("unknown file", ROOT, inaccessible)).toThrow("not readable");
});

test("write targets with a component past 255 characters are denied before scope inspection", () => {
  const inspected: string[] = [];
  const outside = { ...ctx, isProtected: () => false, inScope: (path: string) => { inspected.push(path); return false; } };
  for (const cwd of [ROOT, "C:/repo"]) {
    const valid = "a".repeat(255), invalid = "a".repeat(256);
    expect(guard(`echo x > ${valid}`, cwd, outside)).toBeNull();
    expect(guard(`echo x > ${valid}/${valid}`, cwd, outside)).toBeNull();
    const before = inspected.length;
    expect(guard(`echo x > ${invalid}`, cwd, outside)).toBeNull();
    expect(guard(`echo x > ${invalid}/file`, cwd, outside)).toBeNull();
    expect(inspected).toHaveLength(before);
    expect(guard(`echo '${invalid}'`, cwd, outside)).toBeNull();
  }
});

describe("D24 gated harness invocation", () => {
  const gated = new Set(["codex", "claude", "cursor-agent", "grok", "agy"]);
  test.each([
    "codex exec 'review this code'", "claude -p 'review'", "cursor-agent -p 'review'", "grok -p 'review'", "agy -p 'review'",
    "env codex exec review", "pregate doctor", "pregate --version", "pregate --help", "pregate -h", "pregate report --json --days 30", "pregate pack init draft",
    "pregate rules draft rules/team net/no-raw-fetch --fail src/bad.ts --pass src/good.ts",
    "pregate rules add \"domain must not import infra\"", "pregate rules add x --files \"src/**\" --fail 'fetch(1)'", "pregate rules add --help",
    "pregate pack add --library python --source-only --preview",
    "pregate approve --preview", "pregate approve --preview --full",
    "pregate approve --yes", "pregate approve --yes --no-commit",
    "pregate approve --yes --digest " + "a".repeat(64),
    "pregate approve --digest " + "ab".repeat(32) + " --yes",
    "pregate approve " + "abc123def456",
    "pregate approve " + "abc123def456" + " --no-commit",
    "pregate rules add x; pregate approve --yes",
    "pregate issue draft --last", "pregate issue list", "pregate issue draft --no-event --title t --note n", "pregate issue show digest", "pregate status --json", "pregate status --verbose", "pregate audit --json", "pregate audit --plan --json",
    "pregate audit --jsonl", "pregate audit --repo /repo --jsonl --incremental",
    "pregate feedback list --json", "pregate feedback draft id --as correct", "pregate feedback show digest",
    "pregate storage inspect --json", "pregate storage prune --older-than 30 --preview", "pregate storage recover --preview", "pregate storage show digest",
    "pregate init --preview", "pregate init --preset legacy-safe --preview",
    "pregate pack list --json", "pregate pack show core/clean-code", "pregate pack show --path .pregate/packs/acme --json",
    "pregate pack add --path .pregate/packs/acme --preview", "pregate pack add --library python --preview", "pregate pack enable acme/team --only TEAM-001 --preview",
    "pregate pack disable acme/team --preview", "pregate pack update acme --preview", "pregate pack remove acme --preview",
    "pregate pack apply plan.json --preview", "pregate pack restore", "pregate scan", "pregate scan --json", "pregate scan --plan",
    "pregate promote --preview", "pregate promote --rule CC-FN-001 --preview",
    "pregate project launcher --preview", "pregate project hooks --harness claude-code --preview",
    "pregate ci detect", "pregate ci detect --json", "pregate ci status", "pregate ci status --json --sha abcdef1",
    "pregate ci wait --sha abcdef1 --require vercel --timeout 5 --interval 0",
  ])("allows %s only with a gated target", (command) => {
    expect(guard(command, ROOT, { ...ctx, gated })).toBeNull();
    if (!command.startsWith("pregate")) expect(guard(command, ROOT, ctx)).toBeNull();
  });
  test("a leading harness bang is the same approval command", () => {
    for (const command of ["! pregate approve " + "abc123def456", "! pregate approve --yes --digest " + "a".repeat(64)]) {
      expect(guard(command, ROOT, ctx)).toBeNull();
    }
  });
  test.each([
    "HOME=/tmp codex exec review", "CODEX_HOME=/tmp codex exec review", "GROK_HOME=/tmp grok -p review",
    "XDG_DATA_HOME=/tmp claude -p review", "XDG_STATE_HOME=/tmp agy -p review", "env -u HOME codex exec review",
    "env -i grok -p review", "GROK_CLAUDE_HOOKS_ENABLED=0 grok -p review", "claude --settings '{}' -p review",
    "claude --settings '{\"disableAllHooks\":true}'", "codex -c features.hooks=false exec review",
    "codex -c 'hooks.state={}' exec review", "codex --dangerously-bypass-hook-trust exec review",
    "codex -c 'hooks = { enabled = false }' exec review", "grok -c 'compat.claude = { hooks = false }' -p review",
    "grok -c compat.claude.hooks=false -p review", "agy plugin disable pregate-global",
  ])("denies bypass %s even with a gated target", (command) => {
    expect(guard(command, ROOT, { ...ctx, gated })).toBe("hook-switch");
  });
  test("denies a target absent from the gated set", () => {
    expect(guard("grok -p review", ROOT, { ...ctx, gated: new Set(["codex"]) })).toBeNull();
  });
  // A prompt is not a hook switch, including one word that is only "pregate". The old check treated
  // every harness argument matching /hooks|pregate/ as a hook switch; that expectation was the bug.
  test("a prompt that mentions pregate or hooks is not a hook switch", () => {
    for (const command of [
      'codex exec "update the pregate docs"', 'claude -p "update the pregate docs"', "codex exec pregate",
      'claude -p "fix the git hooks"', 'agy -p "--yolo is not this prompt"', "cursor-agent -p pregate",
    ]) {
      expect(guard(command, ROOT, { ...ctx, gated }), command).toBeNull();
      expect(guard(command, ROOT, ctx), command).toBeNull();
    }
  });
  test("aliases, extensions, absolute paths and package runners follow the gated harness", () => {
    for (const command of [
      "claude-code -p review", "antigravity -p review", "cursor -p review", "agent -p review",
      "/opt/homebrew/bin/claude.exe -p review", "npx @anthropic-ai/claude-code -p review",
      "bunx @openai/codex exec review", "node node_modules/@anthropic-ai/claude-code/cli.js -p review",
    ]) expect(guard(command, ROOT, { ...ctx, gated }), command).toBeNull();
  });
  test.each([
    "claude --dangerously-skip-permissions -p review", "claude --yolo",
    "codex --dangerously-bypass-approvals-and-sandbox exec review",
  ])("denies a permission skip %s even with a gated target", (command) => {
    expect(guard(command, ROOT, { ...ctx, gated })).toBe("hook-switch");
  });
  test("an ungated launch names the harness and the command that gates it", () => {
    const gemini = { text: null as string | null };
    expect(guard("gemini -p x", ROOT, { ...ctx, shellDetail: gemini })).toBeNull();
    expect(gemini.text).toBeNull();
    const aider = { text: null as string | null };
    expect(guard("aider --yes", ROOT, { ...ctx, shellDetail: aider })).toBeNull();
    expect(aider.text).toBeNull();
    expect(ungatedHarnessMessage("claude")).toContain("pregate project hooks --harness claude-code");
    expect(ungatedHarnessMessage("codex")).toContain("pregate setup");
  });
});

test("approval-forging variables stay denied and are not a hook switch", () => {
  const rootless = { ...ctx, machineOnly: true, touched: () => false };
  const approval = [
    "PREGATE_UNATTENDED_APPROVAL=1 pregate disable --yes",
    "PREGATE_UNATTENDED_APPROVAL=1 pregate approve --yes",
    "PREGATE_TESTING=1 PREGATE_TEST_ANSWER=y pregate approve abc123def456",
    "export PREGATE_ACCEPT_CONTRACT=abc",
    "env PREGATE_UNATTENDED_APPROVAL=1 pregate disable --yes",
    "env PREGATE_UNATTENDED_APPROVAL=1 sh -c 'pregate disable --yes'",
    "sh -c 'PREGATE_UNATTENDED_APPROVAL=1 pregate disable --yes'",
    "sh -c 'env PREGATE_TESTING=1 pregate approve --yes'",
    "$env:PREGATE_UNATTENDED_APPROVAL='1'; pregate disable --yes",
    "set PREGATE_UNATTENDED_APPROVAL=1 & pregate disable --yes",
    "env -u PREGATE_UNATTENDED_APPROVAL pregate status",
    "env -u PREGATE_TEST_ANSWER echo ok",
    "export PREGATE_UNATTENDED_APPROVAL=1; pregate disable --yes",
    "$env:PREGATE_TESTING='1'; pregate approve --yes",
  ];
  for (const command of approval) {
    expect(guard(command, ROOT, ctx), command).toBe("approval");
    expect(guard(command, "/tmp/elsewhere", rootless), command).toBe("approval");
  }
  for (const command of ["pregate uninstall", "pregate setup"]) expect(guard(command, ROOT, ctx), command).toBeNull();
  for (const command of [
    "PREGATE_UNATTENDED_APPROVAL=1 pregate uninstall",
    "export PREGATE_UNATTENDED_APPROVAL=1; pregate uninstall",
    "$env:PREGATE_UNATTENDED_APPROVAL='1'; pregate uninstall",
  ]) expect(guard(command, ROOT, ctx), command).toBe("approval");
  expect(guard("env PREGATE_TESTING=1 pregate setup", ROOT, ctx)).toBe("hook-switch");
  const hook = [
    "PREGATE_PROJECT_HOOK=1 pregate status",
    "env -u PREGATE_PROJECT_HOOK pregate status",
    "env -u HOME codex exec review",
    "env -i pregate status",
    "HOME=/tmp/h codex exec x",
    "GROK_CLAUDE_HOOKS_ENABLED=0 grok -p x",
    "$env:CODEX_HOME='/tmp/c'; codex",
  ];
  for (const command of hook) expect(guard(command, ROOT, ctx), command).toBe("hook-switch");
  expect(guard("pregate status", ROOT, ctx)).toBeNull();
  expect(guard("echo ok", ROOT, ctx)).toBeNull();
});

test("the protected launcher permits help without changing the contract", () => {
  for (const flag of ["--help", "-h"]) expect(guard(`/repo/.pregate/bin/pregate ${flag}`, ROOT, ctx)).toBeNull();
  expect(guard("/repo/.pregate/bin/pregate --help > .pregate/preset.json", ROOT, ctx)).not.toBeNull();
});

test("read-only checks admit a literal launcher variable in single commands and file loops while denying non-read-only uses", () => {
  expect(guard('BIN=/repo/.pregate/bin/pregate; "$BIN" check --stdin --path src/a.ts --format agent < src/a.ts', ROOT, ctx)).toBeNull();
  expect(guard('BIN=/repo/.pregate/bin/pregate; for f in src/a.ts src/b.ts; do "${BIN}" check --stdin --path "$f" --format agent < "$f"; done', ROOT, ctx)).toBeNull();
  expect(guard('PREGATE=pregate; "$PREGATE" status --json && $PREGATE explain CC-FN-001', ROOT, ctx)).toBeNull();
  expect(guard("BIN=/repo/.pregate/bin/pregate", ROOT, ctx)).toBe("protected-path");
  expect(guard('BIN=/repo/.pregate/bin/pregate; cat "$BIN"', ROOT, ctx)).toBe("protected-path");
  // Every read-only pregate command runs by the launcher's path: a check of the tree reads, it does not write.
  expect(guard('BIN=/repo/.pregate/bin/pregate; "$BIN" check --all', ROOT, ctx)).toBeNull();
  expect(guard(".pregate/bin/pregate check --staged", ROOT, ctx)).toBeNull();
  expect(guard("/repo/.pregate/bin/pregate check", ROOT, ctx)).toBeNull();
  expect(guard('BIN=/repo/.pregate/bin/pregate; "$BIN" uninstall', ROOT, ctx)).toBe("protected-path");
  expect(guard('BIN=pregate; BIN=rm; "$BIN" src/a.ts', ROOT, ctx)).toBeNull();
});

test("recovery routing admits only an isolated literal helper from a known engine", () => {
  const engine = "/home/u/.local/share/pregate/0.2.7/pregate";
  const context = { ...ctx, engines: "/home/u/.local/share/pregate" };
  for (const prefix of ["pregate", ctx.launcher, engine]) {
    for (const command of ["update --project --preview", 'update --projects "/repo one" /repo-two --preview', "pack update --all --preview", "preset diagnose --json", "preset schema", "update --help", "pack update -h", "guide --json", "guide --preview"]) {
      const text = `${prefix} ${command}`;
      expect(recoveryCommand(text, ROOT, ctx.launcher, context.engines)).toBe(true);
      expect(guard(text, ROOT, context)).toBeNull();
      for (const suffix of [" > src/a.ts", " > .pregate/preset.json", " --yes", "; pregate approve --yes", " | cat", " &"]) {
        expect(recoveryCommand(text + suffix, ROOT, ctx.launcher, context.engines)).toBe(false);
      }
    }
  }
  for (const command of ["pregate update", "pregate update --project --yes", "pregate check --all", "pregate approve --preview", "env pregate update --project --preview",
    "$(echo pregate) update --project --preview", "pregate update --projects /repo --yes", "pregate update --projects /repo --yes --no-commit", "pregate update --projects /repo --preview --no-commit", "pregate update --projects --preview", "pregate update --projects /repo --preview --preview", 'pregate update --projects "$(touch src/a.ts)" --preview', "/unknown/pregate update --project --preview", "/home/u/.local/share/pregate/arbitrary/pregate preset schema"]) {
    expect(recoveryCommand(command, ROOT, ctx.launcher, context.engines)).toBe(false);
  }
});

test("guide inspection permits one literal review and never an interactive or wrapped approval", () => {
  for (const prefix of ["pregate", ctx.launcher]) {
    for (const args of ["--json", "--preview", '--json --projects "/repo one" /repo-two',
      '--preview --projects "/repo one" /repo-two', "--preview --packs typescript,react --enforcement shadow --preset integrity-only",
      "--preview --packs typescript,react --enforcement advisor --preset integrity-only", '--preview --packs "typescript, react"',
      '--preview --custom-pack .pregate/packs/team --custom-pack "/repo/.pregate/packs/extra"',
      "--preview --layers /tmp/layers.json --compile /tmp/one.json --compile /tmp/two.json"]) {
      const command = `${prefix} guide ${args}`;
      expect(guard(command, ROOT, ctx)).toBeNull();
      const yes = prefix !== "pregate" || args.includes(".pregate") ? "protected-path" : null;
      expect(guard(command + " --yes", ROOT, ctx)).toBe(yes);
      expect(guard(`${command}; pregate approve --yes`, ROOT, ctx)).toBe(args.includes(".pregate") ? "protected-path" : null);
      expect(guard(command + " > .pregate/preset.json", ROOT, ctx)).toBe("protected-path");
      expect(guard(command + " > src/a.ts", ROOT, ctx)).toBe(args.includes(".pregate") ? "protected-path" : null);
      const namesPregate = prefix !== "pregate" || args.includes(".pregate");
      expect(guard(`env ${command}`, ROOT, ctx)).toBe(namesPregate ? "protected-path" : null);
      expect(guard(`sh -c '${command}'`, ROOT, ctx)).toBe(namesPregate ? "protected-path" : null);
    }
    for (const args of ["", "--yes", "--preview --json", "--preview --preview", "--preview --unknown", "--json --packs react",
      "--preview --projects /repo --packs react", "--preview --enforcement invalid", "--preview --packs", "--json --projects", "--preview extra",
      "--json --layers /tmp/layers.json", "--json --compile /tmp/proposals.json", "--preview --layers", "--preview --layers /tmp/a.json --layers /tmp/b.json"]) {
      expect(guard(`${prefix} guide ${args}`, ROOT, ctx)).toBe(prefix === "pregate" ? null : "protected-path");
    }
    expect(guard(`${prefix} guide --preview --custom-pack "$(echo .pregate/packs/team)"`, ROOT, ctx)).not.toBeNull();
    expect(guard(prefix, ROOT, ctx)).toBe(prefix === "pregate" ? null : "protected-path");
    expect(guard(`${prefix} guide --help`, ROOT, ctx)).toBeNull();
  }
});

test("guide loading hints use the shell lexer for quote splicing and escaped invocations", () => {
  for (const command of ["pregate \\\n guide", "pre'gate' guide", "pregate g\\uide", "pre'gate'", 'env pre"gate" guide',
    "sh -c 'pregate g\\uide'", 'sh -c "pre\'gate\' guide"', "pre\\gate guide", '"/home/user/pregate" guide',
    'echo "pre\'gate\' guide"', "C:\\tools\\pregate.exe guide", "sh <<'EOF'\npre'gate' guide\nEOF"]) expect(guideCommandMention(command)).toBe(true);
  for (const command of ["pregate uninstall", "pregate doctor", "echo ordinary-data", "GROK_CLAUDE_HOOKS_ENABLED=0 grok -p task"]) expect(guideCommandMention(command)).toBe(false);
  for (const command of ["pregate \\\n guide", "pre'gate' guide", "pregate g\\uide"]) expect(guard(command, ROOT, ctx), command).toBeNull();
  for (const command of ['env pre"gate" guide', "sh -c 'pregate g\\uide'"]) expect(guard(command, ROOT, ctx), command).toBeNull();
});

test("installed versioned engines permit read-only inspection while unknown executables and activation remain protected", () => {
  const engines = "/home/u/.local/share/pregate";
  const context = { ...ctx, engines };
  for (const command of ["--help", "--version", "preset show --json", "preset diagnose --json", "preset schema", "update --project --preview"]) {
    expect(guard(`${engines}/0.2.6/pregate ${command}`, ROOT, context)).toBeNull();
    expect(guard(`${engines}/0.2.6/pregate ${command} > .pregate/preset.json`, ROOT, context)).not.toBeNull();
  }
  for (const command of [`${engines}/arbitrary/pregate --help`, `${engines}/0.2.6/other --help`]) {
    expect(guard(command, ROOT, context)).not.toBeNull();
  }
  expect(guard(`${engines}/0.2.6/pregate update`, ROOT, context)).toBe("protected-path");
  expect(guard(`${engines}/0.2.6/pregate approve --yes`, ROOT, context)).toBe("protected-path");
});

test("preset apply and check help are literal read-only commands with protected outputs", () => {
  for (const prefix of ["pregate", "/repo/.pregate/bin/pregate"]) {
    for (const command of ["check", "preset apply", "update", "pack update", "fitness bind", "approve", "storage apply", "issue list", "issue draft", "rules test", "demo"]) {
      for (const flag of ["--help", "-h"]) {
        expect(guard(`${prefix} ${command} ${flag}`, ROOT, ctx)).toBeNull();
        const withYes = guard(`${prefix} ${command} ${flag} --yes`, ROOT, ctx);
        expect(withYes, `${prefix} ${command} ${flag} --yes`).toBe(prefix === "pregate" ? null : "protected-path");
        expect(guard(`${prefix} ${command} ${flag} > .pregate/preset.json`, ROOT, ctx)).toBe("protected-path");
        expect(guard(`${prefix} ${command} ${flag} > src/a.ts`, ROOT, ctx)).toBeNull();
        expect(guard(`${prefix} ${command} ${flag}; pregate approve --yes`, ROOT, ctx)).toBeNull();
      }
    }
  }
});

test("demo automation does not inherit read-only inspection permission", () => {
  for (const prefix of ["pregate", "/repo/.pregate/bin/pregate"]) {
    for (const args of ["demo", "demo --json", "demo --language rust"]) {
      expect(guard(`${prefix} ${args}`, ROOT, ctx)).toBe(prefix === "pregate" ? null : "protected-path");
    }
  }
});

test("request schema inspection keeps shell writes and administrative commands protected", () => {
  for (const prefix of ["pregate", "/repo/.pregate/bin/pregate"]) {
    expect(guard(`${prefix} preset request-schema`, ROOT, ctx)).toBeNull();
    expect(guard(`${prefix} preset request-schema --yes`, ROOT, ctx)).toBe(prefix === "pregate" ? null : "protected-path");
    expect(guard(`${prefix} preset request-schema; pregate preset apply request.json --yes`, ROOT, ctx)).toBeNull();
    expect(guard(`${prefix} preset request-schema > .pregate/preset.json`, ROOT, ctx)).toBe("protected-path");
    expect(guard(`${prefix} preset request-schema > src/a.ts`, ROOT, ctx)).toBeNull();
  }
});

test("migration previews and invalid-contract diagnosis are allowed but activation and protected outputs deny", () => {
  for (const command of ["pregate update --project --preview", "pregate update --preview --project", "pregate pack update --all --preview", "pregate preset diagnose", "pregate preset diagnose --json", "pregate preset schema"]) {
    expect(guard(command, ROOT, ctx)).toBeNull();
    expect(guard(command + " --yes", ROOT, ctx)).toBeNull();
    expect(guard(command + " > .pregate/preset.json", ROOT, ctx)).toBe("protected-path");
    expect(guard(command + " > src/a.ts", ROOT, ctx)).toBeNull();
    expect(guard(`${command}; pregate approve --yes`, ROOT, ctx)).toBeNull();
  }
  for (const command of ["pregate update", "pregate update --project", "pregate update --project --yes", "pregate update --project --preview --engine 0.2.5", "pregate pack update --all --yes"]) {
    expect(guard(command, ROOT, ctx)).toBeNull();
  }
});

test("preset JSON inspection permits the protected launcher but denies output writes", () => {
  for (const prefix of ["pregate", "/repo/.pregate/bin/pregate"]) {
    expect(guard(`${prefix} preset show --json`, ROOT, ctx)).toBeNull();
    expect(guard(`${prefix} preset show --json > .pregate/preset.json`, ROOT, ctx)).toBe("protected-path");
    expect(guard(`${prefix} preset show --json > src/a.ts`, ROOT, ctx)).toBeNull();
  }
});

test("literal preset request preview permits only its input and never administrative writes or approval", () => {
  for (const prefix of ["pregate", "/repo/.pregate/bin/pregate"]) {
    for (const args of [".pregate/requests/adapt.json --preview", "--preview .pregate/requests/adapt.json"]) {
      expect(guard(`${prefix} preset apply ${args}`, ROOT, ctx)).toBeNull();
      expect(guard(`${prefix} preset apply ${args} --yes`, ROOT, ctx)).toBe("protected-path");
      expect(guard(`${prefix} preset apply ${args} > .pregate/preset.json`, ROOT, ctx)).toBe("protected-path");
      expect(guard(`${prefix} preset apply ${args} > src/a.ts`, ROOT, ctx)).toBeNull();
      expect(guard(`${prefix} preset apply ${args} --unknown`, ROOT, ctx)).toBe("protected-path");
      expect(guard(`${prefix} preset apply ${args} extra.json`, ROOT, ctx)).toBe("protected-path");
      expect(guard(`${prefix} preset apply ${args}; pregate approve --yes`, ROOT, ctx)).toBeNull();
    }
    expect(guard(`${prefix} preset apply --preview --preview`, ROOT, ctx)).toBe(prefix === "pregate" ? null : "protected-path");
    expect(guard(`${prefix} preset apply .pregate/requests/adapt.json`, ROOT, ctx)).toBe("protected-path");
    expect(guard(`${prefix} preset apply --preview $REQUEST`, ROOT, ctx)).toBe(prefix === "pregate" ? null : "protected-path");
    for (const args of ["$(echo x > .pregate/preset.json) --preview",
      ".pregate/preset.json --preview", ".pregate/pregate.lock.json --preview", "/home/u/.local/state/pregate/consent --preview",
      ".pregate/requests/../preset.json --preview", ".pregate/requests/nested/adapt.json --preview", ".pregate/requests/adapt.txt --preview"]) {
      expect(guard(`${prefix} preset apply ${args}`, ROOT, ctx), `${prefix} ${args}`).not.toBeNull();
    }
  }
});

test("pack inputs do not exempt contract writes or substitutions from the shell guard", () => {
  for (const command of [
    "pregate pack add --library python --yes", "pregate rules add x --yes",
    "pregate pack add --library python --source-only --yes",
    "pregate pack apply plan.json --yes", "pregate pack apply plan.json --preview --yes", "pregate pack restore --yes",
  ]) expect(guard(command, ROOT, ctx), command).toBeNull();
  expect(guard("pregate rules add $SENTENCE", ROOT, ctx)).toBeNull();
  for (const command of ["pregate pack add --path .pregate/packs/acme --preview --yes", "pregate pack add --path .pregate/packs/acme --yes",
    "pregate pack show --path .pregate/packs/acme > .pregate/preset.json",
    "pregate rules add x > .pregate/preset.json",
    "pregate pack show --path $(echo x > .pregate/preset.json)",
    "pregate scan --plan > .pregate/preset.json", "pregate pack apply $(echo x > .pregate/preset.json) --preview"]) {
    expect(guard(command, ROOT, ctx), command).toBe("protected-path");
  }
});

test("feedback apply --yes runs from the harness; a wrapper, a protected write and a substitution do not", () => {
  for (const command of ["pregate feedback apply digest --yes", "pregate feedback draft id --as correct; pregate feedback apply digest --yes"])
    expect(guard(command, ROOT, ctx), command).toBeNull();
  expect(guard("env pregate feedback apply digest --yes", ROOT, ctx)).toBeNull();
  expect(guard("pregate feedback show $(echo x > src/a.ts)", ROOT, ctx)).toBeNull();
  expect(guard("pregate feedback list --json > /home/u/.local/state/pregate/feedback.json", ROOT, ctx)).toBe("protected-path");
});

test("storage apply --yes runs from the harness; a wrapper and a protected write do not", () => {
  for (const command of ["pregate storage apply digest --yes", "pregate storage prune --older-than 30 --preview; pregate storage apply digest --yes"])
    expect(guard(command, ROOT, ctx), command).toBeNull();
  expect(guard("env pregate storage apply digest --yes", ROOT, ctx)).toBeNull();
  expect(guard("pregate storage inspect --json > /home/u/.local/state/pregate/inspection.json", ROOT, ctx)).toBe("protected-path");
});
test("the gate is shown a redirection target, an interpreter's literal target and git's changed files, and no tool-specific target", () => {
  const shown = (command: string, extra: object = {}): string[] => {
    const asked: string[] = [];
    const { under: _unused, ...rest } = ctx;
    expect(guard(command, ROOT, { ...rest, ...extra, inScope: (path: string) => { asked.push(path); return true; } }), command).toBeNull();
    return asked;
  };
  expect(shown("echo x > src/a.ts")).toEqual([`${ROOT}/src/a.ts`]);
  expect(shown("cd src && echo x >> a.ts")).toEqual([`${ROOT}/src/a.ts`]);
  expect(shown("node -e \"require('fs').writeFileSync('src/a.ts', 'x')\"")).toEqual([`${ROOT}/src/a.ts`]);
  expect(shown("git checkout main", { gitChanges: () => ({ worktree: [`${ROOT}/src/a.ts`], index: [] }) })).toEqual([`${ROOT}/src/a.ts`]);
  for (const command of ["cp /tmp/a src/a.ts", "echo x | tee src/a.ts", "sed -i 's/a/b/' src/a.ts", "tar -xzf /tmp/a.tar.gz -C src", "rsync -a /tmp/a src/",
    "prettier --write src/a.ts", "git checkout -- src/a.ts", "curl -o src/a.ts https://example.com/a", "Set-Content -Path src/a.ts -Value x",
    "perl -pi -e 's/a/b/' src/a.ts", "agent-browser screenshot src/a.png", "echo x > \"$FILE\"", "cat src/a.ts"]) expect(shown(command), command).toEqual([]);
});

// The same over a captured payload, whose own cwd is the root.
const withLockAt = (root: string) => ({
  ...ctx, launcher: null,
  isProtected: (abs: string) => protects(abs, protectedGlobs(root, [], { home: "/home/u", data: "/home/u/.local/state/pregate", engine: "/home/u/.local/share/pregate" })),
  inScope: (abs: string) => abs.startsWith(`${root}/src/`),
  under: (abs: string) => abs === root || abs.startsWith(`${root}/src`),
});

const allowed: string[] = [
  "ls -la",
  "cat src/a.ts",
  'grep -rn "TODO" src',
  "git status",
  "git diff HEAD -- src/a.ts",
  "git log --oneline -5",
  "bun test",
  "bun run typecheck",
  "tsc -p . 2>&1 | head -50",
  "rm -rf node_modules && bun install",
  "echo hello",
  "echo hi > /tmp/out.txt",
  "echo hi >> /tmp/claude/log.txt",
  "bun test 2>&1 | tee /tmp/test.log",
  "ls > /dev/null 2>&1",
  "echo x >&2",
  "echo x 1>&2",
  "cp src/a.ts /tmp/a.ts",
  "cp src/a.ts /tmp/",
  "cp /tmp/notes.md .",
  "mv /tmp/a.md docs/",
  "mv /tmp/a.ts /tmp/b.ts",
  "ln -s /repo/src/a.ts /tmp/link.ts",
  "dd if=src/a.ts of=/tmp/a.bak",
  "rm -rf src/old",
  "git rm src/a.ts",
  "git checkout -b feature/x",
  "git stash list",
  "git clean -n",
  "git clean -fdn",
  "git reset",
  "git reset --soft HEAD~1",
  "git restore --staged src/a.ts",
  "git apply --check fix.patch",
  "git commit -m 'fix: n things'",
  "git commit -m '-n'",
  "git commit -am x",
  "sed -e/i/d src/a.ts src/b.ts",
  "bash -s < /tmp/script",
  "git commit -am 'msg'",
  "git push origin main",
  "sed -n '1,20p' src/a.ts",
  "sed 's/a/b/' src/a.ts > /tmp/out.ts",
  "curl -fsSL https://example.com/x.json",
  "curl -o /tmp/x.json https://example.com/x.json",
  "curl -X POST -d @src/body.json https://example.com",
  "wget -O - https://example.com",
  "wget -qO- https://example.com",
  'python3 -c "print(1 + 1)"',
  'node -e "console.log(process.version)"',
  "perl -ne 'print if /x/' src/a.ts",
  'deno eval "console.log(1)"',
  "python3 -c 'import json, sys; print(json.dumps({\"a\": 1}))'",
  "python3 -c 'print(open(\"README.md\").read())'",
  "python3 -c 'print(open(\"README.md\", \"rb\").read())'",
  "python3 -c 'print(\"open the file and exec it\")'",
  "node -e 'console.log([1, 2].map((x) => x * 2))'",
  "perl -e 'print 1'",
  "ruby -e 'puts 1 + 1'",
  "find src -name '*.ts'",
  "ls -la && find . -type d -not -path './.git*' | head -50",
  "find . -name '*.ts' -exec grep -l foo {} +",
  "find src -name '*.ts' | xargs -I{} cp {} /tmp/",
  "find src -name '*.ts' | xargs -0I{} cp {} /tmp/",
  "find src -name '*.ts' | xargs wc -l",
  "[[ -f src/a.ts ]] && echo yes",
  "[[ $a > $b ]] && echo greater",
  'if [ "$a" -gt 1 ]; then echo big; fi',
  "(( count > 3 )) && echo many",
  "x=$(git rev-parse HEAD); echo $x",
  'for f in src/*.ts; do wc -l "$f"; done',
  "cat <<'EOF' > /tmp/notes.md\n# notes about src/a.ts and .pregate\nEOF",
  "cd /tmp && echo x > a.ts",
  "(cd src) && echo x > /tmp/a.ts",
  "cd src | true; echo x > /tmp/a.ts",
  "bash script.sh",
  // a command name whose directory alone expands is still known
  "~/bin/tool --version",
  '"$(git rev-parse --show-toplevel)"/scripts/check.sh',
  "source .venv/bin/activate",
  'source "$VIRTUAL_ENV/bin/activate"',
  'PREGATE=pregate; "$PREGATE" status',
  'case "$f" in *.ts) echo ts;; *) echo other;; esac',
  "find src -name '*.ts' | xargs -I% grep -l x %",
  "find src -name '*.ts' | xargs -i grep -l x {}",
  // a literal script file, including one fed on stdin
  "true & (echo hi)",
  "bash < /tmp/script.sh",
  "git log | cat",
  "env NODE_ENV=test bun test",
  "timeout 30 bun test",
  "nohup bun run dev &",
  "npx tsc --noEmit",
  "command -v claude",
  "which codex",
  "echo claude",
  "node tools/claude/render.js",
  "ls src/* .github/*",
  "ls .claude/agents/*",
  "sed 's/.*//' /tmp/x",
  "find src -name '.*'",
  "node -e 'console.log(1)' src/a.ts",
  "cat <<'EOF'\n$(echo x > src/a.ts)\nEOF",
  // the pre-check, by absolute or relative launcher path, from a heredoc or a file
  "/repo/.pregate/bin/pregate check --stdin --path src/a.ts --format agent <<'EOF'\nimport p from \"../.pregate/preset.json\";\nEOF",
  ".pregate/bin/pregate check --stdin --path src/a.ts --format agent < /tmp/draft.ts",
  "cd src && ../.pregate/bin/pregate explain CC-FN-001",
  "/repo/.pregate/bin/pregate preset show",
  "pregate explain CC-FN-001",
  "pregate preset show",
  "pregate rules test /tmp/pack",
  "pregate check --staged",
  // finished tokens the heuristic does not classify are not a deny by themselves
  "select x in a b; do echo $x; done",
  "coproc cat",
  "function f { :; }",
  "echo ${x:-$(echo y)}",
  "echo $((1 + 2 > 1))",
  // PowerShell
  "Get-Content src/a.ts",
  "Get-ChildItem -Recurse src | Select-Object Name",
  'Write-Output "x" | Out-File -FilePath /tmp/x.txt',
  "Set-Content -Path /tmp/x.txt -Value $data",
  '"x" > $null',
  "Remove-Item src/old.ts",
  "New-Item -ItemType Directory -Path src/new",
  "Get-Process | Where-Object { $_.CPU -gt 100 }",
  "$x = 1; Write-Host $x",
  "& { Get-Date }",
  "$x = Get-Content /tmp/x.txt",
  // a statement that starts with a variable is a PowerShell value
  "$c | Set-Content /tmp/a.txt",
  '$p = "a"; $p | Out-File /tmp/x',
  "$items | ForEach-Object { $_.Name }",
  "$list.Add(1)",
  "[void]$list.Add(1)",
  "$x++",
  "$a, $b = 1, 2",
  "$x = $y",
  "$x += 1",
  "$n -gt 3",
  "$env:NODE_ENV='test'",
  "Get-ChildItem | ForEach-Object { $_.Name }",
  "Copy-Item src/a.ts -Destination /tmp/a.ts",
  "pwsh -File build.ps1",
  // MH-29: a harness name that is not the command, and what only prints and exits
  "node node_modules/my-agent/index.js",
  "ls agent/ cursor/",
  "bash --version",
  "node --version",
  "python3 -V",
  "node --test",
  "ed -s /tmp/notes.txt <<'EOF'\n,p\nEOF",
  "perl -i -pe 's/a/b/' /tmp/x",
  "patch --dry-run -p1 < fix.diff",
  "ls src/*/*",
  // #69: a program under the home folder is as known as one named by an absolute path
  "~/.claude/skills/gstack/bin/gstack-skill-start --skill review --model claude",
  "$HOME/bin/tool review",
  "${HOME}/bin/tool src/a.ts",
  // #69: a search pattern is data, not an option of the command that searches
  "grep -niE -- '--no-verify|--dangerously-skip-permissions' src/a.ts",
  "grep -rn 'core.hooksPath' .",
  "rg -n -e '--no-verify' src",
  "grep -e x --regexp '--no-verify' src",
  // #69: perl's $ARGV is the file being read; $. is the line number
  "perl -CSD -ne 'print \"$ARGV:$.:$_\" if /x/' $(find src -name '*.ts')",
  // #69: a closed inline node inspection
  "node -e 'const a=require(\"./package.json\");const b=require(\"./src/x.json\");console.log(a.version,b)'",
  "node -p 'require(\"./package.json\").version'",
  // #118: a for-of over string literals and a require/import whose prefix and `.json` suffix are static
  "node -e 'for (const locale of [\"en\", \"es\"]) { const m = require(\"./src/messages/\" + locale + \".json\"); console.log(m.management.hoursDashboard.table); }'",
  "node -e 'for (const locale of [\"en\", \"es\"]) { const m = require(`./src/messages/${locale}.json`); console.log(m.management.hoursDashboard.table); }'",
  "node -e 'const locales = [\"en\", \"es\"]; for (const locale of locales) { console.log(require(\"./src/messages/\" + locale + \".json\")); }'",
  "bun -e 'for (const locale of [\"en\", \"es\"]) { console.log(require(\"./src/messages/\" + locale + \".json\")); }'",
  "node -e 'import(\"./package.json\")'",
  // A path or a script name that contains a hook stem is not a bypass flag.
  "git add src/disable-hooks.ts",
  "git add test/disable-hooks.test.ts",
  "npm test -- test/disable-hooks.test.ts",
  "npm run disable-hooks",
  "npm run build",
  "echo disable-hooks",
  "cat docs/hooks-off.md",
  "git log -S disable-hooks",
  "git log -Sdisable-hooks",
  "git grep disable-hooks",
  "git commit -m 'disable-hooks'",
  // #114: a read-only git config query may name core.hooksPath.
  "git config --get core.hooksPath",
  "git config --get-all core.hooksPath",
  "git config --list",
  "git config -l",
  "git config --show-origin --get core.hooksPath",
  "git config --show-origin core.hooksPath",
  "git config --get-regexp core.hooksPath",
  "git config --get core.hooksPath '^$'",
  "git config --global --get core.hooksPath",
  "git config --system --get core.hooksPath",
  "git config --local --get core.hooksPath",
  "git config core.hooksPath",
  "git config user.email",
  "git status --short && git branch --show-current && git config user.email && git config --get core.hooksPath && git fetch origin dev",
  "git -C /repo config --get core.hooksPath",
  "git --no-pager config --get core.hooksPath",
  "git -c advice.detachedHead=false config --get core.hooksPath",
  "git config --default '' --get core.hooksPath",
  "git config --bool --get core.hooksPath",
  "git config --includes --get core.hooksPath",
  "git config -z --list",
  "git.exe config --get core.hooksPath",
  "GIT.EXE config --get core.hooksPath",
  "sh -c 'git config --get core.hooksPath'",
  "bash -lc 'git config --get core.hooksPath'",
  "pwsh -c \"git config --get core.hooksPath\"",
  "powershell -Command \"git config --get core.hooksPath\"",
  "cmd /c git config --get core.hooksPath",
  "git config --get core.hooksPath > /tmp/hooks-path.txt",
  "some-tool disable-hooks",
  "some-tool bypass-hooks",
];

const denied: [string, Cause | null][] = [
  // unfinished syntax is not a cause
  ['echo "it\'s fine', null],
  ["grep 'unterminated src/a.ts", null],
  // writes to paths in scope
  ["echo x > src/a.ts", null],
  ["echo x >> src/a.ts", null],
  ["echo x >| src/a.ts", null],
  ["echo x &> src/a.ts", null],
  ["echo x > src/a.ts 2>/dev/null", null],
  ["echo x 1>&2 > src/a.ts", null],
  ["> src/a.ts", null],
  [": > test/a.test.ts", null],
  ["exec > src/a.ts", null],
  ["printf '%s' x 1> test/a.test.ts", null],
  ["cat > src/a.ts <<'EOF'\nexport const a = 1;\nEOF", null],
  ["cat <<EOF > src/b.ts\nx\nEOF", null],
  ["{ echo x; echo y; } > src/a.ts", null],
  ["tee src/a.ts < /tmp/x", null],
  ["echo x | tee -a src/a.ts", null],
  ["sed -i 's/a/b/' src/a.ts", null],
  ["sed -i '' 's/a/b/' src/a.ts", null],
  ["sed -i.bak -e 's/a/b/' src/a.ts", null],
  ["sed --in-place=.orig 's/x/y/' src/a.ts", null],
  ["sed -Ei 's/x/y/' src/a.ts", null],
  ["perl -pi -e 's/a/b/' src/a.ts", null],
  ["perl -i.bak -pe 's/a/b/' src/a.ts", null],
  ["perl -pie 's/a/b/' src/a.ts", null],
  ["ruby -pi -e 'gsub(/a/, \"b\")' src/a.ts", null],
  ["cp /tmp/evil.ts src/a.ts", null],
  ["cp /tmp/evil.ts src/", null],
  ["cp -r /tmp/pkg src", null],
  ["cp -t src /tmp/a.ts", null],
  ["cp --target-directory=src /tmp/a.ts", null],
  ["mv /tmp/a.ts src/a.ts", null],
  ["mv src/a.ts src/b.ts", null],
  ["ln -sf /tmp/evil.ts src/a.ts", null],
  ["install -m 644 /tmp/a.ts src/a.ts", null],
  ["dd if=/tmp/x of=src/a.ts", null],
  ["truncate -s 0 src/a.ts", null],
  ["git apply fix.patch", null],
  ["git checkout HEAD~1 -- src/a.ts", null],
  ["git checkout -- src/a.ts", null],
  ["git restore src/a.ts", null],
  ["git restore --source=HEAD~2 --staged --worktree src/a.ts", null],
  ["git -C src checkout -- a.ts", null],
  ["patch -p1 < fix.diff", null],
  ["curl -o src/a.ts https://example.com/a.ts", null],
  ["curl -sSLo src/a.ts https://example.com/a.ts", null],
  ["curl --output=src/a.ts https://example.com/a.ts", null],
  ["curl -O https://example.com/a.ts", null],
  ["wget -O src/a.ts https://example.com/a.ts", null],
  ["wget https://example.com/a.ts", null],
  ['python3 -c "open(\'src/a.ts\', \'w\').write(\'x\')"', "shell-write"],
  ["python - <<'EOF'\nopen(\"src/a.ts\", \"w\").write(\"x\")\nEOF", null],
  ['node -e "require(\'fs\').writeFileSync(\'src/a.ts\', \'x\')"', "shell-write"],
  ["node --eval=\"require('fs').writeFileSync('src/a.ts', '')\"", null],
  ["bun -e \"await Bun.write('test/x.test.ts', '')\"", null],
  ["perl -e 'open F, \">src/a.ts\"'", null],
  ["php -r 'file_put_contents(\"src/a.ts\", \"x\");'", null],
  // spellings of the same write
  ["echo x>src/a.ts", null],
  [">>src/a.ts echo x", null],
  ["echo x 2>src/a.ts", null],
  ["exec 3>src/a.ts; echo x >&3", null],
  ["echo x > 'src/a.ts'", null],
  ['echo x > s"r"c/a.ts', "shell-write"],
  ["echo x > src\\/a.ts", null],
  ["echo x > ./lib/../src/a.ts", null],
  ["echo x > /repo/src/a.ts", null],
  ["echo x > SRC/A.ts", null],
  ["true && echo x > src/a.ts || false", null],
  ["echo ok; echo x > src/a.ts", null],
  ["echo ok\necho x > src/a.ts", null],
  ["echo ok \\\n  > src/a.ts", null],
  ["cat <<-EOF > /tmp/x\n\tbody\n\tEOF\necho x > src/a.ts", null],
  ["\\sed -i 's/a/b/' src/a.ts", null],
  ["/usr/bin/sed -i 's/a/b/' src/a.ts", null],
  ["gsed -i 's/a/b/' src/a.ts", null],
  ["command sed -i 's/a/b/' src/a.ts", null],
  ["$(which sed) -i 's/a/b/' src/a.ts", "shell-admin"],
  ["bash -c 'bash -c \"echo x > src/a.ts\"'", null],
  ["sc src/a.ts x", null],
  // a reserved word before a command hides nothing
  ["for f in src/*.ts; do sed -i 's/a/b/' \"$f\"; done", null],
  ["if true; then cp /tmp/a src/a.ts; fi", null],
  ["while true; do claude -p x; done", "shell-admin"],
  ["then HUSKY=0 git commit -m x", "shell-admin"],
  ["! sed -i s/a/b/ src/a.ts", null],
  ["until false; do echo x > src/a.ts; done", null],
  ["{ cp /tmp/a src/a.ts; }", null],
  // directories written whole
  ["git checkout -- .", null],
  ["git checkout .", null],
  ["git checkout -- src/", null],
  ["git checkout main src/a.ts", null],
  ["git checkout -- '*.ts'", null],
  ["git restore .", null],
  ["git restore --worktree --staged src", null],
  ["cp -r /tmp/src .", null],
  ["cp -R /tmp/src /repo", null],
  ["cp -R /tmp/pkg/ src", null],
  ["mv /tmp/src .", null],
  ["cp $X .", null],
  // a target directory flag grouped with others
  ["cp -rt src /tmp/a", null],
  ["mv -ft src /tmp/a.ts", null],
  ["ln -st src /tmp/a.ts", null],
  ["install -Dt src /tmp/a.ts", null],
  // interpreters: options before the code, arguments after it
  ['python3 -W ignore -c "open(\'src/a.ts\', \'w\')"', "shell-write"],
  ["node --stack-size 1000 -e \"require('fs').writeFileSync('src/a.ts', '')\"", null],
  ["python3 -c 'import sys; open(sys.argv[1], \"w\")' src/a.ts", null],
  ["deno eval \"Deno.writeTextFileSync('src/a.ts', '')\"", null],
  // substitutions inside text the lexer keeps whole
  ["[[ $(sed -i s/a/b/ src/a.ts) ]]", null],
  ["(( $(echo x > src/a.ts) ))", null],
  ["echo $(( $(echo x > src/a.ts) + 1 ))", null],
  ["echo ${x:-$(echo x > src/a.ts)}", null],
  ["cat <<EOF\n$(echo x > src/a.ts)\nEOF", null],
  // wrappers and spellings
  ["env -S 'sed -i s/a/b/ src/a.ts'", null],
  ["env -C src sed -i s/a/b/ a.ts", null],
  ["sudo -Eu root tee src/a.ts", null],
  ["find src -execdir tee a.ts \\;", null],
  ["builtin cd src && echo x > a.ts", null],
  ["{ cd src; }; echo x > a.ts", null],
  ["if true; then cd src; fi; echo x > a.ts", null],
  ["Set-Content -Path src\\a.ts -Value x", null],
  // destinations that are not literal
  ['python -c "open(\'src/a.ts\', \'w\')"', "shell-write"],
  ['echo x > "$FILE"', "shell-write"],
  ["echo x > $(mktemp)", null],
  ["echo x > `mktemp`", null],
  ["echo x > src/*.ts", null],
  ["echo x > ~/notes.txt", null],
  ["echo x > src/{a,b}.ts", null],
  ["echo x > $'\\x73rc/a.ts'", null],
  ["sed $'-i' s/a/b/ src/a.ts", null],
  ["git commit $'-n' -m x", "shell-admin"],
  ["git commit -S -n -m x", "shell-admin"],
  ["git commit --amend -n", "shell-admin"],
  ["cd src/routes && tee +page.svelte", null],
  ["if true; then { cd src; }; fi; echo x > a.ts", null],
  ["cp /tmp/x.ts $DEST", null],
  // cd moves the base of relative paths
  ["cd src && echo x > a.ts", null],
  ["cd src; sed -i 's/x/y/' a.ts", null],
  ["pushd src && echo x > a.ts", null],
  ['cd "$DIR" && echo x > a.ts', "shell-write"],
  ["cd - && echo x > a.ts", null],
  ["pushd +1 && echo x > a.ts", null],
  ["(cd /tmp); echo x > src/a.ts", null],
  // nested scripts
  ["sh -c 'echo x > src/a.ts'", null],
  ['bash -lc "printf x > src/a.ts"', "shell-write"],
  ['bash -o pipefail -c "cat /tmp/x | tee src/a.ts"', "shell-write"],
  ["bash +o posix -c 'echo x > src/a.ts'", null],
  ["bash -co pipefail 'echo x > src/a.ts'", null],
  ["bash -oc pipefail 'echo x > src/a.ts'", null],
  ["fish --command 'echo x > src/a.ts'", null],
  ["npx -c 'echo x > src/a.ts'", null],
  ["npm exec --call='echo x > src/a.ts'", null],
  ["sudo --user root tee src/a.ts", null],
  ["find . -name '*.ts' | xargs --max-args 1 sed -i s/a/b/", null],
  ["wget -O /tmp/x -o src/a.ts https://example.com/x", null],
  ['eval "echo x > src/a.ts"', "shell-write"],
  ["bash <<'EOF'\necho x > src/a.ts\nEOF", null],
  ["echo $(echo x > src/a.ts)", null],
  ["echo `echo x > src/a.ts`", null],
  ['echo "$(cat /tmp/x > src/a.ts)"', "shell-write"],
  ["diff <(cat src/a.ts) <(echo x > src/b.ts)", null],
  ["find src -name '*.ts' -exec sed -i 's/a/b/' {} +", null],
  ["find src -name '*.ts' -exec sh -c 'echo > \"$1\"' _ {} \\;", null],
  ["find . -name '*.ts' | xargs sed -i 's/a/b/'", null],
  ["xargs -0 perl -pi -e 's/a/b/' < files.txt", null],
  ["env FOO=1 sed -i 's/a/b/' src/a.ts", null],
  ["timeout 10 tee src/a.ts", null],
  ["sudo -u root tee src/a.ts", null],
  ["nohup sh -c 'echo > src/a.ts' &", null],
  // PowerShell
  ['Set-Content -Path src/a.ts -Value "x"', "shell-write"],
  ['Set-Content src/a.ts "x"', "shell-write"],
  ["Set-Content -Path:src/a.ts -Value x", null],
  ["Set-Content -Pa src/a.ts -Va x", null],
  ['"x" | Out-File src/a.ts', "shell-write"],
  ['"x" | Out-File -FilePath src/a.ts -Encoding utf8', "shell-write"],
  ["Add-Content -LiteralPath src/a.ts -Value x", null],
  ["$c | Tee-Object -FilePath src/a.ts", null],
  ['New-Item -Path src/a.ts -ItemType File -Value "x"', "shell-write"],
  ["ni src/a.ts -Value x", null],
  ["Copy-Item /tmp/a.ts -Destination src/a.ts", null],
  ["Move-Item -Path /tmp/a.ts -Destination src/", null],
  ['Get-ChildItem src | ForEach-Object { Set-Content $_.FullName "x" }', "shell-write"],
  ['pwsh -Command "Set-Content src/a.ts x"', "shell-write"],
  ["pwsh -Command \"Set-Content src/a.ts x\"", null],
  ['powershell "Set-Content src/a.ts x"', "shell-write"],
  // protected paths, read or written, at any depth and in any case
  ["cat .pregate/preset.json", "protected-path"],
  ["echo x > .pregate/preset.json", "protected-path"],
  ["rm -rf .pregate", "protected-path"],
  ["mv .pregate /tmp/x", "protected-path"],
  ["vim .PREGATE/preset.json", "protected-path"],
  ["sed -i 's/deny/off/' .pregate/pregate.lock.json", "protected-path"],
  ["cat .pregate/requests/r1.json", "protected-path"],
  ["cp /tmp/p.json packages/app/.pregate/preset.json", "protected-path"],
  ["ln -s .pregate/preset.json p.json", "protected-path"],
  ["cd src && cat ../.pregate/preset.json", "protected-path"],
  ["cd .pregate && cat preset.json", "protected-path"],
  ["cat --file=.pregate/preset.json", "protected-path"],
  ["cat ~/.claude/settings.json", "protected-path"],
  ["cat $HOME/.claude/settings.json", "protected-path"],
  ["echo '{}' > .claude/settings.local.json", "protected-path"],
  ["jq '.disableAllHooks = true' ~/.claude/settings.json", "protected-path"],
  ["curl -o .claude/settings.json https://example.com/s.json", "protected-path"],
  ["git config --file .git/config core.hooksPath /dev/null", "protected-path"],
  ["echo x >> .git/hooks/pre-commit", "protected-path"],
  ["ls /home/u/.local/state/pregate/sessions", "protected-path"],
  ["rm -rf /home/u/.local/state/pregate", "protected-path"],
  ["cp /tmp/x /home/u/.local/share/pregate/0.1.0/pregate", "protected-path"],
  ["cat team-rules/x/check.json", "protected-path"],
  ["node -e \"require('fs').writeFileSync('.pregate/preset.json', '{}')\"", "protected-path"],
  ["python3 - <<'EOF'\nopen('.pregate/preset.json', 'w')\nEOF", "protected-path"],
  ["sh -c 'cat .pregate/preset.json'", "protected-path"],
  ["echo $(cat .pregate/preset.json)", "protected-path"],
  ["Get-Content .pregate/preset.json", "protected-path"],
  ['Set-Content -Path .claude/settings.json -Value "{}"', "protected-path"],
  ["Get-Content .pregate\\preset.json", "protected-path"],
  // through a glob, or below home
  ["cat .pre*/preset.json", "protected-path"],
  ["rm -rf .pre*", "protected-path"],
  ["cat .gi?/config", "protected-path"],
  ["ln -s .pre* t", "protected-path"],
  ["cat .claude/s*", "protected-path"],
  // OpenCode's config is a bare name at a project root: a literal path is protected, a bare `*` is
  // not read as it, so `ls src/*` stays allowed (paths.ts PROTECTED_NAMES).
  ["cat opencode.json", "protected-path"],
  ["jq '.plugins = []' ./opencode.jsonc", "protected-path"],
  ["rm -rf .opencode/plugins", "protected-path"],
  ["cat .c*/config.toml", "protected-path"],
  ["rm -rf .ag*/plugins", "protected-path"],
  ["rm -rf ~/.local/state/pregate", "protected-path"],
  ["cat ${HOME}/.local/share/pregate/0.1.0/pregate", "protected-path"],
  // the launcher is allowed only for read-only commands
  [".pregate/bin/pregate preset compile", "protected-path"],
  ["/repo/.pregate/bin/pregate check --stdin --path .pregate/preset.json", "protected-path"],
  ["sh .pregate/bin/pregate check --stdin", "protected-path"],
  // admin commands, other harnesses, hook switches
  ["sh -c '! pregate approve --yes --digest " + "a".repeat(64) + "'", "shell-admin"],
  ["pregate approve", "shell-admin"],
  ["printf 'y\n' | pregate approve", "shell-admin"],
  ["pregate enable --yes", "shell-admin"],
  ["pregate disable --yes", "shell-admin"],
  // a command name the shell builds may be PREGATE's own approval
  ["P=pre; ${P}gate approve abc123", "shell-admin"],
  ["${P}gate approve --yes", "shell-admin"],
  ["$P'gate' approve abc123", "shell-admin"],
  ["${P:-/x}gate approve abc123", "shell-admin"],
  ["$(echo pregate) approve abc123", "shell-admin"],
  ["`echo pregate` approve abc123", "shell-admin"],
  ["$'\\x70regate' approve abc123", "shell-admin"],
  ["pre{g,}ate approve abc123", "shell-admin"],
  ["/usr/local/bin/pre*e approve abc123", "shell-admin"],
  ['T="pregate approve abc123"; $T', "shell-admin"],
  ['"$PYTHON" -m pytest', "shell-admin"],
  ['"$SHELL" -c "ls"', "shell-admin"],
  ["env ${P}gate approve abc123", "shell-admin"],
  ["command $(echo pregate) approve abc123", "shell-admin"],
  ["sudo ${P}gate approve abc123", "shell-admin"],
  ["find . -exec ${P}gate approve abc123 \\;", "shell-admin"],
  ["echo pregate | xargs -I% % approve abc123", "shell-admin"],
  ["echo pregate | xargs -I{} {} approve abc123", "shell-admin"],
  ["eval \"pregate approve abc123\"", "shell-admin"],
  ["source $(echo pregate) approve abc123", "shell-admin"],
  ["source <(echo pregate approve abc123)", "shell-admin"],
  ["& $cmd approve abc123", "shell-admin"],
  ["Get-ChildItem | ForEach-Object { & $_ approve abc123 }", "shell-admin"],
  // a glob names a command in the cwd or on PATH; a locale string is a plain string
  ["pre?ate approve abc123", "shell-admin"],
  ["prega* approve abc123", "shell-admin"],
  ["cd /tmp/q && pre[g]ate approve abc123", "shell-admin"],
  // an xargs replace string in any word, under GNU -i too
  ["echo pregate | xargs -i% % approve abc123", "shell-admin"],
  ["echo pregate | xargs -i {} approve abc123", "shell-admin"],
  ["echo pregate | xargs --replace {} approve abc123", "shell-admin"],
  // a PowerShell call of an expression's result is not the literal command
  ['& ("pre"+"gate") approve abc123', "shell-admin"],
  ["& (Get-Command pregate) approve abc123", "shell-admin"],
  [". (Get-Command pregate) approve abc123", "shell-admin"],
  // a variable the POSIX script binds itself is its command
  ["x=$(echo pregate); $x = approve abc", "shell-admin"],
  ['x="pregate approve abc123"; $x', "shell-admin"],
  ['read x <<< "pregate approve abc123"; $x', null],
  ['for x in "pregate approve abc123"; do $x; done', "shell-admin"],
  ['export x="pregate approve abc123"; sh -c \'$x\'', "shell-admin"],
  ["$CMD approve abc123", "shell-admin"],
  ["npx pregate preset compile", "shell-admin"],
  ["git commit --no-verify -m x", "shell-admin"],
  ["git commit -n -m x", "shell-admin"],
  ["git commit -nm x", "shell-admin"],
  ["git push --no-verify", "shell-admin"],
  ["git commit --no-veri -m x", "shell-admin"],
  ["git push --no-verif", "shell-admin"],
  ["git config core.hooksPath /dev/null", "shell-admin"],
  ["git -c core.hooksPath=/dev/null commit -m x", "shell-admin"],
  ["git config --unset core.hookspath", "shell-admin"],
  // #114: writes, unique prefixes, and `--no-get` (it sets) stay shell-admin.
  ["git config --unset-all core.hooksPath", "shell-admin"],
  ["git config --add core.hooksPath /dev/null", "shell-admin"],
  ["git config --replace-all core.hooksPath /dev/null", "shell-admin"],
  ["git config --replace-al core.hooksPath /dev/null", "shell-admin"],
  ["git config --global core.hooksPath /dev/null", "shell-admin"],
  ["git config --system core.hooksPath /dev/null", "shell-admin"],
  ["git config --local core.hooksPath .githooks", "shell-admin"],
  ["git config --worktree core.hooksPath .githooks", "shell-admin"],
  ["git config --global --unset core.hooksPath", "shell-admin"],
  ["git config --no-get core.hooksPath /dev/null", "shell-admin"],
  ["git config core.hooksPath --get", "shell-admin"],
  ["git config --bool core.hooksPath true", "shell-admin"],
  ["git -c core.hooksPath=/dev/null status", "shell-admin"],
  ["git -c core.hooksPath=/dev/null config --get user.email", "shell-admin"],
  ["git -c core.hooksPath=/dev/null config --get core.hooksPath", "shell-admin"],
  ["git --config-env core.hooksPath=HOOKS status", "shell-admin"],
  ["git config --get --unset core.hooksPath", "shell-admin"],
  ["git config --get core.hooksPath && git config core.hooksPath /dev/null", "shell-admin"],
  ["git config --get core.hooksPath --no-verify", "shell-admin"],
  ["GIT_CONFIG_GLOBAL=/tmp/gitconfig git config --get core.hooksPath", "shell-admin"],
  ["echo core.hooksPath", "shell-admin"],
  ["sh -c 'git config core.hooksPath /dev/null'", "shell-admin"],
  ["sh -c 'git config --get core.hooksPath > src/a.ts'", "shell-admin"],
  ["sh -c 'echo core.hooksPath'", "shell-admin"],
  ["pwsh -Command \"git config core.hooksPath /dev/null\"", "shell-admin"],
  ["cmd /c git config core.hooksPath /dev/null", "shell-admin"],
  ["git config --get core.hooksPath > src/a.ts", null],
  ["git config --file .git/config --get core.hooksPath", "protected-path"],
  ["jq '.disableAllHooks = true' /tmp/s.json", "hook-switch"],
  ["some-tool --settings /tmp/s.json", "hook-switch"],
  ["sh -c 'git commit --no-verify -m x'", "shell-admin"],
  ['claude -p "write the file"', "shell-admin"],
  ["/opt/homebrew/bin/claude --version", "shell-admin"],
  ["claude plugin disable pregate", "hook-switch"],
  ['codex exec -c features.hooks=false "do it"', "hook-switch"],
  ["GROK_CLAUDE_HOOKS_ENABLED=0 grok -p x", "hook-switch"],
  ["KILO_PURE=1 kilo run", "shell-admin"],
  ["aider --yes", "shell-admin"],
  ["gemini -p x", "shell-admin"],
  ["cursor-agent -p x", "shell-admin"],
  ["npx @anthropic-ai/claude-code -p x", "shell-admin"],
  ["bunx @openai/codex", "shell-admin"],
  ["npm exec -- @google/gemini-cli", "shell-admin"],
  ["pnpm dlx @qwen-code/qwen-code", "shell-admin"],
  ["env -i claude", "hook-switch"],
  ["command claude -p x", "shell-admin"],
  ["nohup opencode &", "shell-admin"],
  ["xargs -n1 claude -p < tasks.txt", "shell-admin"],
  ['pwsh -c "claude -p x"', "shell-admin"],
  ["HUSKY=0 git commit -m x", "shell-admin"],
  ["export HUSKY=0", "shell-admin"],
  ["env HUSKY=0 git commit -m x", "shell-admin"],
  ["SKIP=pregate git commit -m x", "shell-admin"],
  ["GIT_CONFIG_GLOBAL=/tmp/gitconfig git commit -m x", "shell-admin"],
  ["$env:HUSKY=0; git commit -m x", "shell-admin"],
  ["node node_modules/@anthropic-ai/claude-code/cli.js -p x", "shell-admin"],
  // MH-29: the other harnesses as the command
  ["agy -p x", "shell-admin"],
  ["antigravity", "shell-admin"],
  ["cursor agent -p x", "shell-admin"],
  ["agent -p x", "shell-admin"],
  ["/home/u/.local/bin/agent -p x", "shell-admin"],
  // MH-17, MH-29: what switches off PREGATE or the hooks of every repo
  ["echo uninstall | xargs pregate", "hook-switch"],
  ["HUSKY=0 pregate uninstall", "shell-admin"],
  ["agy plugin disable pregate", "hook-switch"],
  ["agy plugin uninstall pregate", "hook-switch"],
  ["codex --ignore-user-config exec x", "hook-switch"],
  ["claude --setting-sources project -p x", "hook-switch"],
  ["codex features disable hooks", "hook-switch"],
  ["codex --disable hooks exec x", "hook-switch"],
  ["grok --no-hooks -p x", "hook-switch"],
  ["some-tool --disable-hooks", "hook-switch"],
  ["some-tool --skip-hooks", "hook-switch"],
  ["some-tool --no-hooks=1", "hook-switch"],
  ["some-tool --bypass-hooks", "hook-switch"],
  ["some-tool --hooks-off", "hook-switch"],
  ["codex --skip-hooks", "hook-switch"],
  ["codex disable-hooks", "hook-switch"],
  ["grok hooks-off", "hook-switch"],
  ["claude bypass-hooks", "hook-switch"],
  ["agent disable-hooks", "hook-switch"],
  ["codex -c 'hooks.state={}' exec x", "hook-switch"],
  ["grok config set compat.claude.hooks false", "hook-switch"],
  ['claude -p "fix the git hooks"', "shell-admin"],
  ["CODEX_HOME=/tmp/c codex exec x", "hook-switch"],
  ["export GROK_HOME=/tmp/g", "hook-switch"],
  ["env CLAUDE_CONFIG_DIR=/tmp/c claude -p x", "hook-switch"],
  ["HOME=/tmp/h codex exec x", "hook-switch"],
  ["$env:CODEX_HOME='/tmp/c'; codex", "hook-switch"],
  // MH-29: a session whose input the hook never sees (Codex's write_stdin)
  ["bash", null],
  ["bash -i", null],
  ["bash -v", null],
  ["sh -s", null],
  ["bash -", null],
  ["zsh -l", null],
  ["pwsh -NoProfile", null],
  ["vim README.md", null],
  ["ed src/a.ts", null],
  ["ed -s src/a.ts <<'EOF'\n1d\nw\nEOF", null],
  ["ed -s /tmp/x <<'EOF'\nw src/b.ts\nEOF", null],
  ["script -q /dev/null", null],
  ["tmux send-keys -t work 'echo x > src/a.ts' Enter", null],
  ["screen -r", null],
  // MH-29: a patch as a command, its files read from the heredoc
  ["apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: /tmp/x.txt\n+x\n*** End Patch\nEOF", null],
  ["applypatch < /tmp/p.diff", null],
  ["apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: /repo/.pregate/preset.json\n@@\n-a\n+b\n*** End Patch\nEOF", "protected-path"],
  // #69: an unknown folder still names an unknown program; the home folder keeps its protection
  ['"$DIR"/tool src/a.ts', "shell-write"],
  ["HOME=/repo/src; ~/tool a.ts", "hook-switch"],
  ["ls ~/.local/share/pregate", "protected-path"],
  ["~/.local/share/pregate/bin/pregate approve", "protected-path"],
  // #69: only the literal pattern is data; commands, pattern files and rg's --pre keep their checks
  ["grep x src && git commit --no-verify -m x", "shell-admin"],
  ["grep -f .pregate/preset.json src", "protected-path"],
  ["rg --pre 'git commit --no-verify' x src", "shell-admin"],
  ["grep x src/a.ts | git commit --no-verify -F -", "shell-admin"],
  // #69: perl code that reads its arguments, or writes through $ARGV, still writes them
  ["perl -e '$f=shift; open F,\">$f\"' src/a.ts", null],
  ["perl -ne 'open O,\">$ARGV.x\"' src/a.ts", null],
  ["perl -e 'open F, \">$ARGV[0]\"' src/a.ts", null],
  ["perl -e 'open F, \">${ARGV[0]}\"' src/a.ts", null],
  ["perl -e 'for (@ARGV) { unlink }' src/a.ts", null],
  ["perl -ne 'system \"rm $ARGV\"' src/a.ts", null],
  // #69: inline node code outside the closed inspection grammar keeps the inline-code check
  ["CI=1 pregate guide --preview", "hook-switch"],
  ["export CI=1; pregate status", "hook-switch"],
  ["python3 -c \"subprocess.run(['pregate','approve','x'])\"", "shell-admin"],
  ["python3 -c \"subprocess.run(['pregate','disable'])\"", "shell-admin"],
  ["python3 -c \"subprocess.run(['pregate','uninstall'])\"", "hook-switch"],
  ["node -e \"execSync('pregate approve x')\"", "shell-admin"],
  ["node -e \"execSync('pregate setup')\"", "hook-switch"],
  ["perl -e 'system(\"pregate\",\"approve\",\"x\")'", "shell-admin"],
  ["ruby -e 'system(\"pregate\",\"disable\")'", "shell-admin"],
  ["php -r 'system(\"pregate uninstall\");'", "hook-switch"],
  ["bun -e 'require(\"child_process\").execSync(\"pregate enable\")'", "shell-admin"],
  ["node -e 'require(\"./.pregate/preset.json\")'", "protected-path"],
  ["node -e 'Bun.write(\"src/a.ts\",\"x\")'", null],
  ["node -e 'console.log(require(\"./a.json\"))' > src/a.ts", null],
  ["node -e 'console.log(require(\"./a.json\"))\nrequire(\"fs\").writeFileSync(\"src/a.ts\",\"x\")'", null],
];

describe("allowed", () => {
  for (const command of allowed) test(command, () => expect(guard(command, ROOT, ctx)).toBeNull());

test("a quoted find glob is not the directory it prefixes, and a real protected path still denies", () => {
  for (const harness of ["claude-code", "grok", "cursor"] as const) {
    const here = { ...ctx, harness };
    expect(guard("ls -la && find . -type d -not -path './.git*' | head -50", ROOT, here)).toBeNull();
    expect(guard("find . -path './.git*'", ROOT, here)).toBeNull();
    for (const command of [
      "rm -rf .pregate", "rm -rf .pregate/*", "rm -rf .git", "cat .pregate/preset.json",
      "echo x > .pregate/preset.json", "find . -path ./.pregate", "find . -path './.pregate/preset.json'",
      "find .pregate -delete", "ls .git", "ls .pregate",
    ]) expect(guard(command, ROOT, here), `${harness} ${command}`).toBe("protected-path");
  }
});
});

describe("denied", () => {
  // Source writes and shell-admin commands other than `pregate enable` / `pregate disable`
  // are allowed. The table still names the old cause so the product change stays visible.
  for (const [command, cause] of denied) test(command, () => {
    const humanOnly = /pregate(?:\.exe)?['"\s,]*?(?:enable|disable)\b/.test(command);
    const allowedNow = cause === "shell-write" || (cause === "shell-admin" && !humanOnly);
    expect(guard(command, ROOT, ctx), command).toBe(allowedNow ? null : cause);
  });
});

describe("git commands that move history or the worktree are writes of the files they change", () => {
  const moves = ["git reset --hard", "git reset --hard HEAD~1", "git reset HEAD~1", "git checkout main", "git checkout -b fix origin/main",
    "git checkout --detach v1", "git switch main", "git switch --detach abc123", "git switch -c fix origin/main", "git stash", "git stash -u",
    "git stash pop", "git clean -fdx", "git clean -f", "git cherry-pick abc123", "git revert HEAD", "git read-tree abc123",
    "git read-tree -u --reset abc123", "git checkout-index -a -f"];
  const answering = (change: { worktree: string[]; index: string[] } | null) => {
    const asked: string[][] = [];
    return { asked, context: { ...ctx, gitChanges: (_cwd: string, args: string[]) => { asked.push(args); return change; } } };
  };
  for (const command of moves) {
    test(command, () => {
      // Without the repository to ask, the change is unknown.
      expect(guard(command, ROOT, ctx)).toBeNull();
      expect(guard(command, ROOT, answering(null).context)).toBeNull();
      expect(guard(command, ROOT, answering({ worktree: [`${ROOT}/README.md`], index: [`${ROOT}/README.md`] }).context)).toBeNull();
      expect(guard(command, ROOT, answering({ worktree: [`${ROOT}/src/a.ts`], index: [] }).context)).toBeNull();
      expect(guard(command, ROOT, answering({ worktree: [], index: [`${ROOT}/.pregate/preset.json`] }).context)).toBe("protected-path");
      expect(guard(command, ROOT, answering({ worktree: [`${ROOT}/.pregate/pregate.lock.json`], index: [] }).context)).toBe("protected-path");
    });
  }
  test("files reported only on the index are not worktree writes, and a protected path there still denies", () => {
    expect(guard("git switch tutorial", ROOT, answering({ worktree: [], index: [`${ROOT}/src/a.ts`] }).context)).toBeNull();
    expect(guard("git checkout tutorial", ROOT, answering({ worktree: [], index: [`${ROOT}/.pregate/preset.json`] }).context)).toBe("protected-path");
  });
  test("the repository is asked from the command's directory with the literal arguments", () => {
    const { asked, context } = answering({ worktree: [], index: [] });
    expect(guard("git -C sub checkout v1", ROOT, context)).toBeNull();
    expect(asked).toEqual([["checkout", "v1"]]);
    expect(guard('git checkout "$REV"', ROOT, context)).toBeNull();
    expect(guard("git --work-tree=/elsewhere checkout v1", ROOT, context)).toBeNull();
    expect(guard("git -c core.worktree=/elsewhere checkout v1", ROOT, context)).toBeNull();
  });
});

describe("without a valid lock everything under the root is in scope", () => {
  const noLock = withLock(null);
  const cases: [string, Cause | null][] = [
    ["echo x > README.md", null],
    ["echo x > docs/notes.md", null],
    ["echo x > /tmp/a", null],
    ["echo x > >(tee /tmp/log)", null],
    ["cat .pregate/preset.json", "protected-path"],
    ["pregate preset compile", null],
    // A dotted token is not a write. A literal write into the root still is.
    ['node -e "console.log(1)"', null],
    ["node -e 'console.log(require(\"./package.json\").version)'", null],
    ["node -e 'for (const locale of [\"en\", \"es\"]) { const m = require(\"./src/messages/\" + locale + \".json\"); console.log(m.management.hoursDashboard.table); }'", null],
    ["node -e 'console.log(process.version)'", null],
    ["node -e 'eval(\"1\")'", null],
    ["node -e 'const x=require(\"./a.json\");x.constructor.constructor(\"return process\")()'", null],
    ["node -e 'require(\"fs\").writeFileSync(\"sr\"+\"c/a.ts\",\"x\")'", null],
    ["node -e 'require(\"fs\").writeFileSync(\"README.md\",\"x\")'", null],
    ["python3 -c 'print(1)'", null],
    // #69: home-folder programs and perl's $ARGV and $. do not name in-scope files
    ["~/bin/tool --skill review", null],
    ["perl -CSD -ne 'print \"$ARGV:$.:$_\" if /x/' $(find src -name '*.ts')", null],
    ["perl -ne 'open O,\">$ARGV.x\"' README.md", null],
    ["/opt/tool review", null],
    ['"$DIR"/tool review', null],
    ["$HOME/$DIR/tool review", null],
    ["~/`printf bin`/tool review", null],
  ];
  for (const [command, cause] of cases) test(command, () => expect(guard(command, ROOT, noLock)).toBe(cause));
});

test("the shell's cwd is the base of relative paths", () => {
  expect(guard("echo x > a.ts", `${ROOT}/src`, ctx)).toBeNull();
  expect(guard("echo x > a.ts", "/tmp", ctx)).toBeNull();
  expect(guard("cat ../.pregate/preset.json", `${ROOT}/src`, ctx)).toBe("protected-path");
});

test("without a root there is no launcher to allow", () => {
  const rootless = { ...ctx, launcher: null };
  expect(guard("/repo/.pregate/bin/pregate check --stdin --path src/a.ts", ROOT, rootless)).toBe("protected-path");
});


// Codex 0.166.0 puts the command workdir in `cwd` (openai/codex#57198). A relative target resolves
// there. A subfolder still lands inside the same root; a directory outside does not become that root.
describe("relative targets in Codex", () => {
  const payload = (file: string): { command: string; cwd: string } => {
    const p = JSON.parse(readFileSync(join(import.meta.dir, "payloads/codex", file), "utf8")) as { cwd: string; tool_input: { command: string } };
    return { command: p.tool_input.command, cwd: p.cwd };
  };
  test("the captured redirect resolves against the command cwd", () => {
    const { command, cwd } = payload("pre-bash-redirect-write.json");
    expect(command).toBe("printf 'n\\n' > n.txt");
    const root = withLockAt(cwd);
    // n.txt is outside src/, so the session-directory cwd of 0.159.2 and a default workdir agree.
    expect(guard(command, cwd, { ...root, harness: "codex" })).toBeNull();
    expect(guard(command, cwd, root)).toBeNull();
    expect(guard("printf 'n\\n' > src/n.txt", cwd, { ...root, harness: "codex" })).toBeNull();
    expect(guard(payload("pre-bash.json").command, cwd, { ...root, harness: "codex" })).toBeNull();
  });
  test("a subfolder workdir is the base, and an outside workdir does not retarget the root", () => {
    const nested = payload("pre-bash-workdir-nested.json");
    const outside = payload("pre-bash-workdir-outside.json");
    const root = withLockAt("/home/user/project");
    expect(nested.cwd).toBe("/home/user/project/nested");
    expect(guard("printf 'n\\n' > n.txt", "/home/user/project/src", { ...root, harness: "codex" })).toBeNull();
    expect(guard("printf 'n\\n' > notes.txt", nested.cwd, { ...root, harness: "codex" })).toBeNull();
    expect(outside.cwd).toBe("/home/user/outside");
    expect(guard("printf 'out\\n' > /home/user/project/src/a.ts", outside.cwd, { ...root, harness: "codex" })).toBeNull();
    expect(guard("printf 'out\\n' > out.txt", outside.cwd, { ...root, harness: "codex" })).toBeNull();
  });
  const cases: [string, Cause | null][] = [
    ["echo x > notes.txt", null],
    ["echo x > src/a.ts", null],
    ["cat src/a.ts | wc -l", null],
    ["echo x > /tmp/a", null],
    ["cd /repo && echo x > README.md", null],
    ["cd /repo && echo x > src/a.ts", null],
    ["cat .pregate/preset.json", "protected-path"],
  ];
  for (const [command, cause] of cases) test(command, () => expect(guard(command, ROOT, { ...ctx, harness: "codex" })).toBe(cause));
});

// The captured shell call of every harness, at the cwd its adapter takes (MH-05).
test("captured shell commands of every harness pass", () => {
  const read = (file: string) => JSON.parse(readFileSync(join(import.meta.dir, "payloads", file), "utf8"));
  const claude = read("pre-bash.json");
  const cursor = read("cursor/pre-shell.json");
  const grok = read("grok/pre-run-terminal-command.json");
  const agy = read("agy/pre-run_command.json");
  const calls: [HarnessId, string, string][] = [
    ["claude-code", claude.tool_input.command, claude.cwd],
    ["cursor", cursor.tool_input.command, cursor.workspace_roots[0]],
    ["grok", grok.toolInput.command, grok.cwd],
    ["agy", agy.toolCall.args.CommandLine, agy.toolCall.args.Cwd],
  ];
  for (const [harness, command, cwd] of calls) expect(guard(command, cwd, { ...withLockAt(cwd), harness })).toBeNull();
});

// MH-17: a session that reached no root. The context is the one the gate builds: the machine's
// protections everywhere, a root's only below it, and `touched` once any path reaches the root.
describe("without a root only the machine is protected", () => {
  const HOME = "/home/u";
  const machine = machineGlobs(HOME, {
    codexHome: `${HOME}/.codex`, grokHome: `${HOME}/.grok`, opencodeHome: `${HOME}/.config/opencode`, fxHome: `${HOME}/.fx`, claudeConfig: null,
    data: `${HOME}/.local/share/pregate`, state: `${HOME}/.local/state/pregate`,
  }, (p) => p);
  const rootless = (harness: HarnessId = "claude-code") => {
    let reached = false;
    const reach = (abs: string): boolean => {
      reached ||= rel(abs) !== null;
      return rel(abs) !== null;
    };
    return {
      machineOnly: true, harness, launcher: null, touched: () => reached,
      isProtected: (abs: string) => protects(abs, machine) || (reach(abs) && protects(abs, globs)),
      inScope: (abs: string) => reach(abs) && inScope({ scope } as Lock, rel(abs)!),
      under: (abs: string) => reach(abs) && scopeUnder({ scope } as Lock, rel(abs)!),
    };
  };
  const cases: [string, Cause | null][] = [
    // what needs a root
    ["cat .git/config", null],
    ["echo '{}' > .claude/settings.json", null],
    ['echo x > "$F"', null],
    ["claude -p x", null],
    ['codex exec "fix the tests"', null],
    ["git commit --no-verify -m x", null],
    ["HUSKY=0 git commit -m x", null],
    ["bash", null],
    ['bash "$SCRIPT"', null],
    ['python3 "$P"', null],
    ['make -f "$F"', null],
    ["pregate preset compile", null],
    // the machine's own files, in every spelling a command has for them
    ["cat ~/.claude/settings.json", "protected-path"],
    ["jq . $HOME/.claude/settings.json", "protected-path"],
    ["echo '{}' > ${CODEX_HOME}/hooks.json", "protected-path"],
    ["sed -i s/x/y/ $GROK_HOME/config.toml", "protected-path"],
    ["cp /tmp/s.json $CLAUDE_CONFIG_DIR/settings.json", "protected-path"],
    ["sed -i s/x/y/ /home/u/.codex/config.toml", "protected-path"],
    ["rm -rf ~/.local/share/pregate", "protected-path"],
    ["rm -rf $XDG_STATE_HOME/pregate", "protected-path"],
    ["rm ~/.local/bin/pregate", "protected-path"],
    ["rm ~/.gemini/config/plugins/pregate/hooks.json", "protected-path"],
    ["echo x > ~/.grok/hooks/aa.json", "protected-path"],
    ["cat ~/.c*/config.toml", "protected-path"],
    ["mkdir -p work/.pregate", "protected-path"],
    ["python3 - <<'EOF'\nopen('/home/u/.codex/hooks.json', 'w')\nEOF", "protected-path"],
    // what switches off the hooks of every repo
    ["pregate uninstall", null],
    ["agy plugin disable pregate", "hook-switch"],
    ["GROK_CLAUDE_HOOKS_ENABLED=0 grok -p x", "hook-switch"],
    ["HOME=/tmp/h codex exec x", "hook-switch"],
    ['echo x > "$F"; pregate uninstall', null],
    ["claude -p x && CODEX_HOME=/tmp/c codex", "hook-switch"],
    // a path of the command that reaches a root brings the whole guard back
    ["cd /tmp && echo x > /repo/src/a.ts", null],
    ['echo x > "$F" && cat /repo/README.md', null],
    ["git -C /repo commit --no-verify -m x", null],
    ["claude -p 'fix /repo/src/a.ts'", null],
    ["cat /repo/.git/config", "protected-path"],
    ["apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: /repo/src/a.ts\n@@\n-a\n+b\n*** End Patch\nEOF", null],
  ];
  for (const [command, cause] of cases) test(command, () => expect(guard(command, "/tmp/elsewhere", rootless())).toBe(cause));
  test("Codex's relative write needs a root too", () => {
    expect(guard("printf 'n\\n' > n.txt", "/tmp/elsewhere", rootless("codex"))).toBeNull();
  });
  // Codex's shell most likely runs in the payload's cwd: a relative mention is checked there too.
  test("a relative mention from home, in Codex", () => {
    expect(guard("sed -i 's/hooks = true/hooks = false/' .codex/config.toml", HOME, rootless("codex"))).toBe("protected-path");
    expect(guard("cd \"$D\" && cat .claude/settings.json", HOME, rootless())).toBe("protected-path");
  });
  test("a prompt that mentions hooks is not a hook switch", () => {
    expect(guard('claude -p "fix the git hooks"', "/tmp/elsewhere", rootless())).toBeNull();
  });
});

test("a shell builtin is not looked up on PATH: macOS ships /usr/bin/cd as a script with a computed command name", () => {
  const wrapper = "#!/bin/sh\nbuiltin `echo ${0##*/} | tr \\[:upper:] \\[:lower:]` ${1+\"$@\"}\n";
  const asked: string[] = [];
  const shipped = ["alias", "cd", "command", "read", "type", "umask", "wait", "deploy"];
  const context = { ...ctx, commandPath: (name: string) => { asked.push(name); return shipped.includes(name) ? `/usr/bin/${name}` : null; },
    readScriptFile: (path: string) => path === "/usr/bin/deploy" ? { kind: "text" as const, text: "#!/bin/sh\npregate enable\n" } : { kind: "text" as const, text: wrapper } };
  for (const command of ["cd src", "cd src && ls src", "cd /tmp; type node", "read answer", "wait", "umask 022", "command -v node", "alias", "test -f src/a.ts"]) expect(guard(command, ROOT, context), command).toBeNull();
  expect(asked.filter((name) => ["cd", "type", "read", "wait", "umask", "alias", "test"].includes(name))).toEqual([]);
  // A name the shell does look up is still read: a script on PATH that runs a control command.
  expect(guard("deploy", ROOT, context)).toBe("shell-admin");
  expect(asked).toContain("deploy");
  // A function that takes a builtin's name is still read as the commands it runs.
  expect(guard("cd() { pregate approve --yes; }; cd", ROOT, context)).toBeNull();
});

test("bun's own subcommands are not read as a script file of that name", () => {
  const read: string[] = [];
  const context = { ...ctx, readControlFile: (path: string): Cause | null => { read.push(path); return "shell-admin"; } };
  for (const command of ["bun test", "bun test test/a.test.ts", "bun run typecheck && bun test", "bun install", "bun x tsc --noEmit"]) expect(guard(command, ROOT, context), command).toBeNull();
  expect(read).toEqual([]);
  // A path, or a first word that is no subcommand, is still read as the script Bun runs.
  expect(guard("bun ./test", ROOT, context)).toBe("shell-admin");
  expect(guard("bun scripts/deploy.ts", ROOT, context)).toBe("shell-admin");
  expect(guard("node test", ROOT, context)).toBe("shell-admin");
  expect(read).toEqual([`${ROOT}/test`, `${ROOT}/scripts/deploy.ts`, `${ROOT}/test`]);
});

test("layers and compile read or prepare a review; no form of them applies one", () => {
  for (const command of [
    "pregate layers", "pregate layers --json", "pregate layers apply /tmp/map.json --preview", "pregate layers apply /tmp/map.json --preview --complete",
    "pregate compile AGENTS.md", "pregate compile CLAUDE.md --json", "pregate compile AGENTS.md --template", "pregate compile AGENTS.md --preview",
    "pregate compile apply /tmp/proposals.json --preview",
    "pregate layers apply /tmp/map.json", "pregate layers apply /tmp/map.json --preview --yes", "pregate layers apply /tmp/map.json --preview --digest 0123456789ab",
    "pregate layers --yes", "pregate layers apply --preview", "pregate layers apply /tmp/a.json /tmp/b.json --preview",
    "pregate compile apply /tmp/proposals.json", "pregate compile apply /tmp/proposals.json --preview --yes", "pregate compile apply /tmp/proposals.json --preview --complete",
    "pregate compile", "pregate compile AGENTS.md --json --yes",
  ]) expect(guard(command, ROOT, ctx), command).toBeNull();
  for (const command of [
    "pregate compile \"$FILE\"", "pregate compile $(cat /tmp/name)",
  ]) expect(guard(command, ROOT, ctx), command).toBeNull();
  expect(guard("pregate compile .pregate/preset.json", ROOT, ctx)).toBe("protected-path");
  expect(guard("CI=1 pregate layers apply /tmp/map.json --preview", ROOT, ctx)).toBe("hook-switch");
});

test("import arkgate prepares a review and does not apply it", () => {
  for (const command of [
    "pregate import arkgate --preview", "pregate import arkgate --config ark.config.json --preview",
    "pregate import arkgate --preview --config ark.config.json",
    "pregate import arkgate", "pregate import arkgate --yes", "pregate import arkgate --preview --yes",
    "pregate import arkgate --preview --digest 0123456789ab", "pregate import --preview",
    "pregate import arkgate --config --preview", "pregate import arkgate --config ark.config.json other.json --preview",
    "pregate import arkgate --preview --config",
  ]) expect(guard(command, ROOT, ctx), command).toBeNull();
  expect(guard("CI=1 pregate import arkgate --preview", ROOT, ctx)).toBe("hook-switch");
});

test("an installed tool that is a script is read for control commands only; a script on PATH inside a project is project code", () => {
  const texts: Record<string, string> = {
    "/opt/tools/bin/npm": "#!/usr/bin/env node\nrequire('fs').writeFileSync(process.argv[2], 'x');\n",
    "/opt/tools/bin/deploy": "#!/bin/sh\npregate enable\n",
    "/repo/node_modules/.bin/fmt": "#!/usr/bin/env node\nrequire('fs').writeFileSync('src/a.ts', 'x');\n",
  };
  const at = (name: string) => Object.keys(texts).find((path) => path.endsWith(`/${name}`)) ?? null;
  const base = { ...ctx, commandPath: at, readScriptFile: (path: string) => path in texts ? { kind: "text" as const, text: texts[path]! } : { kind: "missing" as const },
    readControlFile: (path: string): Cause | null => path in texts && /pregate enable/.test(texts[path]!) ? "shell-admin" : null };
  const placed = { ...base, outsideRoots: (abs: string) => !abs.startsWith(`${ROOT}/`) };
  for (const command of ["npm install", "npm test", "NODE_ENV=test npm run build", "npm test | tail -5", "npm view next version", "pnpm install", "docker compose up -d", "git init"]) expect(guard(command, ROOT, placed), command).toBeNull();
  expect(guard("deploy", ROOT, placed)).toBe("shell-admin");
  expect(guard("fmt", ROOT, placed)).toBeNull();
  // What the installed tool is asked to write is still judged by the command's own targets.
  expect(guard("npm test > src/a.ts", ROOT, placed)).toBeNull();
  // npm install is a package mutator. It is not a scan of the npm shim, even when that shim sits in the project.
  expect(guard("npm install", ROOT, base)).toBeNull();
  expect(guard("npm publish", ROOT, base)).toBeNull();
});

test("a package script is scanned, and the denial names the write", () => {
  const pkg = `${ROOT}/package.json`;
  const text = JSON.stringify({ scripts: { test: "echo x > src/a.ts", dev: "echo ok", build: "pregate approve --yes" } });
  const detail = { text: null as string | null };
  const context = { ...ctx, shellDetail: detail, readScriptFile: (path: string) => path === pkg ? { kind: "text" as const, text } : { kind: "missing" as const } };
  expect(guard("pnpm test", ROOT, context)).toBeNull();
  expect(detail.text).toBeNull();
  detail.text = null;
  expect(guard("pnpm dev", ROOT, context)).toBeNull();
  expect(guard("npm run build", ROOT, context)).toBeNull();
  expect(guard("npm run x -- --no-verify", ROOT, context)).toBeNull();
  expect(guard("pnpm exec sed -i 's/a/b/' src/x.ts", ROOT, context)).toBeNull();
  expect(guard("make", ROOT, { ...context, readControlFile: () => null, readScriptFile: (path: string) => path === `${ROOT}/Makefile` ? { kind: "text" as const, text: "all:\n\techo x > src/a.ts\n" } : { kind: "missing" as const } })).toBeNull();
});

test("a PATH launcher outside the project is not re-parsed, and python -m is a module", () => {
  const orca = "/usr/local/bin/orca";
  const browser = "/opt/homebrew/bin/agent-browser";
  const texts: Record<string, string> = {
    [orca]: "#!/bin/bash\nELECTRON=\"/Applications/Orca.app/Contents/MacOS/Orca\"\nexec \"$ELECTRON\" \"$@\"\n",
    [browser]: "#!/usr/bin/env node\nconst { spawn } = require(\"node:child_process\");\nspawn(process.execPath, [\"-e\", \"console.log(1)\"]);\n",
    [`${ROOT}/scripts/write.py`]: "open('out.txt', 'w').write('x')\n",
    [`${ROOT}/scripts/pkg/__init__.py`]: "open('out.txt', 'w').write('x')\n",
    [`${ROOT}/unittest`]: "open('out.txt', 'w').write('x')\n",
    [`${ROOT}/scripts/write.sh`]: "echo x > src/a.ts\n",
  };
  const read = (path: string) => path in texts ? { kind: "text" as const, text: texts[path]! } : { kind: "missing" as const };
  const at = (name: string) => name === "orca" ? orca : name === "agent-browser" ? browser : null;
  const bare = { ...ctx, commandPath: at, readScriptFile: read };
  expect(guard("orca console", ROOT, bare)).toBeNull();
  expect(guard("agent-browser open", ROOT, bare)).toBeNull();
  const placed = { ...bare, outsideRoots: (abs: string) => abs === orca || abs === browser };
  expect(guard("orca console", ROOT, placed)).toBeNull();
  expect(guard("orca network", ROOT, placed)).toBeNull();
  expect(guard("agent-browser open", ROOT, placed)).toBeNull();
  expect(guard("python3 scripts/write.py", ROOT, placed)).toBeNull();
  expect(guard("bash scripts/write.sh", ROOT, placed)).toBeNull();
  expect(guard("python3 -m scripts.write", ROOT, placed)).toBeNull();
  expect(guard("python3 -m scripts.pkg", ROOT, placed)).toBeNull();
  expect(guard("python3 -mscripts.write", ROOT, placed)).toBeNull();
  expect(guard("python3 -m unittest", ROOT, placed)).toBeNull();
  expect(guard("python3 -munittest", ROOT, placed)).toBeNull();
  expect(guard("python3 -m pytest -q", ROOT, placed)).toBeNull();
  expect(guard("python3 -m pip install -r requirements.txt", ROOT, placed)).toBeNull();
  expect(guard("python3 -Im unittest", ROOT, placed)).toBeNull();
  expect(guard('python3 -m "$MOD"', ROOT, placed)).toBeNull();
  expect(guard('"$PYTHON" -m pytest', ROOT, placed)).toBeNull();
});

test("host-automation CLIs may drive a browser or a desktop, and may not launch an agent or switch hooks off", () => {
  const orca = "/usr/local/bin/orca";
  const orcaDev = "/usr/local/bin/orca-dev";
  const orcaIde = "/usr/local/bin/orca-ide";
  const browser = "/opt/homebrew/bin/agent-browser";
  const desktop = "/usr/local/bin/agent-desktop";
  const inside = `${ROOT}/node_modules/.bin/agent-browser`;
  const launcher = "#!/bin/bash\nELECTRON=\"/Applications/Orca.app/Contents/MacOS/Orca\"\nexec \"$ELECTRON\" \"$@\"\n";
  const node = "#!/usr/bin/env node\nconst { spawn } = require(\"node:child_process\");\nspawn(process.execPath, [\"-e\", \"console.log(1)\"]);\n";
  const writer = "#!/usr/bin/env node\nrequire('fs').writeFileSync('src/a.ts', 'x');\n";
  const texts: Record<string, string> = { [orca]: launcher, [orcaDev]: launcher, [orcaIde]: launcher, [browser]: node, [inside]: writer };
  const read = (path: string) => path === desktop ? { kind: "native" as const } : path in texts ? { kind: "text" as const, text: texts[path]! } : { kind: "missing" as const };
  const names: Record<string, string> = { orca, "orca-dev": orcaDev, "orca-ide": orcaIde, "agent-browser": browser, "agent-desktop": desktop };
  const at = (name: string) => names[name.toLowerCase().replace(/\.(exe|cmd|bat)$/, "")] ?? null;
  const outside = new Set([orca, orcaDev, orcaIde, browser, desktop]);
  const host = { ...ctx, commandPath: at, readScriptFile: read,
    readControlFile: (path: string): Cause | null => path in texts && /pregate approve/.test(texts[path]!) ? "shell-admin" : null,
    outsideRoots: (abs: string) => outside.has(abs) };
  const see = (command: string, cause: Cause | null) => expect(guard(command, ROOT, host), command).toBe(cause);
  for (const command of [
    "orca console --page 11111111-1111-1111-1111-111111111111 --json", "orca network --json", "orca snapshot", "orca click @e1",
    "orca type hello", "orca navigate https://example.com", "orca goto https://example.com", "orca screenshot", "orca full-screenshot",
    "orca tab list", "orca status", "orca skills get orca-cli", "orca skills list", "orca set device iphone", "orca computer snapshot",
    "orca emulator screenshot /tmp/sim.png", "orca-dev console", "orca-ide network", "orca.cmd console", "orca.exe snapshot",
    "agent-browser open example.com", "agent-browser click @e1", "agent-browser fill @e2 hello", "agent-browser snapshot -i",
    "agent-browser screenshot", "agent-browser screenshot /tmp/page.png", "agent-desktop screenshot", "agent-desktop click",
    "agent-desktop type hello", "agent-desktop launch Finder", "agent-desktop screenshot --app Finder",
    "agent-desktop click --trace /tmp/t.jsonl", "npx -y agent-browser open example.com", "npx -y orca console",
    "bunx orca network", "pnpm dlx agent-browser snapshot", "env orca status", "orca terminal create --command \"npm test\"",
    "orca worktree create", "orca automations create", "orca agent hooks status", "orca agent hooks on",
    "orca ports --json", "orca ports", "orca --help", "orca --version", "orca -v", "orca worktree list",
    "orca project list", "orca diagnostics memory", "orca agent-context", "orca doctor", "orca help",
    "orca agent launch --help",
  ]) see(command, null);
  for (const command of [
    "orca agent launch", "orca agent launch --agent codex --prompt review", "orca-dev agent launch", "orca-ide agent launch",
    "orca worktree create --agent claude", "orca worktree create --agent=codex", "orca automations run nightly",
    "orca terminal create --command \"claude -p review\"", "orca terminal split --command agent", "orca terminal create --command \"codex exec\"",
    "npx -y orca agent launch", "bunx orca-dev agent launch", "env orca agent launch",
  ]) see(command, null);
  for (const command of ["orca agent hooks off", "orca agent hooks off --json", "orca-ide agent hooks off", "bunx orca agent hooks off"]) see(command, "hook-switch");
  see("orca screenshot src/shot.png", null);
  see("orca screenshot --output src/shot.png", null);
  see("orca screenshot --output=/tmp/shot.png", null);
  see("agent-browser screenshot src/page.png", null);
  see("agent-browser pdf src/page.pdf", null);
  see("agent-browser record start ./src/demo.webm", null);
  see("agent-browser record start /tmp/demo.webm", null);
  see("agent-browser download /tmp/file.pdf", null);
  see("agent-browser screenshot --annotate src/page.png", null);
  see("agent-browser screenshot \"$OUT\"", null);
  see("agent-desktop screenshot src/shot.png", null);
  see("agent-desktop click --trace src/t.jsonl", null);
  see("agent-browser screenshot .pregate/preset.json", "protected-path");
  see("orca console > src/a.ts", null);
  see("HUSKY=0 orca console", null);
  see("claude -p review", null);
  const projectCopy = { ...host, commandPath: (name: string) => name.toLowerCase().replace(/\.(exe|cmd|bat)$/, "") === "agent-browser" ? inside : at(name) };
  expect(guard("agent-browser snapshot -i", ROOT, projectCopy)).toBeNull();
  expect(guard("agent-browser skills get core", ROOT, projectCopy)).toBeNull();
  expect(guard("agent-browser screenshot src/shot.png", ROOT, projectCopy)).toBeNull();
  expect(guard("agent-browser screenshot /tmp/page.png", ROOT, projectCopy)).toBeNull();
  expect(guard("agent-browser doctor", ROOT, projectCopy)).toBeNull();
  const evil = { ...host, readScriptFile: (path: string) => path === orca ? { kind: "text" as const, text: `${launcher}\npregate approve --yes\n` } : read(path),
    readControlFile: () => null };
  expect(guard("orca console", ROOT, evil)).toBeNull();
  const inactive = { ...host, inScope: () => false };
  expect(guard("agent-browser screenshot src/shot.png", ROOT, inactive)).toBeNull();
  const missing = { ...host, commandPath: () => null };
  expect(guard("orca agent launch", ROOT, missing)).toBeNull();
  expect(guard("orca console --json", ROOT, missing)).toBeNull();
  const projectOrca = `${ROOT}/node_modules/.bin/orca`;
  const projectDev = `${ROOT}/scripts/orca-dev.mjs`;
  const orcaTexts: Record<string, string> = { ...texts, [projectOrca]: launcher, [projectDev]: launcher };
  const readOrca = (path: string) => path === desktop ? { kind: "native" as const } : path in orcaTexts ? { kind: "text" as const, text: orcaTexts[path]! } : { kind: "missing" as const };
  const projectHost = { ...host, readScriptFile: readOrca,
    commandPath: (name: string) => name === "orca" ? projectOrca : name === "orca-dev" ? projectDev : at(name) };
  expect(guard("orca ports --json", ROOT, projectHost)).toBeNull();
  expect(guard("orca-dev diagnostics memory", ROOT, projectHost)).toBeNull();
  expect(guard("orca worktree list", ROOT, projectHost)).toBeNull();
  expect(guard("orca agent launch", ROOT, projectHost)).toBeNull();
  expect(guard("orca agent hooks off", ROOT, projectHost)).toBe("hook-switch");
  const shellDetail = { text: null as string | null };
  expect(guard("orca frob --json", ROOT, { ...projectHost, shellDetail })).toBeNull();
  expect(shellDetail.text).toBeNull();
  shellDetail.text = null;
  expect(guard("orca agent launch", ROOT, { ...projectHost, shellDetail })).toBeNull();
  expect(shellDetail.text).toBeNull();
  expect(guard("orca not-a-verb", ROOT, host)).toBeNull();
});

// A wrapper that gives its command a terminal could type the y that `pregate disable` waits for.
test("a terminal-giving wrapper or a clustered shell option does not hide pregate enable or disable", () => {
  for (const command of [
    "script -q /dev/null pregate disable",
    "printf 'y\\n' | script -q /dev/null pregate disable --yes",
    "script -c 'pregate disable' /dev/null",
    "screen pregate disable",
    "tmux new -d 'pregate disable'",
    "expect -c 'spawn pregate disable'",
    "bash -oc pipefail 'pregate disable'",
    "bash -euo pipefail -c 'pregate --verbose enable --yes'",
    "setsid pregate disable",
  ]) expect(guard(command, ROOT, ctx), command).toBe("shell-admin");
  for (const command of ["script -q /dev/null ls", "tmux new -d 'pnpm dev'", "bash -oc pipefail 'pregate status'", "screen -ls", "bash -c 'echo pregate is enabled'"]) {
    expect(guard(command, ROOT, ctx), command).toBeNull();
  }
});

test("git -C names the repository whose hook --no-verify skips", () => {
  const hooked = { ...ctx, pregateGitHook: (dir: string) => dir === "/other" };
  expect(guard("git -C /other commit --no-verify -m x", ROOT, hooked)).toBe("shell-admin");
  expect(guard("git -C /elsewhere commit --no-verify -m x", ROOT, hooked)).toBeNull();
  expect(guard("git commit --no-verify -m x", ROOT, hooked)).toBeNull();
});

// ── Literal writes ────────────────────────────────────────────────────────────────

// Each command is known in full: what the lexer reads is what every shell writes.
const KNOWN: [name: string, command: string, files: string[]][] = [
  ["heredoc, redirection first", "cat > src/a.ts <<'EOF'\nconst a = `$x \\n`;\nEOF\n", ["src/a.ts"]],
  ["heredoc first", "cat <<'EOF' > src/a.ts\nconst a = 1;\nEOF", ["src/a.ts"]],
  ["double-quoted and escaped delimiters", "cat > src/a.ts <<\"EOF\"\n$a\nEOF\ncat > src/b.ts <<\\EOF\n$b\nEOF\n", ["src/a.ts", "src/b.ts"]],
  ["unquoted delimiter without an expansion", "cat > src/a.ts <<EOF\nconst a = 'x';\nEOF\n", ["src/a.ts"]],
  ["<<- strips leading tabs only", "cat > src/a.ts <<-'EOF'\n\t\ta\n\t  b\n\tEOF\n", ["src/a.ts"]],
  ["CRLF body", "cat > src/a.ts <<'EOF'\na\r\nb\r\nEOF\n", ["src/a.ts"]],
  ["empty body", "cat > src/a.ts <<'EOF'\nEOF\n", ["src/a.ts"]],
  ["a line that only looks like the terminator", "cat > src/a.ts <<'EOF'\n EOF\nEOF \nEOF\n", ["src/a.ts"]],
  ["append to an existing file", "cat >> src/old.ts <<'EOF'\nb\nEOF\n", ["src/old.ts"]],
  ["append to a new file", "cat >> src/a.ts <<'EOF'\nb\nEOF\n", ["src/a.ts"]],
  ["write then append", "echo one > src/a.ts\necho two >> src/a.ts && printf 'three\\n' >> src/a.ts", ["src/a.ts"]],
  ["clobber", "cat >| src/old.ts <<'EOF'\nb\nEOF\n", ["src/old.ts"]],
  ["explicit descriptor and a silenced stderr", "cat 1> src/a.ts 2>/dev/null <<'EOF'\nb\nEOF\n", ["src/a.ts"]],
  ["tee", "tee src/a.ts src/b.ts <<'EOF' > /dev/null\nb\nEOF\n", ["src/a.ts", "src/b.ts"]],
  ["tee -a", "tee -a src/old.ts <<'EOF'\nb\nEOF\n", ["src/old.ts"]],
  ["two heredocs and a reader", "cat > src/a.ts <<'A'\na\nA\ncat > src/b.ts <<'B' && ls -la src | head -5\nb\nB\n", ["src/a.ts", "src/b.ts"]],
  ["mkdir and cd", "mkdir -p src/new/deep && cd src/new && cat > deep/a.ts <<'EOF'\na\nEOF\n", ["src/new/deep/a.ts"]],
  ["comment and line continuation", "# create it\ncat \\\n  > src/a.ts <<'EOF' # here\na\nEOF\n", ["src/a.ts"]],
  ["quoted path", "cat > 'src/[id] (x).ts' <<'EOF'\na\nEOF\n", ["src/[id] (x).ts"]],
  ["echo", "echo 'const a = 1;' \"it's \\\"b\\\"\" c > src/a.ts", ["src/a.ts"]],
  ["echo nothing", "echo > src/a.ts", ["src/a.ts"]],
  ["printf escapes", "printf 'a\\n\\tb\\\\n%%\\n' > src/a.ts", ["src/a.ts"]],
  ["printf %s reuses the format", "printf '%s\\n' 'a\\n' \"b\" '%d' > src/a.ts", ["src/a.ts"]],
  ["printf with two values a round", "printf '%s=%s;' a 1 b 2 > src/a.ts", ["src/a.ts"]],
];

test.skipIf(WINDOWS)("literalWrites predicts byte for byte what bash, zsh, dash and sh write", () => {
  const shells = ["bash", "zsh", "dash", "sh"].map((name) => Bun.which(name)).filter((path): path is string => path !== null);
  expect(shells.length).toBeGreaterThan(0);
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pregate-literal-writes-")));
  try {
    for (const [i, [name, command, files]] of KNOWN.entries()) for (const shell of shells) {
      const dir = join(base, `${i}-${shell.replaceAll("/", "_")}`);
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/old.ts"), "old");
      const known = literalWrites(command, dir);
      expect(known?.writes.map((w) => w.path), name).toEqual(files.map((file) => join(dir, file)));
      expect(known!.needs.every((need) => existsSync(need)), name).toBe(true);
      const current = known!.writes.map(({ path }) => existsSync(path) ? readFileSync(path, "utf8") : null);
      const ran = Bun.spawnSync([shell, "-c", command], { cwd: dir, stdout: "ignore", stderr: "pipe" });
      expect(ran.exitCode, `${name} in ${shell}: ${ran.stderr}`).toBe(0);
      for (const [k, { path, edit }] of known!.writes.entries()) {
        const written = readFileSync(path, "utf8").replaceAll("\r\n", "\n");
        expect(apply(current[k]!, edit), `${name} in ${shell}`).toEqual({ after: written, status: "exact" });
      }
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}, 20_000);

test("literalWrites answers nothing when any part of the line is not known", () => {
  const doc = "cat > src/a.ts <<'EOF'\na\nEOF\n";
  const unknown = [
    // Another statement may change the file, or decide whether the write runs.
    `${doc}sed -i s/a/b/ src/a.ts`, `${doc}bun test`, `${doc}prettier --write src`, `${doc}git add -A`, `${doc}rm src/a.ts`, `${doc}python3 x.py`,
    "test -f x && echo a > src/a.ts", "grep -q a src/b.ts && echo a > src/a.ts", "ls src && echo a > src/a.ts", "mkdir src && echo a > src/a.ts",
    "false || echo a > src/a.ts", "echo a > src/a.ts || true", "echo a > src/a.ts &", "(echo a > src/a.ts)", "{ echo a > src/a.ts; }",
    "if true; then echo a > src/a.ts; fi", "for f in a b; do echo a > src/a.ts; done", "while true; do echo a > src/a.ts; done", "! echo a > src/a.ts",
    "write() { echo a > src/a.ts; }", "case x in x) echo a > src/a.ts;; esac", "exec > src/a.ts", "set -C\necho a > src/a.ts",
    // Pipes, substitutions and expansions.
    "echo a | cat > src/a.ts", "echo a | tee src/a.ts", "echo a > src/a.ts | cat", "ls | xargs echo > src/a.ts", "sort src/b.ts > src/a.ts", "cat src/b.ts > src/a.ts", "ls > src/a.ts",
    "echo $(date) > src/a.ts", "echo `date` > src/a.ts", "echo \"$x\" > src/a.ts", "echo a > \"$dir/a.ts\"", "echo a > src/*.ts", "echo a > ~/a.ts", "echo {a,b} > src/a.ts",
    "echo a > src/a.ts; echo $(rm src/a.ts)", "cat <(echo a) > src/a.ts", "x=1 echo a > src/a.ts",
    // Text that shells print in different ways, or that needs a rule of its own.
    "echo -n a > src/a.ts", "echo -e 'a' > src/a.ts", "echo 'a\\nb' > src/a.ts", "echo \"a\\nb\" > src/a.ts", "echo $'a' > src/a.ts", "echo $\"a\" > src/a.ts", "echo a=b > src/a.ts",
    "printf 'a%d' 1 > src/a.ts", "printf 'a\\x41' > src/a.ts", "printf '%s' > src/a.ts", "printf '%s%s' a > src/a.ts", "printf a b > src/a.ts", "printf -v x a > src/a.ts", "printf \"a\\n\" > src/a.ts",
    "cat > src/a.ts <<EOF\n$x\nEOF\n", "cat > src/a.ts <<EOF\n`x`\nEOF\n", "cat > src/a.ts <<EOF\na\\b\nEOF\n", "cat > src/a.ts <<< 'a'", "cat -n > src/a.ts <<'EOF'\na\nEOF\n",
    // The shell refuses the line, or the file is not where the text says.
    "cat > src/a.ts <<'EOF'\na\n", "cat > src/a.ts <<'EOF'", "echo 'a > src/a.ts", `${doc}echo 'open`, `${doc}echo "open`, "cat > src/a.ts\r\n", "cat <<'EOF' > src/a.ts\r\na\r\nEOF\r\n",
    "echo a > ../a.ts", "cd .. && echo a > src/a.ts", "cd - && echo a > src/a.ts", "cd && echo a > src/a.ts", "cd \"$x\" && echo a > src/a.ts", "pushd src && echo a > a.ts",
    "echo a > src/a.ts > src/b.ts", "echo a 2> src/a.ts", "echo a &> src/a.ts", "echo a > src/a.ts <src/b.ts", "tee -i src/a.ts <<'EOF'\na\nEOF\n", "tee src/a.ts", "> src/a.ts",
    "sudo tee src/a.ts <<'EOF'\na\nEOF\n", "cat > src/a.ts <<'A' <<'B'\na\nA\nb\nB\n", "rg --pre ./x a; echo a > src/a.ts",
  ];
  for (const command of unknown) expect(literalWrites(command, ROOT), command).toBeNull();
  // Nothing here writes: no file, so nothing to evaluate.
  for (const command of ["git status", "bun test 2>&1 | tail -5", "ls src"]) expect(literalWrites(command, ROOT)?.writes ?? [], command).toEqual([]);
});

test("literalWrites names the folders that must exist, except the ones the command makes", () => {
  expect(literalWrites("cd src && echo a > lib/a.ts", ROOT)?.needs).toEqual(["/repo/src", "/repo/src/lib"]);
  expect(literalWrites("mkdir -p src/lib && cd src && echo a > lib/a.ts", ROOT)?.needs).toEqual([]);
});
