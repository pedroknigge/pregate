import { appendFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { markReached } from "./consent.ts";
import { writeAtomic } from "./disk.ts";
import { catFileBatch, git, gitFailure } from "./git.ts";
import type { CallEvent, Cause, Decision, DisputeMark, Session, Snapshot } from "./types.ts";
import { storageDir, WINDOWS } from "./platform.ts";
import { pathKey } from "./paths.ts";
import { withStateWrite } from "./state-lease.ts";

// Hook histories are append-only so parallel hooks never lose an update (A11). Explicit,
// reviewed retention may remove historical source blobs, never events or snapshot references.
// <sid> is key(session):
//   sessions/<sid>/events/<UTC date>/<turnH>~<agentH>~<fileH>~<verdict>~<form>~<callIdH>.json
//   sessions/<sid>/event-times   <event file> <at>, one per line, only past EVENT_READ_CAP
//   sessions/<sid>/blobs/<sha256>
//   sessions/<sid>/disputes/<H(event, rule)>.json   a human's dispute of one told finding
//   sessions/<sid>/<rootHash>/snapshot.json · head/<H(rel)>.json · sources.json

export function sha256(text: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

export function H(s: string): string {
  return sha256(s).slice(0, 12);
}

// ${XDG_STATE_HOME:-$HOME/.local/state}/pregate, spelled as the launcher spells the engine path.
export function stateDir(): string {
  return storageDir("state");
}

// MH-05: the harness is part of the key, so two harnesses never share a session by chance.
export function key(s: Pick<Session, "harness" | "id">): string {
  return `${s.harness}:${s.id}`;
}

export function sessionDir(sid: string): string {
  if (!/^[\w-][\w.:-]*$/.test(sid)) throw new Error(`unsafe session id: ${JSON.stringify(sid)}`);
  // ':' is legal in a harness key, but not in a Windows filename.
  return `${stateDir()}/sessions/${WINDOWS ? sid.replaceAll(":", "~") : sid}`;
}

// File-system failures are the known cause; anything else is a bug and propagates (exit 1, A6).
function io<T>(f: () => T): T | "state-io" {
  try {
    return f();
  } catch (e) {
    if (typeof (e as NodeJS.ErrnoException).code === "string") return "state-io";
    throw e;
  }
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

// A power loss can leave an empty or cut file behind a completed rename. Every hook of the session
// reads these files, so a damaged one counts as absent instead of failing each later hook.
export function jsonOrNull<T extends object>(text: string | null): T | null {
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" ? value as T | null : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export function readEvent(file: string): CallEvent | null {
  return jsonOrNull<CallEvent>(readFileSync(file, "utf8"));
}

function blob(dir: string, text: string): string {
  const sha = sha256(text);
  const path = `${dir}/blobs/${sha}`;
  if (!existsSync(path)) {
    mkdirSync(`${dir}/blobs`, { recursive: true });
    // Content-addressed blobs are immutable. Concurrent writers must publish
    // once, not rename over the same destination while another writer uses it.
    writeOnce(path, text);
  }
  return sha;
}

// The first writer wins and the file never changes afterwards (A12).
function writeOnce(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, text);
    linkOnce(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// exFAT, some network shares and some container mounts have no hard links. Every writer of one path
// writes the same bytes, so a rename there publishes the same file.
const NO_LINKS = new Set(["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EINVAL"]);

function linkOnce(tmp: string, path: string): void {
  try {
    linkSync(tmp, path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "";
    if (code === "EEXIST") return;
    if (!NO_LINKS.has(code)) throw e;
    renameSync(tmp, path);
  }
}

// Every filter key is in the name, so counters come from a readdir and only the events of one
// (agent, file) are ever read. A Stop has no file and no tool call: "stop" and its timestamp. The
// file key uses the same normalized path identity as history lookups (A26).
//
// A session read keeps at most EVENT_READ_CAP events: every name at or under the cap, and past it
// the newest ones. A whole UTC day that fits is kept without opening the files. The day that
// crosses the cap is ordered by `at`, then by name. Older days and flat legacy files are counted,
// not opened. A repeated file name is one event: the newer copy wins and the older copy is not an
// extra omission. Nothing is deleted. Denials that fall outside the window no longer count, and a
// new violation still denies. At the cap, `omitted` is 0.
export const EVENT_READ_CAP = 1024;

export interface EventWindow {
  files: string[];
  omitted: number;
}

// The times that order a day past the cap. An event file does not change, so record() keeps the
// time of each one it had to open: the next call opens only events the list does not name. A line
// that is not whole names nothing, and its event is opened again.
interface EventTimes { folder: string; known: Map<string, number> | null; opened: string[] }

function knownTimes(folder: string): Map<string, number> {
  const known = new Map<string, number>();
  for (const line of (readOrNull(join(folder, "event-times")) ?? "").split("\n").slice(0, -1)) {
    const [, file, at] = /^(\S+) (\d+)$/.exec(line) ?? [];
    if (file !== undefined) known.set(file, Number(at));
  }
  return known;
}

export function eventName(e: CallEvent): string {
  const file = e.kind === "stop" ? "stop" : e.path === null ? "-" : H(pathKey(e.path));
  const call = H(e.kind === "stop" ? String(e.at) : e.callId);
  return `${[H(e.turn), e.agentId === null ? "-" : H(e.agentId), file, e.verdict, e.form === null ? 0 : 1, call].join("~")}.json`;
}

// The session folders that can hold an event of `root`. A session creates <rootHash>/ on first
// contact, so one that reached only other projects is skipped without reading its events: a machine
// can hold thousands of sessions. On Windows a root has two spellings and so two hashes: skip none.
export function projectSessions(root: string): { session: string; folder: string }[] {
  const sessions = join(stateDir(), "sessions");
  if (!existsSync(sessions)) return [];
  return readdirSync(sessions).map((session) => ({ session, folder: join(sessions, session) })).filter(({ folder }) => {
    if (WINDOWS || existsSync(join(folder, H(root)))) return true;
    return statSync(folder, { throwIfNoEntry: false })?.isDirectory() === true && !readdirSync(folder).some((name) => /^[0-9a-f]{12}$/.test(name));
  });
}

// New histories are date-partitioned before any event content is read. Flat histories remain
// readable for compatibility, but their timestamps require reading the old event content.
export function eventFiles(folder: string, since = 0): string[] {
  return eventWindow(folder, since).files;
}

export function eventWindow(folder: string, since = 0): EventWindow {
  const { files, omitted } = readWindow(folder, since, { folder, known: null, opened: [] });
  return { files, omitted };
}

function readWindow(folder: string, since: number, times: EventTimes): EventWindow {
  const dir = join(folder, "events");
  const floor = new Date(since).toISOString().slice(0, 10);
  try {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    const flat = entries.filter((e) => e.isFile() && e.name.endsWith(".json")).map((e) => ({ name: e.name, path: join(dir, e.name) }));
    const days = entries.filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name) && e.name >= floor);
    const dated = days.map((day) => readdirSync(join(dir, day.name), { withFileTypes: true })
      .filter((file) => file.isFile() && file.name.endsWith(".json"))
      .map((file) => ({ name: file.name, path: join(dir, day.name, file.name) })));
    const total = flat.length + dated.reduce((sum, files) => sum + files.length, 0);
    if (total <= EVENT_READ_CAP) {
      const found = new Map<string, string>();
      for (const file of flat) found.set(file.name, file.path);
      for (const files of dated) for (const file of files) found.set(file.name, file.path);
      return { files: [...found.values()], omitted: 0 };
    }
    const kept = new Map<string, string>();
    let omitted = 0;
    for (let i = dated.length - 1; i >= 0; i--) omitted += keepNewest(dated[i]!, kept, times);
    omitted += keepNewest(flat, kept, times);
    return { files: [...kept.values()], omitted };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { files: [], omitted: 0 };
    throw e;
  }
}

// `room === 0` counts the names without opening them. Only the day that crosses the cap is ordered.
function keepNewest(files: { name: string; path: string }[], kept: Map<string, string>, times: EventTimes): number {
  const fresh = files.filter((file) => !kept.has(file.name));
  const room = EVENT_READ_CAP - kept.size;
  if (fresh.length <= room) {
    for (const file of fresh) kept.set(file.name, file.path);
    return 0;
  }
  if (room === 0) return fresh.length;
  const ranked = fresh.map((file) => ({ file, at: eventAt(file.path, times) }))
    .sort((a, b) => b.at - a.at || (a.file.name < b.file.name ? 1 : a.file.name > b.file.name ? -1 : 0));
  for (const item of ranked.slice(0, room)) kept.set(item.file.name, item.file.path);
  return ranked.length - room;
}

function eventAt(path: string, times: EventTimes): number {
  times.known ??= knownTimes(times.folder);
  const key = eventKey(times.folder, path);
  const known = times.known.get(key);
  if (known !== undefined) return known;
  const read: unknown = readEvent(path)?.at;
  const at = typeof read === "number" && Number.isFinite(read) ? read : 0;
  times.opened.push(`${key} ${at}\n`);
  return at;
}

function eventKey(folder: string, path: string): string {
  return path.slice(join(folder, "events").length + 1);
}

function eventNames(sid: string): string[] {
  return eventFiles(sessionDir(sid)).map((file) => basename(file));
}

export function history(sid: string, agentH: string, fileH: string): CallEvent[] {
  return eventFiles(sessionDir(sid))
    .filter((file) => basename(file).split("~")[1] === agentH && basename(file).split("~")[2] === fileH)
    .map(readEvent).filter((e) => e !== null)
    // One call can record its judgement and then a note in the same millisecond: the note is the later one.
    .sort((a, b) => a.at - b.at || (a.callId < b.callId ? -1 : a.callId > b.callId ? 1 : 0) || Number(a.form !== null) - Number(b.form !== null));
}

// Form denies included (§7.2 #14); Stop blocks are not, they have their own cap (O17).
export function turnDenials(sid: string, turnH: string, agentH: string): number {
  return eventNames(sid).filter((n) => {
    const [turn, agent, file, verdict] = n.split("~");
    return turn === turnH && agent === agentH && file !== "stop" && verdict === "deny";
  }).length;
}

export function stopBlocks(sid: string, turnH: string, agentH = "-"): number {
  return eventNames(sid).filter((n) => n.startsWith(`${turnH}~${agentH}~stop~deny~`)).length;
}

// Every file an edit tool of this session (any agent) proposed to write, as path keys.
export function editedPaths(sid: string): Set<string> {
  const paths = new Set<string>();
  const read = new Set<string>();
  for (const file of eventFiles(sessionDir(sid))) {
    const fileH = basename(file).split("~")[2];
    if (fileH === undefined || fileH === "-" || fileH === "stop" || read.has(fileH)) continue;
    const event = readEvent(file);
    if (event === null) continue;   // another event of the same file can still name it
    read.add(fileH);
    if (event.path !== null) paths.add(pathKey(event.path));
  }
  return paths;
}

// The paths this turn's edit calls named (any agent): one event read per file key.
export function turnPaths(sid: string, turnH: string): string[] {
  const paths = new Map<string, string | null>();
  for (const file of eventFiles(sessionDir(sid))) {
    const [turn, , fileH] = basename(file).split("~");
    if (turn !== turnH || fileH === undefined || fileH === "-" || fileH === "stop" || paths.has(fileH)) continue;
    const event = readEvent(file);
    if (event !== null) paths.set(fileH, event.path);
  }
  return [...paths.values()].filter((path) => path !== null);
}

// The files each subagent edited (path keys), and whether its own Stop released it. Names give the
// agent and file keys; one event per file supplies its path.
export function agentEdits(sid: string): Map<string, { paths: Set<string>; finished: boolean }> {
  const agents = new Map<string, { paths: Set<string>; finished: boolean }>();
  const read = new Set<string>();
  for (const file of eventFiles(sessionDir(sid))) {
    const [, agent, fileH, verdict] = basename(file).split("~");
    if (agent === undefined || agent === "-" || fileH === undefined || fileH === "-") continue;
    const entry = agents.get(agent) ?? { paths: new Set<string>(), finished: false };
    agents.set(agent, entry);
    if (fileH === "stop") entry.finished ||= verdict !== "deny";
    else if (!read.has(`${agent}~${fileH}`)) {
      const event = readEvent(file);
      if (event === null) continue;
      read.add(`${agent}~${fileH}`);
      if (event.path !== null) entry.paths.add(pathKey(event.path));
    }
  }
  return agents;
}

// Disputing the same finding again replaces its mark, so it counts once.
export function markDisputed(folder: string, mark: DisputeMark): void {
  withStateWrite(folder, () => {
    mkdirSync(join(folder, "disputes"), { recursive: true });
    writeAtomic(join(folder, "disputes", `${H(`${mark.event}\0${mark.rule}`)}.json`), JSON.stringify(mark));
  });
}

export function disputeMarks(folder: string): DisputeMark[] {
  const dir = join(folder, "disputes");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => /^[0-9a-f]{12}\.json$/.test(name))
    .map((name) => jsonOrNull<DisputeMark>(readFileSync(join(dir, name), "utf8"))).filter((mark) => mark !== null);
}

// `after` goes to blobs/ (with deny, ask, shadowed or a told finding) before the event that names it.
export function record(sid: string, e: CallEvent, after: string | null, before: string | null = null): void | Cause {
  if ((after === null ? null : sha256(after)) !== e.afterSha) throw new Error("record: afterSha does not match after");
  const dir = sessionDir(sid);
  const done = io(() => withStateWrite(dir, () => {
    if (after !== null) blob(dir, after);
    if (before !== null) {
      if (sha256(before) !== e.beforeSha) throw new Error("record: beforeSha does not match before");
      blob(dir, before);
    }
    const dated = join(dir, "events", new Date(e.at).toISOString().slice(0, 10)), file = join(dated, eventName(e));
    mkdirSync(dated, { recursive: true });
    const times: EventTimes = { folder: dir, known: null, opened: [] };
    const { omitted } = readWindow(dir, 0, times);
    const body = omitted > 0 ? { ...e, omittedEvents: omitted } : e;
    writeAtomic(file, JSON.stringify(body));
    // Last, so that an event written again takes its new time.
    const list = join(dir, "event-times");
    if (times.known !== null || existsSync(list)) appendFileSync(list, `${times.opened.join("")}${eventKey(dir, file)} ${e.at}\n`);
  }));
  return done === "state-io" ? done : undefined;
}

// <rootHash>/ only ever appears with its snapshot.json (see ensureSnapshot), so a directory
// without one was tampered with: "missing", never a fresh first contact that whitewashes (§11.3).
export function snapshot(sid: string, root: string): Snapshot | "missing" | null {
  const dir = `${sessionDir(sid)}/${H(root)}`;
  if (!existsSync(dir)) return null;
  const text = readOrNull(`${dir}/snapshot.json`);
  const original = jsonOrNull<Snapshot>(text);
  if (text === null || original === null) return "missing";
  // Without a readable reviewed baseline the session keeps its first one, which excuses less.
  const baseline = jsonOrNull<{ root: string; head: string; snapshotHash: string; digest: string }>(readOrNull(`${dir}/reviewed-baseline.json`));
  if (baseline === null) return original;
  if (baseline.root !== root || baseline.snapshotHash !== sha256(text) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseline.head)
    || !/^[0-9a-f]{64}$/.test(baseline.digest)) throw new Error("Invalid reviewed session baseline; inspect pregate report.");
  return { ...original, head: baseline.head, dirty: {} };
}

export function roots(sid: string): string[] {
  return snapshotRoots(sessionDir(sid));
}

export function snapshotRoots(folder: string): string[] {
  return snapshotFiles(folder)
    .flatMap((path) => {
      const snap = jsonOrNull<Snapshot>(readOrNull(path));
      return snap === null ? [] : [snap.root];
    })
    .sort();
}

// MH-33: snapshot.at is stable even if the snapshot is copied or its metadata changes.
export function firstContact(sid: string): number | null {
  const times = snapshotFiles(sessionDir(sid)).flatMap((path) => {
    const snap = jsonOrNull<Snapshot & { at?: number }>(readOrNull(path));
    if (snap === null) return [];
    // Existing 0.1 snapshots have no timestamp; retain their original acceptance boundary.
    return snap.at ?? statSync(path).ctimeMs;
  });
  return times.length === 0 ? null : Math.min(...times);
}

function snapshotFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => /^[0-9a-f]{12}$/.test(n)).map((n) => `${dir}/${n}/snapshot.json`);
}

