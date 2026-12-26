# nuxt

Data-only rule pack for Nuxt 4 TypeScript projects. Source version **1.3.0**. Syntax checks use the `typescript` grammar (`.ts` fixtures only); the version pin reads `package.json` and lockfiles. No executable code, no `.vue` template grammar (the engine checks the `<script>` blocks of `.vue` files). Nuxt 3 has no patched line for the advisories fixed in 4.7.0.

## Stance

Nuxt owns the server/client boundary, the SSR payload, and hydration. Code that reaches across the boundary — importing `server/` into app code, bare `fetch`, `process.env`, unkeyed `useState`, unvalidated bodies, nondeterministic setup values, absolute fetch URLs, exported request scope — compiles, then leaks, double-fires, or mismatches at runtime. So do an unreturned `navigateTo` in middleware and a `useAsyncData` handler that returns nothing. These rules flag those shapes. Everything the syntax tree cannot decide — auto-import presence, middleware order, plugin naming, `ClientOnly` fallbacks, Nitro presets, `useFetch` key dedupe — lives in [BACKLOG.md](BACKLOG.md).

## User control

The contract is the repository preset, not this pack. Take every pack, some packs, or some rules:

- Omit a pack by leaving it out of `sources`.
- Omit a methodology by leaving it out of `methodologies`.
- Turn one rule down or off with `overrides` (`off`, `warn`, `ask`, or `deny`). The key is `nuxt/NUXT-SERVER-001`.
- When two methodologies disagree on one dimension, pick a side in `resolve`.
- `enforcement: "shadow"` sets the preset default. An override's `enforcement` selects `enforce`, `shadow` or `advisor` for one alias or check. The builtin core enforces under a `shadow` or `enforce` default and informs under `advisor`. See [preset examples](../presets/README.md).

## Rules

| ID | Flags | Why | Default severity |
| --- | --- | --- | --- |
| `NUXT-SERVER-001` | Importing `~/server/...` (also `@/`, relative) from app code, static and runtime loaders. | Bundles server-only code into the client. | deny |
| `NUXT-FETCH-001` | Bare `fetch(...)` (also `globalThis.fetch`) in pages/components/composables/app. | Double-fires across SSR and skips payload dedupe. A fetch in an event handler is correct, and the syntax does not separate the two. | warn |
| `NUXT-ENV-001` | `process.env` reads (dot and bracket) in app code. | Leaks secrets or yields undefined in the client bundle. | deny |
| `NUXT-STATE-001` | `useState()` with no key, including generic-only forms. | Merges every instance into one shared slot. | deny |
| `NUXT-VALID-001` | `readBody(event)` in `server/` without schema validation. | Unshaped payloads reach writes and business logic. | deny |
| `NUXT-HYDR-001` | `Math.random()` / `Date.now()` in app setup code. Mount hooks, timers, `onX`/`handleX` functions and actions inside a composable pass. | Server and client render different values; hydration mismatches. | warn |
| `NUXT-URL-001` | Absolute `http(s)` URLs in app `fetch`/`useFetch`/`useAsyncData`/`$fetch`. | Pins an origin and bypasses the Nitro proxy. A third-party API looks the same, so the default is a warning. | warn |
| `NUXT-CTX-001` | Exporting a binding named `event` or `context` from `server/` files. A parameter with that name passes. | Leaks request scope across requests. | warn |
| `NUXT-NAV-001` | A `navigateTo(...)` or `abortNavigation(...)` statement that is neither awaited nor returned. | Middleware only redirects or cancels when the result is returned; a floating call lets the guarded page render. | deny |
| `NUXT-ASYNC-001` | A block-bodied `useAsyncData`/`useLazyAsyncData` handler with no valued `return`. | The handler must return a truthy value, or the client refetches during hydration. | deny |
| `NUXT-META-001` | `process.browser/client/dev/server/test` in app code. | Soft-deprecated since Nuxt 3.12; use the `import.meta` flags. | warn |
| `NUXT-PIN-001` | `nuxt` in `package.json` or a lockfile can install >=3.0.0 and <4.7.0. | GHSA-jxc9-w3j6-pwp2, GHSA-vrh2-cfcx-c3fg, and GHSA-h5xj-x893-p5f7 are fixed only in 4.7.0. Nuxt 3 has no patched line. | warn |
| `NUXT-RULES-001` | `routeRules` in `nuxt.config` that cache `'/**'` beside a page rule whose path does not end in `/**`, when `nuxt` is below 4.7.0. | That page's `/_payload.json` skips redirect, proxy, headers, cors, `ssr: false`, and cache exclusions (GHSA-jxc9-w3j6-pwp2). | warn |
| `NUXT-BUILDER-001` | `builder: 'rspack'` in `nuxt.config` when `nuxt` is >= 4.7.0. | Deprecated in 4.7.0 in favour of `builder: 'rsbuild'`. | warn |
| `NUXT-ERR-001` | `return createError(...)` in a server route or middleware. | Returning createError() from a Nitro handler serializes the error object as a normal response instead of halting middleware execution and sending the HTTP error status. | deny |

## File evidence

Nuxt files use auto-imports, so a file often has no import that names the framework. The rules for app and server code apply only when a `package.json` above the file names `nuxt` or `@nuxt/kit`. A Next.js `app` directory or an Express `server` directory is not matched.

## Methodologies

- `nuxt/server` — NUXT-SERVER-001, NUXT-VALID-001, NUXT-URL-001, NUXT-CTX-001, NUXT-ERR-001
- `nuxt/data` — NUXT-FETCH-001, NUXT-ENV-001, NUXT-STATE-001, NUXT-HYDR-001, NUXT-NAV-001, NUXT-ASYNC-001, NUXT-META-001
- `nuxt/security` — NUXT-PIN-001, NUXT-RULES-001, NUXT-BUILDER-001. Not part of any bundled preset. Select it with `pregate pack enable nuxt/security`.

## Fixture coverage and limits

`pregate rules test packs/nuxt` runs **96** real fixtures (at least 2 pass + 2 fail + 1 trap per check). Every trap fails as required: dynamic server imports, member-call fetch, bracket env access, generic-only `useState`, size-limit-without-schema bodies, deferred `Date.now`, loopback absolute URLs, `context`-aliased scope exports, an unreturned `abortNavigation` on an `if` arm, an `useAsyncData` handler whose only `return` is in a nested callback, the Nuxt 2 `process.browser` flag, a nested lockfile `nuxt` 3.16.2 under a 4.7.0 root, a double-quoted `'/**'` cache rule beside `ssr: false` on a dynamic path, and `builder: 'rspack' as const`.

The hydration rule cannot tell `onMounted` from setup scope, so it flags all app-code `Math.random`/`Date.now` and documents the narrow reading in BACKLOG.md. The unkeyed-`useState` rule matches syntactically empty argument lists only. Cross-file facts (who imports what, where a value flows) stay out of scope.

<!-- BEGIN generated reference -->

Generated from the current CLI and source manifests by `bun scripts/docs-reference.ts`. Do not edit this section by hand.

## Exact rule contract

Category: **library**. Version: `1.3.0`. 15 distinct check IDs.

Methodologies: `nuxt/data` (preview), `nuxt/security` (preview), `nuxt/server` (preview).

Run `pregate pack show --library nuxt --json` for every rule's severity, defaults, provenance, repair guidance and limits. The reviewed preset determines effective policy; these defaults are not a claim of complete framework compliance.
<!-- END generated reference -->
