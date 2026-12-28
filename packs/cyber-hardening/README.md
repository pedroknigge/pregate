# cyber-hardening rules pack

Optional rules for cryptography, transport security, injection sinks, secrets and delivery evidence. The references are OWASP Top 10:2025 and the NIST publications that each rule names, reviewed on 2026-12-26. The pack is not affiliated with OWASP or NIST.

**This is a static check. It is not a penetration test, a vulnerability scanner or a compliance certification.** A finding is a reason to review that line. A pass says only that the listed forms were not found.

## Selectable policies

All four methodologies are **preview**.

### `cyber-hardening/crypto-hygiene`

| Rule | Language | Requirement | Default |
| --- | --- | --- | --- |
| `CH-CRYPTO-001` | TS/JS, Python, Go | SHA-1 and MD5 do not give the collision resistance that a new digital signature needs. | deny |
| `CH-CRYPTO-002` | TS/JS, Python, Go, Rust | Store a password with a salted password hashing scheme that has a cost factor. | warn |
| `CH-CRYPTO-003` | TS/JS, Python, Go | DES is broken, and three-key TDEA encryption is disallowed after 2023. RC4 and Blowfish are not approved algorithms. | deny |
| `CH-CRYPTO-004` | Python | ECB shows which plaintext blocks are equal. The draft revision proposes to retire it as a confidentiality mode. | deny |
| `CH-CRYPTO-005` | TS/JS, Python, Go | An initialization vector must not repeat for the same key. | deny |
| `CH-CRYPTO-006` | TS/JS, Python, Go, Rust | An RSA modulus shorter than 2048 bits gives less than 112 bits of security and is disallowed. | deny |
| `CH-CRYPTO-007` | TS/JS, Python, Go, Rust | RSA key transport with PKCS#1 v1.5 padding is disallowed after 2023. | deny |
| `CH-CRYPTO-008` | TS/JS | The crypto-js maintainers state that the library is discontinued and point to the native Crypto module. | warn |
| `CH-TLS-001` | TS/JS, Python, Go, Rust | TLS 1.0 and TLS 1.1 are deprecated and must not be negotiated. | deny |

### `cyber-hardening/owasp-sinks`

| Rule | Language | Requirement | Default |
| --- | --- | --- | --- |
| `CH-OWASP-001` | TS/JS, Python | An XML parser that resolves external entities reads files and URLs that the document names. | deny |
| `CH-OWASP-002` | TS/JS, Python | A template that is built from data executes the expressions in that data. | ask |
| `CH-OWASP-003` | TS/JS, Python | A session cookie must have Secure and HttpOnly. A SameSite=None cookie must also have Secure. | deny |
| `CH-OWASP-004` | TS/JS, Python | A script policy with unsafe-inline, unsafe-eval or a wildcard does not stop an injected script. | warn |
| `CH-OWASP-005` | Go, Rust | A token must have a verified signature before its claims are used. | deny |
| `CH-OWASP-006` | TS/JS | node-serialize runs functions that the serialized text contains. | deny |
| `CH-OWASP-007` | Python, Go | A credential must not go to a log. | warn |
| `CH-OWASP-008` | TS/JS, Python | A security check that fails must deny. | ask |
| `CH-OWASP-009` | Python | An error response must not contain the internal state of the server. | warn |

### `cyber-hardening/secrets`

| Rule | Language | Requirement | Default |
| --- | --- | --- | --- |
| `CH-SEC-001` | paths | Private keys and environment files must stay out of version control. | deny |
| `CH-SEC-002` | Python, Go, Rust | A credential must not be a literal in the source. | deny |

### `cyber-hardening/assurance-gates`

Project evidence. Each requirement stays unverified, and does not block, until a project binds a reviewed command. The pack never supplies the command. See [project fitness](../../docs/features/project-fitness.md).

- `CH-FIT-001`: The deployed responses carry HSTS, a script policy without unsafe-inline or a wildcard, X-Content-Type-Options, a frame-ancestors rule and a Referrer-Policy.
- `CH-FIT-002`: The deployed endpoints refuse TLS 1.1 and older, support TLS 1.3, offer no weak cipher suite and have a valid certificate.
- `CH-FIT-003`: Each release has a software bill of materials, and no known critical or high vulnerability is open past its remediation date.
- `CH-FIT-004`: The complete git history has no credential that is still valid.
- `CH-FIT-005`: A current dynamic test or an external penetration test covers the deployed application, and no critical or high finding is open.
- `CH-FIT-006`: Automated tests prove that each role and each tenant is refused the objects and actions of the others.
- `CH-FIT-007`: Each release is built from a fixed lockfile, and its artifacts have a signature or a provenance attestation that a consumer can verify.

## What other packs already cover

This pack does not repeat a rule that another pack has for the same language. Select those packs also:

| Form | Rule |
| --- | --- |
| Certificate verification switched off | `security-audit/SA-PY-TLS-001`, `SA-GO-TLS-001`, `SA-RS-TLS-001`, `node/NODE-TLS-001` |
| ECB in TypeScript | `security-audit/SA-ECB-001` |
| JWT verification switched off in TypeScript and Python | `security-audit/SA-JWT-001` |
| Unsafe Python deserializers | `security-audit/SA-PY-YAML-001`, `SA-PY-DESER-001` |
| Insecure cookie literals in Express | `express/EX-COOKIE-001` |
| Credentials, stack traces in TypeScript | `vibe-proof/VP-SECRET-001`, `VP-STACK-001` |
| Secrets in a Node log | `node/NODE-LOGSECRET-001` |

## Trial on public code

On 2026-12-26 the static rules ran on 22 public repositories (among them Django, Airflow, Ansible, Vault, Gitea, Strapi, Directus, Caddy, rustls and reqwest). `cyber-hardening` gave 27 findings in about 38,000 files. The review removed private keys in Rust test modules, benchmark code and a traceback behind a debug condition. What remains is mostly protocol compatibility code: SHA-1 signatures, 3DES in PKCS#7, TLS 1.0 options and script policies with unsafe-inline. The trial changed the rules, so it is not an independent precision measurement, and the pack stays `no evidence` until a blind sample is labeled.

## Inspect, validate and adopt

```sh
pregate rules test --library cyber-hardening
pregate pack show --library cyber-hardening --json
pregate guide --preview --packs cyber-hardening
# Read the preview, then a human runs the printed pregate approve <code>.
```

`pack add` does not select a preview methodology; `pack enable cyber-hardening/<methodology>` or `guide --preview --packs` does. In an existing project, `--ratchet` keeps the findings that exist today as known debt.

[BACKLOG.md](BACKLOG.md) records what is not a check yet and why.

<!-- BEGIN generated reference -->

Generated from the current CLI and source manifests by `bun scripts/docs-reference.ts`. Do not edit this section by hand.

## Exact rule contract

Category: **practice**. Version: `1.0.0`. 20 static checks and 7 project obligations.

Methodologies: `cyber-hardening/assurance-gates` (preview), `cyber-hardening/crypto-hygiene` (preview), `cyber-hardening/owasp-sinks` (preview), `cyber-hardening/secrets` (preview).

Run `pregate pack show --library cyber-hardening --json` for every rule's severity, defaults, provenance, repair guidance and limits. The reviewed preset determines effective policy; these defaults are not a claim of complete framework compliance.
<!-- END generated reference -->
