import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { consentedPlaces, consentedRoots, disable, disableProject, enable, enabled, explicitlyDisabled, gatherRecords, pruneCalls } from "../src/consent.ts";
import { canonical } from "../src/disk.ts";
import { dormantNotice, launcherVersion, updateReady } from "../src/admission.ts";
import { WINDOWS } from "../src/platform.ts";
import { compareVersions } from "../src/product.ts";
import { pinnedEngine, staleProjects } from "../src/project-updates.ts";
import { VERSIONS } from "../src/versions.ts";
import { slash } from "../src/paths.ts";
import { removeTree } from "./remove-tree.ts";

const area = canonical(mkdtempSync(join(tmpdir(), "pregate-registry-")));
afterAll(() => removeTree(area));

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function project(name: string, engine: string | null): string {
  const root = join(area, name);
  put(join(root, ".pregate/preset.json"), "{}\n");
  if (engine !== null) put(join(root, ".pregate/pregate.lock.json"), JSON.stringify({ engine }));
  return root;
}

function launcherAt(data: string, version: string): void {
  put(join(data, "bin", WINDOWS ? "launcher.ps1" : "pregate"), WINDOWS ? `$version = '${version}'\n` : `#!/bin/sh\nversion=${version}\n`);
}

test("the consent registry lists enabled and disabled projects, skipping repository records, damaged records and lost presets", () => {
  const data = join(area, "data-registry");
  const on = project("on", "0.0.0"), off = project("off", VERSIONS.engine), gone = project("gone", null);
  enable(on, data);
  disable(off, data);
  enable(gone, data);
  rmSync(join(gone, ".pregate"), { recursive: true });
  put(join(data, "consent/damaged.json"), "{");
  put(join(data, "consent/repo.json"), JSON.stringify({ repo: join(area, ".git") }));
  expect(consentedRoots(data)).toEqual([{ root: slash(off), enabled: false }, { root: slash(on), enabled: true }]);
  expect(consentedRoots(join(area, "data-empty"))).toEqual([]);
});

test("the gathered records say what the separate ones say, and only while no record changed", () => {
  const data = join(area, "data-gathered"), list = join(data, "consent.list"), folder = join(data, "consent");
  const on = project("gathered-on", null), off = project("gathered-off", null), gone = project("gathered-gone", null);
  enable(on, data); disable(off, data);
  for (let i = 0; i < 5; i++) put(join(folder, `other-${i}.json`), `${JSON.stringify({ root: `/other/${i}`, common: `/other/${i}` })}\n`);
  const quiet = (seconds: number): void => { const at = Date.now() / 1000 - seconds; utimesSync(folder, at, at); };
  const read = () => ({ roots: consentedRoots(data), places: consentedPlaces(data), on: enabled(on, data), off: explicitlyDisabled(off, data) });
  // A change that is as recent as this one may share its second with the next one.
  gatherRecords(data);
  expect(existsSync(list)).toBe(false);
  quiet(60);
  const separate = read();
  gatherRecords(data);
  expect(readFileSync(list, "utf8").trim().split("\n")).toHaveLength(readdirSync(folder).length);
  quiet(50);   // a new time of the folder: the gathered file no longer counts, and is made again
  writeFileSync(list, "");
  expect(read()).toEqual(separate);
  gatherRecords(data);
  // The records are damaged in place, so only the gathered file can give the same answer.
  const kept = readdirSync(folder).map((name) => [join(folder, name), readFileSync(join(folder, name), "utf8")] as const);
  for (const [path] of kept) writeFileSync(path, "{");
  expect(consentedRoots(data)).toEqual(separate.roots);
  expect(consentedPlaces(data)).toEqual(separate.places);
  for (const [path, text] of kept) writeFileSync(path, text);
  // A backup or a corrected clock can give the folder an older time, and a person can write a record in place.
  quiet(60); gatherRecords(data);
  writeFileSync(list, "");
  quiet(3_600);
  expect(read()).toEqual(separate);
  gatherRecords(data);
  const [path, text] = kept.find(([, text]) => text.includes(slash(on)))!;
  writeFileSync(path, JSON.stringify({ root: "/other/place", common: "/other/place" }));
  gatherRecords(data);
  expect(readFileSync(list, "utf8")).not.toContain(slash(on));
  writeFileSync(path, text);
  gatherRecords(data);
  expect(read()).toEqual(separate);
  // A backup without the newest project is copied back over the folder, with its times.
  const newest = project("gathered-newest", null), saved = readFileSync(list, "utf8"), times = statSync(folder).mtimeMs / 1_000;
  const since = readFileSync(join(data, "consent.since"), "utf8");
  enable(newest, data);
  writeFileSync(list, saved); utimesSync(list, times + 1, times + 1);
  writeFileSync(join(data, "consent.since"), since); utimesSync(join(data, "consent.since"), times - 1, times - 1);
  utimesSync(folder, times, times);
  expect(enabled(newest, data)).toBe(true);
  gatherRecords(data);
  expect(readFileSync(list, "utf8")).toContain(slash(newest));
  // A control file that cannot be read is no reason to fail: the records are read.
  const all = read();
  rmSync(join(data, "consent.since")); mkdirSync(join(data, "consent.since")); utimesSync(join(data, "consent.since"), times - 1, times - 1);
  expect(read()).toEqual(all);
  rmSync(join(data, "consent.since"), { recursive: true });
  // Each change removes the gathered file first: a clock that went back cannot make it count again.
  for (const change of [() => disable(on, data), () => enable(off, data), () => disableProject(gone, data)]) {
    quiet(60); gatherRecords(data);
    expect(existsSync(list)).toBe(true);
    change();
    expect(existsSync(list)).toBe(false);
  }
  expect(read()).toMatchObject({ on: false, off: false });
  // A record that cannot be read stays in its own file, and so do the others.
  put(join(folder, "damaged.json"), "{"); quiet(60);
  gatherRecords(data);
  expect(existsSync(list)).toBe(false);
});