// HEAD (null in a repository without commits or without git) and the root's path inside the repository.
// Commits these tips reach existed before the session. Too many refs: no tips, so nothing is
// treated as arrived and Stop stays conservative.
function refTips(root: string): string[] | undefined {
  const listed = git(root, ["for-each-ref", "--format=%(objectname)", "refs/heads", "refs/remotes"]);
  const tips = listed === null ? [] : [...new Set(listed.split("\n").filter((sha) => /^[0-9a-f]{40,64}$/.test(sha)))];
  return listed === null || tips.length > 2000 ? undefined : tips;
}

function revision(root: string): { head: string | null; prefix: string } | Cause {
  const both = git(root, ["rev-parse", "--show-prefix", "--verify", "-q", "HEAD"]);
  if (both !== null) {
    const [prefix, head] = both.split("\n");
    return { prefix: prefix!, head: head! };
  }
  // A repository with no commits still answers --show-prefix. Not a repository, a missing
  // git binary, or any other failure does not: that is a git cause, not an empty baseline.
  const prefix = git(root, ["rev-parse", "--show-prefix"]);
  if (prefix === null) return gitFailure();
  return { prefix: prefix.replace(/\n$/, ""), head: null };
}

// rel → current text (null: absent) of every file under root that differs from HEAD or is
// untracked, among those `keep` accepts. Porcelain paths are relative to the repository top.
function isErrno(error: unknown): boolean {
  return typeof (error as { code?: unknown }).code === "string";
}

