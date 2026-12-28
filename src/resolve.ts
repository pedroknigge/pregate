// Import resolution for the layer and package rules: relative paths, the nearest tsconfig's paths,
// baseUrl and extends, workspace packages by name, and re-export chains. Layers are decided by path,
// so a target that does not exist yet (written in the same batch) still resolves to where it would be.
import { grammarOf, imports, parse, type Parsed } from "./ts.ts";
import type { ImportsOf, Read } from "./types.ts";
import { resolveGo, resolvePython } from "./module-resolve.ts";
import { resolveRust } from "./rust-resolve.ts";

interface TsPaths {
  baseUrl: string | null;                            // root-relative folder; "" is the root
  paths: { pattern: string; targets: string[] }[];   // targets root-relative, `*` kept
  missing?: string[];                                // extended packages that are not installed
  outer?: TsPaths;                                   // the root config, tried after a package's own
}
// `workspace`: reached by a workspace package's name, which was an external import before.
export type Resolved = { rel: string; workspace?: true } | "external" | "unresolved";
// `condition`: a file that a `#name` import reaches only under another condition of package.json.
export interface Edge { spec: string; to: Resolved; condition?: true }
type Found = { baseUrl?: string; paths?: TsPaths["paths"]; pathsDir?: string };   // tsconfig values as the extends chain sets them