test("files of a call that a killed launcher left are removed after an hour", () => {
  const data = join(area, "data-run"), old = join(data, "run/12.out"), recent = join(data, "run/13.out");
  put(old, "x"); put(recent, "x"); put(join(data, "run/0-folder/x"), "x");
  const at = Date.now() / 1000 - 3_700;
  utimesSync(old, at, at); utimesSync(join(data, "run/0-folder"), at, at);
  pruneCalls(data);
  expect([existsSync(old), existsSync(recent)]).toEqual([false, true]);
});

test("stale projects are only those pinning an older or unreadable engine, never a newer one", () => {
  const older = project("older", "0.2.5"), same = project("same", "1.0.0"), newer = project("newer", "1.0.1"), none = project("none", null);
  const broken = project("broken", null);
  put(join(broken, ".pregate/pregate.lock.json"), "{");
  expect(pinnedEngine(none)).toBeNull();
  expect(pinnedEngine(broken)).toBe("");
  expect(staleProjects([older, same, newer, none, broken, older], "1.0.0")).toEqual([older, broken]);
  expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
  expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
});

test("an older pinned engine names the newer installed launcher as an update ready for the user", () => {
  const data = join(area, "data-launcher");
  expect(launcherVersion(data)).toBeNull();
  expect(updateReady(data)).toBeNull();
  launcherAt(data, "9.9.9");
  expect(launcherVersion(data)).toBe("9.9.9");
  expect(updateReady(data)).toBe(`PREGATE update ready (${VERSIONS.engine} -> 9.9.9). Ask the user to run: ! pregate update`);
  launcherAt(data, VERSIONS.engine);
  expect(updateReady(data)).toBeNull();
  launcherAt(data, "0.0.0");
  expect(updateReady(data)).toBeNull();
});

test("a Git repository without a contract gets one setup line; a contract or a plain folder stays silent", () => {
  const repo = join(area, "dormant"), plain = join(area, "plain/nested");
  mkdirSync(join(repo, ".git/objects"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(plain, { recursive: true });
  const line = dormantNotice(join(repo, "src"));
  expect(line).toContain("installed but not enabled");
  expect(line).toContain("pregate guide --preview");
  expect(dormantNotice(plain)).toBeNull();
  put(join(repo, ".pregate/preset.json"), "{}\n");
  expect(dormantNotice(join(repo, "src"))).toBeNull();
});
