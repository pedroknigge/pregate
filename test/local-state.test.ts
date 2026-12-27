import { afterAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finishContract, pendingContract } from "../src/approval.ts";
import { dataHome } from "../src/consent.ts";
import { canonical } from "../src/disk.ts";
import { slash } from "../src/paths.ts";
import { pendingRoot, PENDING_MS, proposeBatch, proposeContract, readBatch, readProposal, storeDraft } from "../src/proposal.ts";
import { H, stateDir } from "../src/state.ts";
import { storageInspection } from "../src/storage.ts";
import { removeTree } from "./remove-tree.ts";

// PREGATE's own files on this machine: a damaged one, a full disk or a stray file must not stop
// the hooks, and what waits for a human leaves with its approval window.
// A proposal stamps every library pack, and a run from source reads them one file at a time.
setDefaultTimeout(60_000);
const area = canonical(mkdtempSync(join(tmpdir(), "pregate-local-state-")));
const root = slash(join(area, "repo"));
mkdirSync(join(root, ".git"), { recursive: true });
beforeEach(() => {
  process.env.XDG_DATA_HOME = join(area, "data");
  process.env.XDG_STATE_HOME = join(area, "state");
});
afterAll(() => removeTree(area));

const DAMAGED = ["", '{"root":"', "null"];

test("a damaged review does not stop every hook in its project", () => {
  const file = join(dataHome(), "proposals", `${H(root)}.json`);
  for (const text of DAMAGED) {
    proposeContract({ root, lockText: "{}", baseline: "", writes: [] });
    expect(pendingRoot(root)).toBe(root);
    writeFileSync(file, text);
    expect(pendingRoot(root)).toBeNull();
    expect(existsSync(file)).toBe(false);
  }
  expect(proposeContract({ root, lockText: "{}", baseline: "", writes: [] }).root).toBe(root);
  expect(readProposal(root)).not.toBeNull();
});

test("a damaged batch review and a damaged approved write count as absent", () => {
  for (const text of DAMAGED) {
    proposeBatch([{ root, digest: "a".repeat(64) }]);
    expect(readBatch()?.items).toHaveLength(1);
    writeFileSync(join(dataHome(), "proposals/batch.json"), text);
    expect(readBatch()).toBeNull();
    pendingContract(root, "{}", []);
    writeFileSync(join(dataHome(), "pending", `${H(root)}.json`), text);
    finishContract(root);
    expect(readdirSync(join(dataHome(), "pending"))).toEqual([]);
    expect(existsSync(join(root, ".pregate/pregate.lock.json"))).toBe(false);
  }
});

test("a draft past its approval window is removed when the next one is stored", () => {
  const folder = join(dataHome(), "session-drafts");
  const old = join(folder, `${storeDraft("session-drafts", "old source text")}.json`);
  const past = (Date.now() - PENDING_MS - 60_000) / 1000;
  utimesSync(old, past, past);
  const kept = storeDraft("session-drafts", "recent");
  const next = storeDraft("session-drafts", "new");
  expect(readdirSync(folder).sort()).toEqual([`${kept}.json`, `${next}.json`].sort());
});

test("a file that Finder leaves in the sessions folder does not stop storage inspection", () => {
  mkdirSync(join(stateDir(), "sessions"), { recursive: true });
  writeFileSync(join(stateDir(), "sessions/.DS_Store"), "x");
  expect(storageInspection(root).sessions).toEqual([]);
  rmSync(join(stateDir(), "sessions/.DS_Store"));
});
