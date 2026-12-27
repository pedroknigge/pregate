import { isUtf8 } from "node:buffer";
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { absolutePath } from "./paths.ts";
import { normalize } from "./reconstruct.ts";
import { sha256, stateDir } from "./state.ts";
import { type Folders, markOf } from "./workspace.ts";
import type { AuditError, AuditFinding } from "./audit.ts";
import type { Read } from "./types.ts";

// Disposable, local per-file results of `audit` and `check --all`. A result is reused only while the
// evaluator, the contract, the file's text and every file its analysis read, absent ones included,
// are the same. Hooks never read it.
const VERSION = 2;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_PROJECTS = 64;
const CHECKPOINT_FILES = 32;

// Syntax trees and matcher objects die with their file, but the runtime sees only small wrappers and
// waits. A whole-tree run collects after this much parsed text, which bounds its peak memory.
export const COLLECT_BYTES = 1024 * 1024;

// Files of one project probe the same configs and absent candidates: an input is kept once, and an
// entry names it by its place in the table. `uses` counts the kept entries that name it.
interface Input { path: string; hash: string | null; uses: number }
interface Entry<R> { path: string; hash: string; inputs: number[]; result: R; bytes: number }
type SavedEntry<R> = Omit<Entry<R>, "bytes">;
export interface ResultCache<R> {
  root: string; file: string; identity: string; valid: (path: string, result: unknown) => result is R;
  inputs: Input[]; inputAt: Map<string, number>; checked: Map<number, boolean>;
  entries: Map<string, Entry<R>>; available: Map<string, Entry<R>>; bytes: number; dirty: boolean; unsaved: number;
  stats: { reusedFiles: number; evaluatedFiles: number; invalidatedFiles: number; storedFiles: number; persisted: boolean; error: string | null;
    maxBytesPerProject: number; maxProjects: number };
}
type AuditResult = { findings: AuditFinding[]; errors: AuditError[] };
export type AuditCache = ResultCache<AuditResult>;

export function openAuditCache(root: string, identity: string, fresh: boolean): AuditCache {
  return openResults("audits", { root, identity, valid: validAudit }, fresh);
}

// Another run can clear a read failure or a regex budget, so those are not results of the text.
export function rememberAnalysis(cache: AuditCache, path: string, hash: string, inputs: Record<string, string | null>, result: AuditResult): void {
  rememberResult(cache, path, hash, inputs, result.errors.every((e) => e.cause === "syntax" || e.cause === "unresolvable-import") ? result : null);
}

export function openResults<R>(folder: "audits" | "checks", of: Pick<ResultCache<R>, "root" | "identity" | "valid">, fresh: boolean): ResultCache<R> {
  const cache: ResultCache<R> = { ...of, file: join(stateDir(), folder, sha256(of.root) + ".json"),
    inputs: [], inputAt: new Map(), checked: new Map(), entries: new Map(), available: new Map(), bytes: 0, dirty: false, unsaved: 0,
    stats: { reusedFiles: 0, evaluatedFiles: 0, invalidatedFiles: 0, storedFiles: 0, persisted: false, error: null, maxBytesPerProject: MAX_BYTES, maxProjects: MAX_PROJECTS } };
  if (!fresh) loadSavedEntries(cache);
  return cache;
}

function loadSavedEntries<R>(cache: ResultCache<R>): void {
  try {
    if (!existsSync(cache.file)) return;
    const saved = closingAfter(openSync(cache.file, "r"), readBoundedJson);
    if (saved === null || saved.version !== VERSION || saved.root !== cache.root || saved.identity !== cache.identity
      || !validInputs(saved.paths, saved.hashes) || !Array.isArray(saved.entries)) return;
    const { paths, hashes } = saved as { paths: string[]; hashes: (string | null)[] };
    if (!saved.entries.every((entry) => validEntry(cache, entry, paths.length))) return;
    paths.forEach((path, i) => inputId(cache, path, hashes[i]!));
    for (const entry of saved.entries as SavedEntry<R>[]) {
      const kept = { ...entry, bytes: entryBytes(entry) };
      cache.available.set(entry.path, kept); storeEntry(cache, kept);
    }
    cache.dirty = false;
  } catch { // fail-closed: an unavailable or invalid cache only disables reuse; the analysis stays valid.
    cache.stats.error = "Cache unavailable or invalid; analysis runs without reuse.";
  }
}

