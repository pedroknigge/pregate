# Security Policy

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| 0.0.x   | :white_check_mark: |

## Security Model

Pregate enforces a strict trust boundary between AI coding agents and repository governance:

- **Protected Contract**: agent edit tools and the shell commands the guard can read are denied when they write `.pregate/preset.json`, `.pregate/pregate.lock.json`, `.git/hooks`, or harness hook configurations (`~/.claude/settings.json`, `~/.cursor/hooks.json`, `~/.codex/`, `~/.grok/`, `~/.gemini/antigravity-cli/`). The shell guard is a heuristic over command text: a program it cannot read can still write these files. What closes that gap is the comparison, not the guard: `pregate check --ratchet` in CI fails on any contract loosening between the base and the head unless a maintainer accepts its digest in the repository variable `PREGATE_ACCEPT_CONTRACT`. Stop does not compare contracts, and the pre-commit check prints a note and lets the commit through. The CI check is the boundary. Protect `.pregate/` and `.github/workflows/` with CODEOWNERS and required reviews. See [docs/guarantees.md](docs/guarantees.md).
- **Human approval is a review step, not a barrier against the agent**: a contract change is applied by `pregate approve <code>`, by `--yes`, or by a `y` typed on `/dev/tty` (`CONIN$` on Windows). A pipe is not that typed `y`. The code and `--yes` need no terminal, so an agent could run them; the approval log records such a confirmation as `via: "yes"`, and the pull request plus the CI ratchet decide what is accepted. An interactive Claude Code or agy session asks the human before the command runs. `pregate disable`, and an `enable` that adds excluded folders, need a terminal or `PREGATE_UNATTENDED_APPROVAL=1` already set in the environment (`CI` alone is not enough). Do not set it where an agent runs. A hook in an enabled project denies `pregate enable`, `pregate disable` and an assignment of that variable.
- **Consent tampering is detected, not prevented**: consent and session records belong to the user account. When a session's root loses its consent, Stop and `pregate status` warn.
- **Deterministic Offline Gate**: Pre-execution and commit checks execute locally without network calls or arbitrary code execution from untrusted repositories.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities (such as shell-guard bypasses, harness hook escapes, consent forgery, or path-traversal flaws) in public GitHub issues.

Instead, report vulnerabilities privately via **[GitHub Security Advisories](https://github.com/pedroknigge/pregate/security/advisories/new)**.

Include:
1. The Pregate version (`pregate --version`) and operating system.
2. The agent harness (if applicable) and minimal reproduction steps or fixture.
3. The expected vs. actual security boundary behavior.

We will acknowledge receipt within 48 hours and coordinate a fix and disclosure timeline with you.
