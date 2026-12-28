import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { H, sessionDir, sha256, stateDir } from "./state.ts";
import { storageActivity } from "./state-lease.ts";
import { coordinationMarkers } from "./storage-recovery.ts";
import { WINDOWS } from "./platform.ts";
import type { CallEvent, Snapshot } from "./types.ts";

interface StoredFile { path: string; bytes: number; hash: string }
interface PruneInventory { session: string; files: StoredFile[]; snapshots: Snapshot[]; events: CallEvent[] }
interface PruneSession { session: string; fingerprint: string; files: StoredFile[] }
export interface PrunePlan { root: string; cutoff: number; at: number; sessions: PruneSession[] }
interface SessionSummary { session: string; roots: string[]; files: number; bytes: number; events: number; blobBytes: number; baselineBytes: number;
  writers: number; pruning: boolean; markers: ReturnType<typeof coordinationMarkers> }
const EVENT_FILE = /^events\/(?:\d{4}-\d{2}-\d{2}\/)?[^/]+\.json$/;
const BASELINE_FILE = /\/(?:snapshot\.json|head\/)/;
const SNAPSHOT_FILE = /\/snapshot\.json$/;
const RELEVANT_FILE = /^(?:events\/|blobs\/)|(?:\/snapshot\.json$)/;

function sessions(): string[] {
  const dir = join(stateDir(), "sessions");
  if (!existsSync(dir)) return [];
  // Finder leaves .DS_Store files. No session name starts with a dot.
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory() || !entry.name.startsWith(".")).map((entry) => {
    if (!entry.isDirectory()) throw new Error("Unexpected session storage entry: " + entry.name);
    const sid = WINDOWS ? entry.name.replaceAll("~", ":") : entry.name;
    sessionDir(sid); // Validate before using a disk-provided identifier.
    return sid;
  }).sort();
}

// Walk regular storage files, rejecting anything that is not a file or folder. `size` is only
// read for files the caller keeps; readdir gives names and types without one stat per fixture.
function walkFiles(dir: string, visit: (path: string, abs: string, stat: () => number) => void, rel = ""): void {
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    if (rel === "" && [".leases", ".pruning"].includes(entry.name)) {
      if (!entry.isDirectory()) throw new Error("Storage coordination entry is not a directory: " + entry.name);
      continue;
    }
    const path = rel === "" ? entry.name : rel + "/" + entry.name;
    if (entry.isDirectory()) walkFiles(dir, visit, path);
    else if (!entry.isFile()) throw new Error("Storage contains a nonregular entry: " + path);
    else { visit(path, join(dir, path), () => statSync(join(dir, path)).size); gcEveryBatch(); }
  }
}

let walkedFiles = 0;
function gcEveryBatch(): void {
  if (++walkedFiles % 512 === 0) Bun.gc(false);
}

function missingSnapshots(dir: string, snapshots: Set<string>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (/^[0-9a-f]{12}$/.test(entry.name) && !snapshots.has(entry.name + "/snapshot.json")) throw new Error("Missing session snapshot: " + entry.name);
  }
}

function contentHash(content: Buffer): string {
  return sha256(content.toString("utf8"));
}

function inspectSession(session: string): SessionSummary {
  const dir = sessionDir(session), snapshots = new Set<string>(), blobs = new Set<string>(), dirtyRefs = new Set<string>();
  let files = 0, bytes = 0, events = 0, blobBytes = 0, baselineBytes = 0;
  walkFiles(dir, (path, _abs, size) => {
    const n = size();
    files++; bytes += n;
    if (path.startsWith("blobs/")) { blobBytes += n; blobs.add(path); }
    if (BASELINE_FILE.test(path)) baselineBytes += n;
    if (EVENT_FILE.test(path)) events++;
    if (path.endsWith("/snapshot.json")) snapshots.add(path);
  });
  missingSnapshots(dir, snapshots);
  const roots: string[] = [];
  for (const path of [...snapshots].sort()) {
    const snap = JSON.parse(readFileSync(join(dir, path), "utf8")) as Snapshot;
    const folder = path.split("/")[0]!;
    if (typeof snap.root !== "string" || (H(snap.root) !== folder && !/^tmp-[^/]+$/.test(folder))
      || !snap.dirty || typeof snap.dirty !== "object" || Array.isArray(snap.dirty)) throw new Error("Invalid snapshot: " + path);
    for (const hash of Object.values(snap.dirty)) {
      validHash(hash);
      if (hash === null) continue;
      if (!blobs.has("blobs/" + hash)) throw new Error("Missing or corrupt snapshot source: " + hash);
      dirtyRefs.add(hash);
    }
    roots.push(snap.root);
  }
  // Verify the content of blobs a snapshot references, once per session; unrelated head caches are
  // not read (they can be hundreds of thousands of files).
  for (const hash of dirtyRefs) {
    if (contentHash(readFileSync(join(dir, "blobs", hash))) !== hash) throw new Error("Missing or corrupt snapshot source: " + hash);
  }
  return { session, roots, files, bytes, events, blobBytes, baselineBytes, ...storageActivity(dir), markers: coordinationMarkers(dir) };
}