// Git could not list the changes. An unreadable directory is state-io for the whole snapshot.
// An unreadable file ends that directory's walk and keeps what was already read.
function dirtyWithoutGit(root: string, keep: (rel: string) => boolean): Record<string, string | null> | "state-io" {
  const texts: Record<string, string | null> = {};
  const skip = new Set([".git", ".pregate", "node_modules", ".claude", ".cursor", ".codex", ".grok", ".gemini", "dist", "build"]);
  let unreadable = false;
  const walk = (rel: string): void => {
    if (unreadable) return;
    let entries;
    try {
      entries = readdirSync(rel === "" ? root : `${root}/${rel}`, { withFileTypes: true });
    } catch (error) {
      if (!isErrno(error)) throw error;
      unreadable = true;
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const p = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(p);
        if (unreadable) return;
      } else if (entry.isFile() && keep(p)) {
        try {
          texts[p] = readFileSync(`${root}/${p}`, "utf8");
        } catch (error) {
          if (!isErrno(error)) throw error;
          return;
        }
      }
    }
  };
  walk("");
  return unreadable ? "state-io" : texts;
}

function dirtyTexts(root: string, prefix: string, keep: (rel: string) => boolean): Record<string, string | null> | "state-io" {
  const status = git(root, ["status", "--porcelain", "-z", "--untracked-files=all", "--", "."]);
  if (status === null) return dirtyWithoutGit(root, keep);
  const texts: Record<string, string | null> = {};
  const fields = status.split("\0");
  for (let k = 0; k < fields.length; k++) {
    const entry = fields[k]!;
    if (entry.length < 4) continue;
    const paths = /[RC]/.test(entry.slice(0, 2)) ? [entry.slice(3), fields[++k]!] : [entry.slice(3)];   // a rename's source follows
    for (const rel of paths.map((p) => p.slice(prefix.length)).filter(keep)) {
      const stat = statSync(`${root}/${rel}`, { throwIfNoEntry: false });
      if (stat === undefined) texts[rel] = null;
      else if (stat.isFile()) {
        const text = readable(`${root}/${rel}`);
        if (text !== null) texts[rel] = text;
      }
    }
  }
  return texts;
}