function closingAfter<T>(fd: number, use: (fd: number) => T): T {
  try { return use(fd); } finally { closeSync(fd); }
}

// The digest comes first and covers every byte after it, so a damaged file is refused before it is read.
const DIGEST = /^\{"digest":"([0-9a-f]{64})",/;
function readBoundedJson(fd: number): Record<string, unknown> | null {
  const size = fstatSync(fd).size;
  if (size > MAX_BYTES) throw new Error("Cache exceeds byte budget");
  const bytes = Buffer.allocUnsafe(size + 1);
  let count = 0;
  while (count < bytes.length) {
    const n = readSync(fd, bytes, count, bytes.length - count, null);
    if (!n) break;
    count += n;
  }
  if (count !== size) throw new Error("Cache changed during bounded read");
  const head = DIGEST.exec(bytes.toString("latin1", 0, 80));
  if (head === null || sha256(bytes.subarray(head[0].length, count)) !== head[1]) return null;
  return JSON.parse(bytes.toString("utf8", 0, count));
}

// `current` gives the hash of a file as this run sees it, null when it is absent.
export function cachedAnalysis<R>(cache: ResultCache<R>, path: string, hash: string, current: (path: string) => string | null): R | null {
  // Keep the prior checkpoint readable even as new results evict write entries.
  const entry = cache.available.get(path);
  if (!entry) return null;
  if (entry.hash !== hash || !entry.inputs.every((id) => sameInput(cache, id, current))) {
    cache.stats.invalidatedFiles++; return null;
  }
  cache.stats.reusedFiles++;
  storeEntry(cache, entry);
  return entry.result;
}

function sameInput<R>(cache: ResultCache<R>, id: number, current: (path: string) => string | null): boolean {
  let same = cache.checked.get(id);
  if (same === undefined) cache.checked.set(id, same = current(cache.inputs[id]!.path) === cache.inputs[id]!.hash);
  return same;
}

// `result` null: this one must be evaluated again next time.
export function rememberResult<R>(cache: ResultCache<R>, path: string, hash: string, inputs: Record<string, string | null>, result: R | null): void {
  cache.stats.evaluatedFiles++; cache.unsaved++;
  dropEntry(cache, path);
  const read = Object.entries(inputs);
  if (result === null || !safePath(path) || !read.every(([input]) => safePath(input))) return;
  const entry = { path, hash, inputs: read.map(([input, seen]) => inputId(cache, input, seen)), result, bytes: 0 };
  entry.bytes = entryBytes(entry);
  if (entry.bytes <= MAX_BYTES / 2) storeEntry(cache, entry);
}

function inputId<R>(cache: ResultCache<R>, path: string, hash: string | null): number {
  const known = cache.inputAt.get(path);
  if (known !== undefined && cache.inputs[known]!.hash === hash) return known;
  cache.inputAt.set(path, cache.inputs.length);
  return cache.inputs.push({ path, hash, uses: 0 }) - 1;
}

function storeEntry<R>(cache: ResultCache<R>, entry: Entry<R>): void {
  if (cache.entries.get(entry.path) === entry) return;
  dropEntry(cache, entry.path);
  for (const oldest of cache.entries.keys()) {
    if (cache.bytes + entry.bytes + newInputBytes(cache, entry) <= MAX_BYTES - 1024) break;
    dropEntry(cache, oldest);
  }
  cache.bytes += entry.bytes + newInputBytes(cache, entry);
  for (const id of entry.inputs) cache.inputs[id]!.uses++;
  cache.entries.set(entry.path, entry); cache.dirty = true;
  cache.stats.storedFiles = cache.entries.size;
}

function dropEntry<R>(cache: ResultCache<R>, path: string): void {
  const entry = cache.entries.get(path);
  if (!entry) return;
  for (const id of entry.inputs) cache.inputs[id]!.uses--;
  cache.bytes -= entry.bytes + newInputBytes(cache, entry);
  cache.entries.delete(path); cache.dirty = true;
  cache.stats.storedFiles = cache.entries.size;
}

// The table rows that only this entry needs.
function newInputBytes<R>(cache: ResultCache<R>, entry: Entry<R>): number {
  return entry.inputs.reduce((sum, id) => cache.inputs[id]!.uses > 0 ? sum : sum + cache.inputs[id]!.path.length + 72, 0);
}

function entryBytes(entry: SavedEntry<unknown>): number {
  return Buffer.byteLength(JSON.stringify([entry.path, entry.result])) + entry.inputs.length * 7 + 120;
}

// An interrupted run resumes from its last checkpoint. Each one writes the whole file, so they get
// farther apart as it grows; at most a fifth of the finished work is lost.
export function checkpointResults<R>(cache: ResultCache<R>): void {
  if (cache.unsaved >= Math.max(CHECKPOINT_FILES, cache.entries.size / 4)) saveAuditCache(cache);
}

// Every reused input is still read and hashed on the next run; a checkpoint is not compliance.
export function saveAuditCache<R>(cache: ResultCache<R>): void {
  cache.unsaved = 0;
  if (!cache.dirty) return;
  const at = new Map<number, number>(), paths: string[] = [], hashes: (string | null)[] = [];
  cache.inputs.forEach((input, id) => { if (input.uses > 0) { at.set(id, paths.push(input.path) - 1); hashes.push(input.hash); } });
  const entries = [...cache.entries.values()].map(({ path, hash, inputs, result }) => ({ path, hash, inputs: inputs.map((id) => at.get(id)!), result }));
  const body = JSON.stringify({ version: VERSION, root: cache.root, identity: cache.identity, paths, hashes, entries }).slice(1);
  const text = `{"digest":"${sha256(body)}",${body}`;
  if (Buffer.byteLength(text) > MAX_BYTES) { cache.stats.error = "Cache byte budget reached; current analysis results remain valid."; return; }
  writeCheckpoint(cache, text, `${cache.file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
}

function writeCheckpoint<R>(cache: ResultCache<R>, text: string, temporary: string): void {
  try {
    const folder = dirname(cache.file);
    mkdirSync(folder, { recursive: true });
    trimProjects(folder, cache.file);
    writeFileSync(temporary, text, { mode: 0o600 }); renameSync(temporary, cache.file); chmodSync(cache.file, 0o600);
    cache.dirty = false; cache.stats.persisted = true;
  } catch { // fail-closed: a failed checkpoint leaves the current analysis valid without persistence.
    cache.stats.error = "Cache checkpoint unavailable; current analysis results remain valid.";
  } finally { removeTemporary(cache, temporary); }
}

function removeTemporary<R>(cache: ResultCache<R>, temporary: string): void {
  try { rmSync(temporary, { force: true }); }
  catch { // fail-closed: a leftover temporary file is ignored on the next load.
    cache.stats.error = "Cache temporary-file cleanup unavailable.";
  }
}

function trimProjects(folder: string, current: string): void {
  const files = readdirSync(folder).filter((p) => /^[0-9a-f]{64}\.json$/.test(p)).map((p) => join(folder, p)).filter((p) => p !== current);
  if (files.length < MAX_PROJECTS) return;
  files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  for (const file of files.slice(MAX_PROJECTS - 1)) rmSync(file);
}

function safePath(path: string): boolean {
  return !absolutePath(path) && !path.includes("\\") && !path.includes("\0") && posix.normalize(path) === path
    && path !== ".." && !path.startsWith("../");
}

const HASH = /^[0-9a-f]{64}$/;
function validInputs(paths: unknown, hashes: unknown): boolean {
  return Array.isArray(paths) && Array.isArray(hashes) && paths.length === hashes.length
    && paths.every((path) => typeof path === "string" && safePath(path)) && hashes.every((hash) => hash === null || typeof hash === "string" && HASH.test(hash));
}

function validEntry<R>(cache: ResultCache<R>, entry: unknown, inputs: number): boolean {
  if (entry === null || typeof entry !== "object") return false;
  const e = entry as SavedEntry<unknown>;
  return typeof e.path === "string" && safePath(e.path) && typeof e.hash === "string" && HASH.test(e.hash)
    && Array.isArray(e.inputs) && e.inputs.every((id) => Number.isInteger(id) && id >= 0 && id < inputs) && cache.valid(e.path, e.result);
}

function validAudit(path: string, result: unknown): result is AuditResult {
  const r = result as AuditResult | null;
  return r !== null && typeof r === "object" && Array.isArray(r.findings) && Array.isArray(r.errors)
    && r.findings.every((f) => f !== null && f.path === path && typeof f.rule === "string" && typeof f.check === "string"
      && Number.isInteger(f.line) && typeof f.symbol === "string" && typeof f.message === "string" && typeof f.fix === "string"
      && ["deny", "ask", "warn"].includes(f.severity) && ["shadow", "enforce", "advisor"].includes(f.enforcement))
    && r.errors.every((f) => f !== null && f.path === path && typeof f.cause === "string" && (f.line === null || Number.isInteger(f.line)));
}

// `text` decodes the bytes only when an analysis needs them. `mark`: see markOf.
export interface Source { hash: string; mark: string | null; bytes: Buffer; text: () => string }
export type SourceReader = ReturnType<typeof sourceReader>;

// Every file of a whole-tree run is read from disk through here, so a result is kept under the hash
// of the text it was made from, and the run can say at the end whether the project still holds it.
// It keeps fingerprints and a bounded text cache, not the code tree.
export function sourceReader(root: string, folders: Folders, max: { file: number; cache: number }) {
  const hashes = new Map<string, string | null>(), marks = new Map<string, string | null>();
  const cache = new Map<string, { text: string | null; bytes: number }>();
  let cachedBytes = 0, peakCachedBytes = 0, changedDuringRead = false;
  const load = (rel: string): Source | null => {
    const source = folders.absent(rel) ? null : sourceAt(join(root, rel), max.file), hash = source?.hash ?? null;
    if (hashes.has(rel)) changedDuringRead ||= hashes.get(rel) !== hash;
    else { hashes.set(rel, hash); if (source !== null) marks.set(rel, source.mark); }
    return source;
  };
  const read: Read = (rel) => {
    const cached = cache.get(rel);
    if (cached) { cache.delete(rel); cache.set(rel, cached); return cached.text; }
    const text = load(rel)?.text() ?? null, bytes = text === null ? 0 : Buffer.byteLength(text);
    if (bytes <= max.cache) {
      while (cachedBytes + bytes > max.cache && cache.size) {
        const oldest = cache.keys().next().value!;
        cachedBytes -= cache.get(oldest)!.bytes; cache.delete(oldest);
      }
      cache.set(rel, { text, bytes }); cachedBytes += bytes;
      peakCachedBytes = Math.max(peakCachedBytes, cachedBytes);
    }
    return text;
  };
  const hashOf = (rel: string): string | null => hashes.has(rel) ? hashes.get(rel)! : load(rel)?.hash ?? null;
  // A listing that still holds proves the absent files; the rest is compared with the disk again.
  const changed = (listed: boolean): boolean => changedDuringRead || [...hashes].some(([rel, hash]) => {
    const path = join(root, rel), mark = marks.get(rel) ?? null;
    try {
      if (hash === null && listed && folders.absent(rel)) return false;
      if (mark !== null && markOf(statSync(path), Infinity) === mark) return false;
      return (sourceAt(path, max.file)?.hash ?? null) !== hash;
    } catch { return true; /* fail-closed: a source that cannot be read again counts as changed */ }
  });
  return { read, load, hashOf, changed, stable: () => !changedDuringRead, peakBytes: () => peakCachedBytes };
}

// Resolution probes a directory before its index file. It is not an unreadable source.
function sourceAt(path: string, limit: number): Source | null {
  try { return openSource(path, openSync(path, "r"), limit); }
  catch (e) {
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) return null;
    throw e;
  }
}

function openSource(path: string, fd: number, limit: number): Source | null {
  try {
    const at = Date.now(), stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    if (stat.size > limit) throw Object.assign(new Error("Audit source exceeds the 32 MiB per-file budget: " + path), { code: "PREGATE_AUDIT_INPUT_LIMIT" });
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = readSync(fd, bytes, count, bytes.length - count, null);
      if (!read) break;
      count += read;
    }
    if (count !== stat.size) throw Object.assign(new Error("Source changed during bounded audit read: " + path), { code: "EAGAIN" });
    return sourceOf(bytes.subarray(0, count), markOf(stat, at));
  }
  finally { closeSync(fd); }
}

// The hash is of the normalized text. Valid UTF-8 with no byte-order mark and no CR is that text.
function sourceOf(bytes: Buffer, mark: string | null): Source {
  const text = () => normalize(bytes.toString("utf8"));
  const plain = !bytes.includes(13) && bytes[0] !== 0xef && isUtf8(bytes);
  return { hash: sha256(plain ? bytes : text()), mark, bytes, text };
}
