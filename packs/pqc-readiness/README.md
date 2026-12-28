# pqc-readiness rules pack

Optional rules for the move to post-quantum cryptography. The references are NIST FIPS 203, 204 and 205, NIST IR 8547 (final, October 2026), NIST SP 800-208 and RFC 10024, reviewed on 2026-12-26. The pack is not affiliated with NIST.

**This is a static check. It does not certify that a system is quantum-safe.** NIST deprecates RSA, ECDSA, EdDSA, DH and ECDH after 2030 and disallows them after 2035. They are approved today, so an inventory notice is not a defect.

## Selectable policies

All three methodologies are **preview**.

### `pqc-readiness/quantum-inventory`

Lists where the code uses quantum-vulnerable algorithms. The rules warn, and they run at commit and in CI, not on each edit. Key exchange is the first item to migrate, because recorded traffic can be decrypted later.

| Rule | Language | Requirement | Default |
| --- | --- | --- | --- |
| `PQC-INV-001` | TS/JS, Python, Go, Rust | RSA, ECDSA, EdDSA, DH and ECDH are deprecated after 2030 and disallowed after 2035 in NIST standards. | warn |
| `PQC-INV-002` | TS/JS, Python, Go, Rust | RSA, ECDSA, EdDSA, DH and ECDH are deprecated after 2030 and disallowed after 2035 in NIST standards. | warn |
| `PQC-INV-003` | TS/JS, Python, Go, Rust | RSA, ECDSA, EdDSA, DH and ECDH are deprecated after 2030 and disallowed after 2035 in NIST standards. | warn |
| `PQC-INV-004` | TS/JS, Python, Go, Rust | RSA, ECDSA, EdDSA, DH and ECDH are deprecated after 2030 and disallowed after 2035 in NIST standards. | warn |
| `PQC-INV-005` | TS/JS, Python, Go, Rust | RSA, ECDSA, EdDSA, DH and ECDH are deprecated after 2030 and disallowed after 2035 in NIST standards. | warn |
| `PQC-INV-006` | TS/JS, Python, Go, Rust | The symmetric standards at the 112-bit security level, SHA-224 among them, are disallowed in 2030. AES-128 is not affected. | warn |

### `pqc-readiness/strict-pqc`

For modules that already migrated. Do not select it for a complete repository: limit each rule with the `within` parameter (`paths` for `PQC-STR-005`).

| Rule | Language | Requirement | Default |
| --- | --- | --- | --- |
| `PQC-STR-001` | TS/JS, Python, Go, Rust | RSA, ECDSA, EdDSA, DH and ECDH are deprecated after 2030 and disallowed after 2035 in NIST standards. | deny |
| `PQC-STR-002` | TS/JS, Python, Go, Rust | RSA, ECDSA, EdDSA, DH and ECDH are deprecated after 2030 and disallowed after 2035 in NIST standards. | deny |
| `PQC-STR-003` | TS/JS, Python, Go, Rust | The final standards ML-KEM, ML-DSA and SLH-DSA are not interoperable with the Kyber, Dilithium and SPHINCS+ submissions. | deny |
| `PQC-STR-004` | TS/JS, Python, Go, Rust | NIST recommends ML-KEM-768 as the default parameter set. | warn |
| `PQC-STR-005` | TS/JS | RSA, ECDSA, EdDSA, DH and ECDH are deprecated after 2030 and disallowed after 2035 in NIST standards. | deny |

### `pqc-readiness/ir8547-transition`

Project evidence. Each requirement stays unverified, and does not block, until a project binds a reviewed command. The pack never supplies the command. See [project fitness](../../docs/features/project-fitness.md).

- `PQC-FIT-001`: A current cryptographic bill of materials covers the code, the TLS endpoints and the certificates.
- `PQC-FIT-002`: A reviewed migration plan has an owner and an order of work for the 2030 deprecation and the 2035 disallowance, with recorded-traffic risk first. High value federal systems have earlier dates: key establishment by the end of 2030 and signatures by the end of 2031.
- `PQC-FIT-003`: The deployed endpoints support TLS 1.3 and negotiate a hybrid group such as X25519MLKEM768 with a client that offers it.
- `PQC-FIT-004`: The signature or key establishment algorithm can change through configuration, and data that the old algorithm protected can still be read or verified.
- `PQC-FIT-005`: If the project signs with LMS or XMSS, no one-time key index is used twice, also after a restore or a failover. Otherwise the reviewed assertion records that neither is in use.

## Decisions

- **AES-128 is not reported.** IR 8547 keeps AES-128 and retires only the symmetric standards at the 112-bit level, SHA-224 among them.
- **A hybrid passes the strict rules.** A file that names ML-KEM, ML-DSA or SLH-DSA next to the classical algorithm is read as a hybrid. The rule does not prove that the two are combined correctly.

## Trial on public code

On 2026-12-26 the static rules ran on 22 public repositories (among them Django, Airflow, Ansible, Vault, Gitea, Strapi, Directus, Caddy, rustls and reqwest). The inventory gave about 230 notices. The sampled ones name real uses of the algorithms; about half were in one JWT library that implements them. The trial changed the rules, so it is not an independent precision measurement, and the pack stays `no evidence` until a blind sample is labeled.

## Inspect, validate and adopt

```sh
pregate rules test --library pqc-readiness
pregate pack show --library pqc-readiness --json
pregate guide --preview --packs pqc-readiness
# Read the preview, then a human runs the printed pregate approve <code>.
```

`pack add` does not select a preview methodology; `pack enable pqc-readiness/<methodology>` or `guide --preview --packs` does. In an existing project, `--ratchet` keeps the findings that exist today as known debt.

[BACKLOG.md](BACKLOG.md) records what is not a check yet and why.

<!-- BEGIN generated reference -->

Generated from the current CLI and source manifests by `bun scripts/docs-reference.ts`. Do not edit this section by hand.

## Exact rule contract

Category: **practice**. Version: `1.0.0`. 11 static checks and 5 project obligations.

Methodologies: `pqc-readiness/ir8547-transition` (preview), `pqc-readiness/quantum-inventory` (preview), `pqc-readiness/strict-pqc` (preview).

Run `pregate pack show --library pqc-readiness --json` for every rule's severity, defaults, provenance, repair guidance and limits. The reviewed preset determines effective policy; these defaults are not a claim of complete framework compliance.
<!-- END generated reference -->