// A file of another user, as a container leaves behind, keeps its committed text as the baseline.
function readable(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if (["EACCES", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) return null;
    throw e;
  }
}

// The snapshot of (session, root), created on first contact. `start` is SessionStart's filter of
// the dirty files to keep (in scope); null on a Pre's first contact, whose "before" is HEAD for
// every file.
export function ensureSnapshot(sid: string, root: string, start: ((rel: string) => boolean) | null): Snapshot | Cause {
  const at = Date.now();
  const found = snapshot(sid, root);
  // A snapshot that was removed is made again from HEAD, the same baseline as a first contact: the
  // session keeps being judged instead of going unchecked for the rest of its life.
  if (found !== null && found !== "missing") return found;
  const rev = revision(root);
  if (typeof rev === "string") return rev;
  // SessionStart has time for the ref listing; a Pre's first contact keeps its latency budget and
  // records no tips, so its Stop treats no moved-HEAD file as arrived.
  const tips = rev.head === null || start === null ? undefined : refTips(root);
  const texts = start === null ? {} : dirtyTexts(root, rev.prefix, start);
  if (texts === "state-io") return "state-io";
  const dir = sessionDir(sid);
  const made = io(() => withStateWrite(dir, () => {
    const dirty = Object.fromEntries(Object.entries(texts).map(([rel, text]) => [rel, text === null ? null : blob(dir, text)]));
    const snap = { root, head: rev.head, start: start !== null, dirty, ...(tips === undefined ? {} : { tips }), at };
    // The root's directory is still there when only its snapshot file was removed or damaged: write
    // the file back in one step, because another hook can read it meanwhile.
    if (found === "missing") {
      writeAtomic(`${dir}/${H(root)}/snapshot.json`, JSON.stringify(snap));
      return snap;
    }
    return publish(sid, snap);
  }));
  if (made === null || made === "missing") return "snapshot-missing";
  if (typeof made === "object") io(() => markReached());
  return made;
}

