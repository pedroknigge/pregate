# pqc-readiness coverage backlog

- **Certificates and deployed endpoints.** Their algorithms are not in the source. `PQC-FIT-001` and `PQC-FIT-003` ask for evidence.
- **Generic signing calls.** `createSign("SHA256")` or `key.sign(...)` does not name the key type. The inventory lists the place that creates the key.
- **Keys from a file or a key service.** The algorithm is in the key or in the service.
- **TLS group lists.** A list with only classical groups is a useful finding, but the option names differ in each runtime and need reviewed fixtures.
- **Classical packages for Python, Go and Rust in `PQC-STR-005`.** The common libraries contain classical and post-quantum algorithms, so an import does not decide.