function validHash(hash: unknown): void {
  if (hash !== null && hash !== undefined && (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash))) throw new Error("Invalid stored source reference.");
}

// Pruning validates events and fingerprints only files retention can keep or remove (events,
// blobs, snapshots). Head caches and other read-only baselines are never hashed or loaded.
function pruneInventory(session: string): PruneInventory {
  const dir = sessionDir(session), relevant = new Map<string, StoredFile>(), texts = new Map<string, string>();
  const snapshotPaths: string[] = [], eventPaths: string[] = [];
  walkFiles(dir, (path, abs) => {
    if (!RELEVANT_FILE.test(path)) return;
    const content = readFileSync(abs);
    const file: StoredFile = { path, bytes: content.byteLength, hash: contentHash(content) };
    relevant.set(path, file);
    if (SNAPSHOT_FILE.test(path)) { snapshotPaths.push(path); texts.set(path, content.toString("utf8")); }
    if (EVENT_FILE.test(path)) { eventPaths.push(path); texts.set(path, content.toString("utf8")); }
  });
  missingSnapshots(dir, new Set(snapshotPaths));
  snapshotPaths.sort(); eventPaths.sort();
  const snapshots = snapshotPaths.map((path) => {
    const snap = JSON.parse(texts.get(path)!) as Snapshot;
    const folder = path.split("/")[0]!;
    if (typeof snap.root !== "string" || (H(snap.root) !== folder && !/^tmp-[^/]+$/.test(folder))
      || !snap.dirty || typeof snap.dirty !== "object" || Array.isArray(snap.dirty)) throw new Error("Invalid snapshot: " + path);
    for (const hash of Object.values(snap.dirty)) {
      validHash(hash);
      if (hash !== null && relevant.get("blobs/" + hash)?.hash !== hash) throw new Error("Missing or corrupt snapshot source: " + hash);
    }
    return snap;
  });
  const events = eventPaths.map((path) => {
    const event = JSON.parse(texts.get(path)!) as CallEvent;
    if (!Number.isFinite(event.at)) throw new Error("Invalid event timestamp: " + path);
    validHash(event.afterSha); validHash(event.beforeSha);
    event.root ??= snapshots.filter((snap) => event.path?.startsWith(snap.root + "/")).sort((a, b) => b.root.length - a.root.length)[0]?.root
      ?? (snapshots.length === 1 ? snapshots[0]!.root : null);
    return event;
  });
  return { session, files: [...relevant.values()].sort((a, b) => a.path.localeCompare(b.path)), snapshots, events };
}

function pruneSession(data: PruneInventory, root: string, cutoff: number): PruneSession | null {
  const keep = new Set(data.snapshots.flatMap((snap) => Object.values(snap.dirty).filter((hash): hash is string => hash !== null)));
  const wanted = new Set<string>();
  for (const event of data.events) {
    const selected = event.root === root && event.at < cutoff;
    for (const hash of [event.afterSha, event.beforeSha]) if (hash) (selected ? wanted : keep).add(hash);
  }
  const files = data.files.filter((file) => /^blobs\/[0-9a-f]{64}$/.test(file.path)
    && wanted.has(file.path.slice(6)) && !keep.has(file.path.slice(6)));
  for (const file of files) if (file.hash !== file.path.slice(6)) throw new Error("Stored source hash mismatch: " + file.path);
  if (files.length === 0) return null;
  const relevant = data.files.filter((file) => file.path.startsWith("events/") || file.path.startsWith("blobs/") || file.path.endsWith("/snapshot.json"));
  return { session: data.session, fingerprint: sha256(JSON.stringify(relevant)), files };
}

export function prunePlan(root: string, cutoff: number, at = Date.now()): PrunePlan {
  const selected: PruneSession[] = [];
  for (const session of sessions()) {
    const plan = pruneSession(pruneInventory(session), root, cutoff);
    if (plan !== null) selected.push(plan);
  }
  return { root, cutoff, at, sessions: selected };
}

export function storageInspection(root: string) {
  const summary: SessionSummary[] = [];
  for (const session of sessions()) summary.push(inspectSession(session));
  return {
    root, state: stateDir(), scope: "Local session storage across all projects; pruning is scoped to the selected project.",
    sessions: summary,
    retained: "All snapshots, cached baselines, events/counters, shared/newer code and unattributed blobs remain. Approval, issue and feedback data is separate and is not pruned.",
  };
}