// The snapshot's directory is built aside and renamed into place. The rename fails when another
// hook got there first, and then the session's snapshot is that one.
function publish(sid: string, snap: Snapshot & { at: number }): Snapshot | "missing" | null {
  const dir = sessionDir(sid);
  const tmp = `${dir}/tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  mkdirSync(tmp, { recursive: true });
  writeFileSync(`${tmp}/snapshot.json`, JSON.stringify(snap));
  return renameSnapshot(sid, snap, dir, tmp);
}

function renameSnapshot(sid: string, snap: Snapshot & { at: number }, dir: string, tmp: string): Snapshot | "missing" | null {
  try {
    renameSync(tmp, `${dir}/${H(snap.root)}`);
    return snap;
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    const code = (e as NodeJS.ErrnoException).code ?? "";
    // Windows reports access denied when another hook has already published the directory.
    const raced = WINDOWS && ["EACCES", "EPERM"].includes(code) && existsSync(`${dir}/${H(snap.root)}`);
    if (!["ENOTEMPTY", "EEXIST"].includes(code) && !raced) throw e;
    return snapshot(sid, snap.root);
  }
}

export function beforeText(sid: string, snap: Snapshot, rel: string): string | null | Cause {
  const texts = beforeTexts(sid, snap, [rel]);
  return typeof texts === "string" ? texts : texts[rel] ?? null;
}

// Known dependency reads are fetched together. Unknown/old-only dependencies still use the
// individual reader, so optimization cannot change the independent snapshot baseline.
export function beforeTexts(sid: string, snap: Snapshot, rels: string[]): Record<string, string | null> | Cause {
  const dir = sessionDir(sid);
  const result: Record<string, string | null> = {}, pending: string[] = [], damaged: string[] = [];
  const rebased = existsSync(`${dir}/${H(snap.root)}/reviewed-baseline.json`);
  const headDir = `${dir}/${H(snap.root)}/head${rebased && snap.head ? "/" + snap.head : ""}`;
  for (const rel of [...new Set(rels)]) {
    if (Object.hasOwn(snap.dirty, rel)) {
      const sha = snap.dirty[rel] ?? null;
      const text = sha === null ? null : readOrNull(`${dir}/blobs/${sha}`);
      if (sha !== null && text === null) return "snapshot-missing";
      result[rel] = text;
    } else if (snap.head === null) result[rel] = null;
    else {
      const file = `${headDir}/${H(rel)}.json`, saved = readOrNull(file);
      const cached = jsonOrNull<{ text: string | null }>(saved);
      if (cached !== null) result[rel] = cached.text;
      else {
        if (saved !== null) damaged.push(file);
        pending.push(rel);
      }
    }
  }
  if (pending.length === 0) return result;
  const texts = catFileBatch(snap.root, pending.map((rel) => `${snap.head}:./${rel}`));
  if (texts === null) return gitFailure();
  for (const [i, rel] of pending.entries()) result[rel] = texts[i] ?? null;
  // The copies only save a Git read. Without them the edit is still judged against the same commit.
  io(() => {
    mkdirSync(headDir, { recursive: true });
    for (const file of damaged) rmSync(file, { force: true });
    for (const rel of pending) writeOnce(`${headDir}/${H(rel)}.json`, JSON.stringify({ text: result[rel] }));
  });
  return result;
}

// §4.1 step 6: the sourcesHash is verified once per lock. The verdict is cached only next to an
// existing snapshot: creating <rootHash>/ here would leave it without one.
export function sourcesOk(sid: string, root: string, lockHash: string, verify: () => boolean): boolean | Cause {
  const dir = `${sessionDir(sid)}/${H(root)}`;
  const cached = jsonOrNull<{ lockHash: string; ok: boolean }>(readOrNull(`${dir}/sources.json`));
  if (cached?.lockHash === lockHash) return cached.ok;
  const ok = verify();
  if (!existsSync(dir)) return ok;
  const saved = io(() => writeAtomic(`${dir}/sources.json`, JSON.stringify({ lockHash, ok })));
  return saved === "state-io" ? saved : ok;
}

interface PendingPostInvocation { kind: "halt" | "warning"; text: string }

// Antigravity runs PostInvocation once after all PreToolUse calls of a model invocation complete.
// Each Pre call writes its own immutable file so concurrent tool calls in one step never race.
export function hasPostInvocation(sid: string): boolean {
  return existsSync(`${sessionDir(sid)}/post-invocation`);
}

export function queuePostInvocation(sid: string, d: Decision): void {
  const entry: PendingPostInvocation | null = d.halt && (d.notice ?? d.compact) !== ""
    ? { kind: "halt", text: d.notice ?? d.compact }
    : d.verdict === "none" && d.full !== "" ? { kind: "warning", text: d.full } : null;
  if (entry === null) return;
  const dir = `${sessionDir(sid)}/post-invocation`;
  const name = `${String(Date.now()).padStart(15, "0")}-${process.pid}-${Math.random().toString(36).slice(2, 10)}.json`;
  io(() => {
    mkdirSync(dir, { recursive: true });
    writeAtomic(`${dir}/${name}`, JSON.stringify(entry));
  });
}

export function drainPostInvocation(sid: string): { halt: string | null; warnings: string[] } {
  const dir = `${sessionDir(sid)}/post-invocation`;
  const drained = io(() => {
    if (!existsSync(dir)) return { halt: null, warnings: [] };
    const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    const entries: PendingPostInvocation[] = [];
    for (const file of files) {
      const path = `${dir}/${file}`;
      const entry = jsonOrNull<PendingPostInvocation>(readOrNull(path));
      if (entry !== null) entries.push(entry);
      rmSync(path, { force: true });
    }
    if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
    const halt = entries.find((e) => e.kind === "halt")?.text ?? null;
    const warnings = [...new Set(entries.filter((e) => e.kind === "warning").map((e) => e.text))];
    return { halt, warnings };
  });
  return drained === "state-io" ? { halt: null, warnings: [] } : drained;
}

export function clearPostInvocation(sid: string): void {
  const dir = `${sessionDir(sid)}/post-invocation`;
  io(() => {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  });
}