const EXTENSIONS = [".ts", ".tsx", ".d.ts", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const MAX_HOPS = 3;
const MAX_FILES = 32;
// A package name, optionally scoped, with a subpath: `#x`, `~/x` and `@/x` are aliases, not packages.
const PACKAGE = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(\/.*)?$/i;

// One Read is one consistent view of the project, so what resolution learns from manifests and
// configs is kept per reader: a run reads each of them once, not once per import.
interface Memo {
  configs: Map<string, TsPaths | null | "invalid">;
  nested: Map<string, string | null>;      // folder -> nearest tsconfig.json or jsconfig.json below the root
  packages: Map<string, { dir: string; manifest: Record<string, unknown> } | null>;   // by workspace package name
  root?: { name: string | null; globs: string[] };   // the root package.json and pnpm-workspace.yaml
}
const memos = new WeakMap<Read, Memo>();

function memoOf(read: Read): Memo {
  let memo = memos.get(read);
  if (!memo) memos.set(read, memo = { configs: new Map(), nested: new Map(), packages: new Map() });
  return memo;
}

// The config that governs `fromRel`: the nearest tsconfig.json, or jsconfig.json where there is none, at or
// above its folder, with the root one behind it. null: there is no config. "invalid": that config, or a config it extends,
// is missing or unreadable (fail closed rather than falling back silently to root).
export function loadTsPaths(read: Read, fromRel?: string): TsPaths | null | "invalid" {
  const root = loadConfig("tsconfig.json", read) ?? loadConfig("jsconfig.json", read);
  const at = fromRel === undefined ? null : nestedConfig(dirname(fromRel), read);
  const own = at === null ? null : loadConfig(at, read);
  if (own === "invalid") return "invalid";
  if (own === null) return root;
  return root === null || root === "invalid" ? own : { ...own, outer: root };
}

function nestedConfig(dir: string, read: Read): string | null {
  if (dir === "" || outside(dir)) return null;
  const { nested } = memoOf(read);
  if (!nested.has(dir)) {
    const file = [`${dir}/tsconfig.json`, `${dir}/jsconfig.json`].find((path) => read(path) !== null);
    nested.set(dir, file ?? nestedConfig(dirname(dir), read));
  }
  return nested.get(dir)!;
}

function loadConfig(file: string, read: Read): TsPaths | null | "invalid" {
  const { configs } = memoOf(read);
  if (!configs.has(file)) configs.set(file, parseConfig(file, read));
  return configs.get(file)!;
}

// An extended package that is not installed (a fresh clone) is not a broken repo: shared presets
// practically never set paths or baseUrl, so the chain goes on without it and `missing` names it.
function parseConfig(config: string, read: Read): TsPaths | null | "invalid" {
  if (read(config) === null) return null;
  const found: Found = {};
  const missing: string[] = [];
  const top = dirname(config);
  const extended = (dir: string, spec: string): string | "missing" | null => {
    const at = extendedConfig(dir, spec, read);
    if (at !== null || !uninstalledPackage(dir, spec, read)) return at;
    if (!missing.includes(spec)) missing.push(spec);
    return "missing";
  };
  // The config itself wins over what it extends; of several extends, the later wins (TS 5).
  const visit = (file: string, chain: string[]): boolean => {
    const text = read(file);
    const json = text === null || chain.includes(file) ? null : jsonc(text);
    const dir = dirname(file);
    if (!isObject(json) || !adopt(found, json.compilerOptions ?? {}, dir, top)) return false;
    const parents = json.extends === undefined ? [] : [json.extends].flat();
    return parents.every((p) => typeof p === "string") && [...parents].reverse().every((p) => {
      const parent = extended(dir, p as string);
      return parent === "missing" || (parent !== null && visit(parent, [...chain, file]));
    });
  };
  if (!visit(config, [])) return "invalid";
  const baseUrl = found.baseUrl ?? null;
  const from = baseUrl ?? found.pathsDir ?? "";
  const paths = (found.paths ?? []).map(({ pattern, targets }) => ({ pattern, targets: targets.map((t) => placed(from, t, top)) }));
  return missing.length ? { baseUrl, paths, missing } : { baseUrl, paths };
}

// The one line a command shows when import resolution runs without an uninstalled tsconfig preset.
export function tsconfigNotice(read: Read): string | null {
  const ts = loadTsPaths(read);
  const names = ts !== null && ts !== "invalid" ? ts.missing ?? [] : [];
  return names.length ? `tsconfig extends ${names.join(", ")}, which ${names.length === 1 ? "is" : "are"} not installed; run your package manager install for exact import resolution.` : null;
}

// One config's baseUrl and paths, unless a config that extends it already set them; false when they
// are not what TypeScript accepts. `dir` is the config's folder, which its relative values start from;
// `top` is the folder of the config that was loaded, which `${configDir}` names.
function adopt(found: Found, options: unknown, dir: string, top: string): boolean {
  if (!isObject(options)) return false;
  if (found.baseUrl === undefined && options.baseUrl !== undefined) {
    if (typeof options.baseUrl !== "string") return false;
    found.baseUrl = placed(dir, options.baseUrl, top);
  }
  if (found.paths === undefined && options.paths !== undefined) {
    const entries = isObject(options.paths) ? Object.entries(options.paths) : null;
    if (!entries?.every(([, t]) => Array.isArray(t) && t.every((x) => typeof x === "string"))) return false;
    found.paths = entries.map(([pattern, targets]) => ({ pattern, targets: targets as string[] }));
    found.pathsDir = dir;
  }
  return true;
}

// A shared config writes `${configDir}/src/*` to name the folder of the config that extends it.
function placed(dir: string, path: string, top: string): string {
  const own = /^\$\{configDir\}(.*)$/s.exec(path);
  return own ? join(top, own[1]!) : join(dir, path);
}

// With an invalid tsconfig any bare specifier may be an alias of anything: it is "unresolved". So is a
// specifier whose target the runtime reads differently from its text: a query or a fragment (the
// runtime drops it, a path join would not), a backslash, and `.`/`..` inside a bare specifier, which
// Node and Bun normalize after the package root (`pkg/../../src/x` reaches src/x).
export function resolve(fromRel: string, spec: string, ts: TsPaths | null | "invalid", read: Read, base?: string): Resolved {
  const grammar = grammarOf(fromRel);
  if (grammar === "python") return resolvePython(fromRel, spec, read, base);
  if (grammar === "go") return resolveGo(fromRel, spec, read);
  if (grammar === "rust") return resolveRust(fromRel, spec, read, base);
  if (/[?\\]|.#/.test(spec)) return "unresolved";   // a leading `#` is a subpath alias (`#db`)
  if (spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../")) return local(join(dirname(fromRel), spec), read);
  if (ts === "invalid" || spec.split("/").some((seg) => seg === "." || seg === "..")) return "unresolved";
  const byConfig = ts && (configured(fromRel, spec, ts, read) ?? (ts.outer ? configured(fromRel, spec, ts.outer, read) : null));
  if (byConfig) return byConfig;
  if (spec.startsWith("#")) return subpathImport(fromRel, spec, read);
  if (/^(node|bun):/.test(spec)) return "external";
  if (!PACKAGE.test(spec) || packageOf(spec) === ownName(read)) return "unresolved";
  // A workspace package that does not resolve to a file stays external, as every package was.
  const rel = workspaceModule(spec, read);
  return rel === null ? "external" : { rel, workspace: true };
}

// What one import reaches. A `#name` import has more than one answer: package.json can map it to a package,
// which then counts under its own name, and to another target for each condition. A file of another condition
// can be a build output, so its own re-exports are not followed.
export function importEdges(fromRel: string, i: { spec: string; base?: string }, ts: TsPaths | null | "invalid", read: Read): Edge[] {
  const own: Edge = { spec: i.spec, to: resolve(fromRel, i.spec, ts, read, i.base) };
  if (!i.spec.startsWith("#")) return [own];
  const { dir, targets } = subpathTargets(dirname(fromRel), i.spec, read);
  const others = targets.flatMap((target): Edge[] => {
    if (target.startsWith("./")) {
      const file = targetFile(dir, target, read);
      return file === null || (typeof own.to === "object" && own.to.rel === file) ? [] : [{ spec: i.spec, to: { rel: file }, condition: true }];
    }
    return packageTarget(target) ? [{ spec: target, to: resolve(fromRel, target, null, read) }] : [];
  });
  return [own, ...others];
}

function configured(fromRel: string, spec: string, ts: TsPaths, read: Read): Resolved | null {
  const alias = aliasOf(spec, ts);
  if (alias) {
    // The wildcard may end next to a `..` of its own (`@d*` with `@d../infra`): normalize as TypeScript does.
    const candidates = alias.targets.map((t) => join("", t.replace("*", () => alias.rest)));
    const found = candidates.map((c) => (outside(c) ? null : locate(c, read))).find((c) => c !== null);
    if (found) return { rel: found };
    // As TypeScript does, a name that no target holds goes on to the packages: `"*": ["types/*"]` does not
    // make `react` a local file, nor does `@acme/*` an installed `@acme/ui`. Any other name is a file to come.
    return alias.every || installed(dirname(fromRel), spec, read) ? null : local(candidates[0]!, read);
  }
  const underBase = ts.baseUrl != null ? locate(join(ts.baseUrl, spec), read) : null;
  return underBase ? { rel: underBase } : null;
}

// What a module re-exports (`export … from`), followed through local modules: MAX_HOPS re-exports deep
// and MAX_FILES files read at most. A module past the last hop is read only to see whether the chain
// goes on; if it does, it cannot be established and the answer is "too-deep". So is a module with a
// parse error: error recovery can wrap an `export … from` in an ERROR node and hide it.
export function reexportTargets(rel: string, ts: TsPaths | null | "invalid", read: Read, importsOf?: ImportsOf): Edge[] | "too-deep" {
  const edges: Edge[] = [];
  const modules = (file: string): string[] => {
    if (grammarOf(file) !== "python") return [file];
    const parents: string[] = [];
    for (let dir = dirname(file); dir; dir = dirname(dir)) {
      const init = `${dir}/__init__.py`;
      if (init !== file && read(init) !== null) parents.push(init);
    }
    return [file, ...parents];
  };
  let frontier = grammarOf(rel) ? modules(rel) : [];
  const seen = new Set(frontier);
  // A module in another package resolves its own imports with that package's config.
  const tsOf = (file: string) => (grammarOf(file) === "typescript" || grammarOf(file) === "tsx") && nestedConfig(dirname(file), read) !== null ? loadTsPaths(read, file) : ts;
  let reads = 0;
  for (let hop = 1; ; hop++) {
    const texts = frontier.flatMap((file) => {
      const text = read(file);
      return text === null ? [] : [{ file, text }];
    });
    if (!texts.length) return edges;
    if ((reads += texts.length) > MAX_FILES) return "too-deep";
    const next: string[] = [];
    for (const { file, text } of texts) {
      const exported = exportedImports(file, text, importsOf);
      if (exported === "too-deep") return "too-deep";
      if (exported.length && hop > MAX_HOPS) return "too-deep";
      for (const i of exported) {
        const reached: Edge[] = i.literal ? importEdges(file, i, tsOf(file), read) : [{ spec: i.spec, to: "unresolved" }];
        edges.push(...reached);
        for (const { to, condition } of reached) if (typeof to === "object" && !condition && grammarOf(to.rel)) {
          for (const module of modules(to.rel)) if (!seen.has(module)) {
            seen.add(module);
            next.push(module);
          }
        }
      }
    }
    frontier = next;
  }
}

function exportedImports(file: string, text: string, importsOf?: ImportsOf): ReturnType<typeof imports> | "too-deep" {
  let found: ReturnType<typeof imports>;
  if (importsOf) {
    const facts = importsOf(file, text);
    if (facts.hasError) return "too-deep";
    found = facts.imports;
  } else {
    const own = importsOfTree(parse(file, text));
    if (own === "too-deep") return own;
    found = own;
  }
  return found.filter((item) => item.kind === "reexport" || (grammarOf(file) === "python" && item.kind === "dynamic"));
}

function importsOfTree(parsed: Parsed): ReturnType<typeof imports> | "too-deep" {
  try {
    return parsed.root.hasError ? "too-deep" : imports(parsed);
  } finally { parsed.root.tree.delete(); }
}

// The longest prefix wins, as in TypeScript; a pattern without `*` matches only itself.
function aliasOf(spec: string, ts: TsPaths): { targets: string[]; rest: string; every: boolean } | null {
  let best: { targets: string[]; rest: string; prefix: number; every: boolean } | null = null;
  for (const { pattern, targets } of ts.paths) {
    const star = pattern.indexOf("*");
    const [head, tail] = star < 0 ? [pattern, null] : [pattern.slice(0, star), pattern.slice(star + 1)];
    const hit = tail === null ? spec === head : spec.startsWith(head) && spec.endsWith(tail) && spec.length >= head.length + tail.length;
    const prefix = tail === null ? Infinity : head.length;
    if (hit && targets.length && (!best || prefix > best.prefix)) {
      best = { targets, rest: tail === null ? "" : spec.slice(head.length, spec.length - tail.length), prefix, every: pattern === "*" };
    }
  }
  return best;
}

function installed(dir: string, spec: string, read: Read): boolean {
  return PACKAGE.test(spec) && moduleDirs(dir).some((m) => read(`${m}/${packageOf(spec)}/package.json`) !== null);
}

// `#db` through `imports` of the nearest package.json, as Node reads it: the first file that is here, else
// the package. A target that is not here (a build output) leaves the import unresolved.
function subpathImport(from: string, spec: string, read: Read): Resolved {
  const { dir, targets } = subpathTargets(dirname(from), spec, read);
  for (const target of targets) {
    const file = target.startsWith("./") ? targetFile(dir, target, read) : null;
    if (file !== null) return { rel: file };
  }
  const named = targets.find(packageTarget);
  return named === undefined ? "unresolved" : resolve(from, named, null, read);
}

// Every target of a `#name` import, those of the conditions that TypeScript and Node read first.
function subpathTargets(dir: string, spec: string, read: Read): { dir: string; targets: string[] } {
  const text = read(dir === "" ? "package.json" : `${dir}/package.json`);
  if (text === null) return dir === "" ? { dir, targets: [] } : subpathTargets(dirname(dir), spec, read);
  const imports = jsonc(text)?.imports;
  return { dir, targets: isObject(imports) ? [...new Set(mappedTargets(imports, spec, true))] : [] };
}

function targetFile(dir: string, target: string, read: Read): string | null {
  const path = join(dir, target);
  return outside(path) ? null : locate(path, read);
}

function packageTarget(target: string): boolean {
  return PACKAGE.test(target) || /^(node|bun):/.test(target);
}

function local(path: string, read: Read): Resolved {
  return outside(path) ? "unresolved" : { rel: locate(path, read) ?? path };
}

// A package that imports itself by name reaches its own files through `exports` in package.json.
function ownName(read: Read): string | null {
  return rootManifest(read).name;
}

// The file `spec` names inside a workspace package: what its package.json declares, then the usual
// source entries. null: not a workspace package, or nothing it declares is a file here.
function workspaceModule(spec: string, read: Read): string | null {
  const name = packageOf(spec), found = workspacePackage(name, read);
  if (found === null) return null;
  const { dir, manifest: pkg } = found, sub = spec.slice(name.length + 1);
  const declared = [...exportTargets(pkg.exports, sub), ...(sub ? [sub] : [pkg.module, pkg.main, pkg.types, "src/index", "index"])];
  for (const target of declared) {
    const path = typeof target === "string" ? join(dir, target) : null;
    const file = path !== null && `${path}/`.startsWith(`${dir}/`) ? locate(path, read) : null;
    if (file) return file;
  }
  return null;
}

// `exports` for "." or one subpath: a string, conditions, or a `./*` pattern (longest prefix wins).
const EXPORT_CONDITIONS = ["source", "development", "bun", "node", "import", "require", "default", "types"];
function exportTargets(exports: unknown, sub: string): string[] {
  const key = sub ? `./${sub}` : ".";
  if (!isObject(exports) || !Object.keys(exports).some((k) => k.startsWith("."))) return key === "." ? conditionTargets(exports) : [];
  return mappedTargets(exports, key);
}

// `all` also gives the targets of conditions that are not in the list, such as `production` or `workerd`.
function conditionTargets(v: unknown, all = false): string[] {
  if (Array.isArray(v)) return v.flatMap((item) => conditionTargets(item, all));
  if (!isObject(v)) return typeof v === "string" ? [v] : [];
  const others = all ? Object.keys(v).filter((condition) => !EXPORT_CONDITIONS.includes(condition)) : [];
  return [...EXPORT_CONDITIONS, ...others].flatMap((condition) => conditionTargets(v[condition], all));
}

// The targets of `key` in an `exports` or `imports` map: the key itself, then the longest pattern.
function mappedTargets(exports: Record<string, unknown>, key: string, all = false): string[] {
  if (Object.hasOwn(exports, key)) return conditionTargets(exports[key], all);
  let best: { head: number; tail: number; value: unknown; match: string } | null = null;
  for (const [pattern, value] of Object.entries(exports)) {
    const star = pattern.indexOf("*"), head = pattern.slice(0, star), tail = pattern.slice(star + 1);
    if (star < 0 || key.length < head.length + tail.length || !key.startsWith(head) || !key.endsWith(tail)) continue;
    if (best === null || head.length > best.head || (head.length === best.head && tail.length > best.tail)) {
      best = { head: head.length, tail: tail.length, value, match: key.slice(head.length, key.length - tail.length) };
    }
  }
  return best === null ? [] : conditionTargets(best.value, all).map((t) => t.replaceAll("*", () => best.match));
}

// A Read cannot list folders, so a workspace glob is not expanded: its one wildcard is tried with the
// package's name (`@acme/infra` -> `infra`, then `acme-infra`) and the package.json there must carry
// that exact name. A package in a folder named otherwise is not found and stays external. Every
// probe goes through `read`, so the dependency review sees a manifest appear or change.
function workspacePackage(name: string, read: Read): { dir: string; manifest: Record<string, unknown> } | null {
  const { packages } = memoOf(read);
  if (packages.has(name)) return packages.get(name)!;
  const { globs } = rootManifest(read);
  const base = name.slice(name.indexOf("/") + 1);
  const names = base === name ? [base] : [base, name.slice(1).replace("/", "-")];
  const excluded = globs.filter((g) => g.startsWith("!")).map((g) => globPattern(join("", g.slice(1))));
  const dirs = globs.filter((g) => !g.startsWith("!")).flatMap((g) => {
    const wildcards = g.match(/\*+/g)?.length ?? 0;
    return wildcards === 0 ? [g] : wildcards === 1 ? names.map((n) => g.replace(/\*+/, n)) : [];
  }).map((g) => join("", g));
  let found: { dir: string; manifest: Record<string, unknown> } | null = null;
  for (const dir of dirs) {
    if (found !== null || dir === "" || outside(dir) || excluded.some((no) => no.test(dir))) continue;
    const manifest = jsonc(read(`${dir}/package.json`) ?? "");
    if (manifest?.name === name) found = { dir, manifest };
  }
  packages.set(name, found);
  return found;
}

function globPattern(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^$(){}|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/\*+/g, (stars) => (stars.length > 1 ? ".*" : "[^/]*"))}$`);
}

// The root package's name, and the workspace globs: package.json `workspaces` (npm, yarn, bun) and
// pnpm-workspace.yaml `packages`.
function rootManifest(read: Read): { name: string | null; globs: string[] } {
  const memo = memoOf(read);
  if (memo.root) return memo.root;
  const manifest = jsonc(read("package.json") ?? "");
  const listed = isObject(manifest?.workspaces) ? manifest.workspaces.packages : manifest?.workspaces;
  const globs = [...(Array.isArray(listed) ? listed : []), ...pnpmPackages(read("pnpm-workspace.yaml") ?? "")];
  return memo.root = { name: typeof manifest?.name === "string" ? manifest.name : null, globs: globs.filter((g): g is string => typeof g === "string" && g !== "") };
}

// The `packages` list of pnpm-workspace.yaml, block or flow style; nothing else in the file is read.
function pnpmPackages(text: string): string[] {
  const out: string[] = [];
  const unquote = (item: string): string => item.trim().replace(/^(['"])(.*)\1$/, "$2");
  let inside = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, "");
    const item = /^\s*-\s+(.+)$/.exec(line);
    if (item) {
      if (inside) out.push(unquote(item[1]!));
    } else if (/^\S/.test(line)) {
      const flow = /^packages\s*:\s*(?:\[(.*)\])?\s*$/.exec(line);
      inside = flow !== null;
      if (flow?.[1]) out.push(...flow[1].split(",").map(unquote));
    }
  }
  return out;
}

function packageOf(spec: string): string {
  return spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");
}

// TypeScript's lookup: the path, with an extension, `.js` written for `.ts`, or a folder's index.
function locate(path: string, read: Read): string | null {
  const stem = path.replace(/\.[mc]?jsx?$/, "");
  const candidates = [
    path, ...EXTENSIONS.map((e) => path + e), ...(stem === path ? [] : EXTENSIONS.map((e) => stem + e)),
    ...EXTENSIONS.map((e) => `${path}/index${e}`),
  ];
  return candidates.find((c) => read(c) !== null) ?? null;
}

// A relative `extends` names a file (`.json` optional); a bare one names a package's config, looked
// up as TypeScript does: in node_modules from the config's folder up to the root.
function extendedConfig(dir: string, spec: string, read: Read): string | null {
  const bases = spec.startsWith(".") ? [join(dir, spec)] : moduleDirs(dir).map((m) => join(m, spec));
  const files = bases.flatMap((b) => [b, `${b}.json`, `${b}/tsconfig.json`]);
  return files.concat(spec.startsWith(".") ? [] : publishedConfigs(dir, spec, read)).find((c) => !outside(c) && read(c) !== null) ?? null;
}

// The config an installed package names in `exports`, or in its `tsconfig` field.
function publishedConfigs(dir: string, spec: string, read: Read): string[] {
  const name = packageOf(spec), sub = spec.slice(name.length + 1);
  return moduleDirs(dir).flatMap((m) => {
    const manifest = jsonc(read(`${m}/${name}/package.json`) ?? "");
    const targets = manifest ? [...exportTargets(manifest.exports, sub), ...(!sub && typeof manifest.tsconfig === "string" ? [manifest.tsconfig] : [])] : [];
    return targets.map((target) => join(`${m}/${name}`, target));
  });
}

// A package-shaped extends whose package is not installed. An installed package without that config
// is broken, and a same-named local file makes it ambiguous (`"extends": "tsconfig.base.json"` is a
// typo for a path that may set paths): neither is this.
function uninstalledPackage(dir: string, spec: string, read: Read): boolean {
  if (!PACKAGE.test(spec) || spec.startsWith(".") || moduleDirs(dir).some((m) => read(`${m}/${packageOf(spec)}/package.json`) !== null)) return false;
  const local = join(dir, spec);
  return !outside(local) && [local, `${local}.json`].every((c) => read(c) === null);
}

function moduleDirs(dir: string): string[] {
  const dirs = [join(dir, "node_modules")];
  for (let d = dir; d; ) dirs.push(join(d = dirname(d), "node_modules"));
  return dirs;
}

const jsoncCache = new Map<string, Record<string, unknown> | null>();

function jsonc(text: string): Record<string, unknown> | null {
  if (jsoncCache.has(text)) return jsoncCache.get(text)!;
  const out = parseJsonc(text);
  if (jsoncCache.size < 512 && text.length <= 262144) jsoncCache.set(text, out);
  return out;
}

function parseJsonc(text: string): Record<string, unknown> | null {
  try {
    const v = Bun.JSONC.parse(text);
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function dirname(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
}

interface CompilerOptionsLoad {
  options: Record<string, unknown>;
  missing: string[];
  invalid: boolean;
  referencesOnly: boolean;
}

// Merged compilerOptions for one config file. The file's own text wins over `read(file)`, so a
// hook sees the buffer being written. Child keys win; of several `extends`, the later one wins.
// An uninstalled package extends is named in `missing` and is not a broken chain.
export function loadCompilerOptions(read: Read, file: string, ownText?: string | null): CompilerOptionsLoad | null {
  const text = ownText ?? read(file);
  if (text === null) return null;
  const root = jsonc(text);
  if (!isObject(root)) return { options: {}, missing: [], invalid: true, referencesOnly: false };
  if (root.compilerOptions === undefined && root.extends === undefined && Array.isArray(root.references)) {
    return { options: {}, missing: [], invalid: false, referencesOnly: true };
  }
  const options: Record<string, unknown> = {};
  const missing: string[] = [];
  const extended = (dir: string, spec: string): string | "missing" | null => {
    const at = extendedConfig(dir, spec, read);
    if (at !== null || !uninstalledPackage(dir, spec, read)) return at;
    if (!missing.includes(spec)) missing.push(spec);
    return "missing";
  };
  const visit = (path: string, chain: string[], body: string | null): boolean => {
    const json = body === null || chain.includes(path) ? null : jsonc(body);
    if (!isObject(json)) return false;
    const own = json.compilerOptions === undefined ? {} : json.compilerOptions;
    if (!isObject(own)) return false;
    for (const [key, value] of Object.entries(own)) if (!(key in options)) options[key] = value;
    const parents = json.extends === undefined ? [] : [json.extends].flat();
    if (!parents.every((parent) => typeof parent === "string")) return false;
    const dir = dirname(path);
    return [...parents].reverse().every((parent) => {
      const resolved = extended(dir, parent as string);
      return resolved === "missing" || (resolved !== null && visit(resolved, [...chain, path], read(resolved)));
    });
  };
  return { options, missing, invalid: !visit(file, [], text), referencesOnly: false };
}

function outside(rel: string): boolean {
  return rel === ".." || rel.startsWith("../");
}

// Root-relative join that keeps a leading ".." when the path climbs out of the root.
function join(dir: string, path: string): string {
  const out: string[] = [];
  for (const seg of `${dir}/${path}`.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === ".." && out.length && out[out.length - 1] !== "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
}
