# cyber-hardening coverage backlog

- **MD5 and SHA-1 outside signatures and passwords.** Most uses are checksums, cache keys and protocol identifiers. A rule on each call would give many false notices. It needs a sign that the digest protects something.
- **Pinned packages with known vulnerabilities.** `dependency-pin` compares one package and one range for each check, and the ranges change every week. `CH-FIT-003` asks for a scan with a current database instead.
- **Server-side request forgery, path traversal and open redirect.** They need one-hop alias taint. See [engine requests](../ENGINE-REQUESTS.md).
- **Dockerfile, GitHub Actions, Kubernetes and Terraform.** They need grammars that the engine does not have.
- **pycrypto.** It has the same import name as pycryptodome, so an import does not tell them apart.
- **`*.pem` and `*.key` files.** Many are public certificates. A project can add them with the `globs` parameter of `CH-SEC-001`.
- **Fail-open checks and cookies in Go, secrets in Rust logs.** No reviewed form with a low rate of false notices yet.
- **Values that reach a call through a variable.** A fixed IV, a key size or an algorithm name in a variable is not followed.
