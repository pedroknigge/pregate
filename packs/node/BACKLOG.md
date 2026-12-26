# node backlog (candidates — never warn)

These Node topics are not decidable as data-only singleton patterns yet. They
stay here as candidates and MUST NOT become warn-level checks without a
decidable shape plus fixtures.

The engine primitive `forbidden-path` has landed. It can name a committed `.env`,
`*.pem`, or private key. Binding it is still a candidate: the globs and the
`exclude` for samples such as `.env.example` are not a Node rule yet.

- unhandledRejection coverage across files — `NODE-UNCAUGHT-001` sees one `on`/`once`/`addListener` call. A handler registered in another file, or a named function that exits, is still unseen. Status: candidate for cross-file proof.
- committed `.env` as a path fact — `NODE-ENVFILE-001` is fitness. The forbidden-path primitive in `packs/ENGINE-REQUESTS.md` section 6 has landed; this pack has not bound it, so a committed `.env` is still not a Node syntax finding. Status: candidate.
- stream backpressure — needs data-flow (write return + drain handling), not one call. Status: candidate.
- cluster sizing — needs deploy topology (CPU count, hosting), not syntax. Status: candidate.
- ESM/CJS package.json interop — needs package.json `type` plus import shape jointly. Status: candidate.
- listen backlog — needs runtime tuning context (port, backlog arg, platform). Status: candidate.
- Worker thread communication channel saturation — measuring message queue pressure on `Worker` instances requires runtime event loop metrics. Status: candidate.
- Memory leaks in EventEmitter listeners — unremoved `.on()` listeners cannot be distinguished from perpetual application-lifetime subscribers without lifecycle traces. Status: candidate.
- request path of a sync call — `NODE-SYNC-001` sees that a call is in a function, not that a request reaches it. A startup helper in a library is still reported, and a sync call in a server's module body is not. A long-running process with no server, timer, schedule, worker or message handler in the same file reads as a program. Status: candidate for call-graph proof.
- host process of an exit — `NODE-EXIT-001` reads "has an export" as "is a library". A command-line program that exports its commands and imports no known parser is still reported. A function that a library exports as `start` or `main` is not. Status: candidate for package.json `bin` plus `main`.
- repeated configuration reads — `NODE-SYNC-001` leaves a read in a function named `loadConfig` or `certificates` alone. A request handler can call that function for each request, and the file does not show it. A class that a handler constructs for each request is the same case. Status: candidate for call-graph proof.
- parent side of a child process — `NODE-EXIT-001` leaves a file named `child-process` alone. A library file with that name that only starts children runs in the host. Status: candidate for import proof.
- example server — `NODE-SYNC-001` and `NODE-ROUTE-001` leave `examples/` in the root alone, also when the example handles requests. Status: accepted limit.
- comparison check of a value — `NODE-ENVPARSE-001` still reports `if (process.env.X?.includes("[")) throw`. The same syntax can compare a request with a secret. Status: candidate.
