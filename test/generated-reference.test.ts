import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { removeTree } from "./remove-tree.ts";

const root = mkdtempSync(join(tmpdir(), "pregate-generated-crlf-"));
const source = join(import.meta.dir, "..");
const scripts = ["core-invariants.ts", "readiness-packs.ts", "source-invariants.ts", "invariant-coverage.ts", "dcouplr-delivery-rules.ts", "docs-reference.ts"];
function files(directory: string): string[] {
  return readdirSync(join(source, directory), { withFileTypes: true }).flatMap((entry) => entry.isDirectory()
    ? files(join(directory, entry.name)) : [join(directory, entry.name)]);
}
// The scripts write only these five fixtures of a check. The 10,000 files of the other fixtures say nothing here.
const written = /[\\/]fixtures[\\/](?:pass[\\/](?:current-inputs|new-contract)|fail[\\/](?:no-evidence|failed-verification)|trap[\\/]stale-inputs)[\\/]/;
const paths = [
  ...["catalog", "packs", "docs", "schema", "assets", "skills"].flatMap(files).filter((path) => !/[\\/]fixtures[\\/]/.test(path) || written.test(path)),
  ...[...scripts, "readme-catalog.ts", "latency-gate.ts"].map((script) => join("scripts", script)),
  "src/cli.ts", "src/usage.ts", "src/capabilities.ts", "src/init-presets.ts", "src/pack-evidence.ts", "src/harness/codex.ts",
  "bench/latency-baseline.json", "README.md", "package.json",
];
for (const directory of new Set(paths.map((path) => dirname(join(root, path))))) mkdirSync(directory, { recursive: true });
for (const path of paths) writeFileSync(join(root, path), readFileSync(join(source, path), "utf8").replaceAll("\r\n", "\n").replaceAll("\n", "\r\n"));
const fingerprint = () => createHash("sha256").update(paths.map((path) => createHash("sha256").update(readFileSync(join(root, path))).digest("hex")).join("\n")).digest("hex");
const clean = fingerprint();
function staleOutputRejected(path: string, original: string, run: () => { exitCode: number | null }): void {
  try { expect(run().exitCode).toBe(1); }
  finally { writeFileSync(path, original); }
}
// Removing the copied tree takes ~15 s on Windows.
afterAll(() => removeTree(root), 120_000);
test.each(scripts)("%s accepts a CRLF checkout without rewriting it and detects substantive stale output", (script) => {
  const run = () => Bun.spawnSync([process.execPath, join(root, "scripts", script), "--check"], { cwd: root, stdout: "pipe", stderr: "pipe", timeout: 15000 });
  const accepted = run();
  expect(accepted.stderr.toString()).toBe(""); expect(accepted.exitCode).toBe(0);
  expect(fingerprint()).toBe(clean);
  const relative = script === "core-invariants.ts" ? "catalog/methodologies/software-invariants.json"
    : script === "readiness-packs.ts" ? "packs/vercel/source.json"
    : script === "source-invariants.ts" ? "packs/maintainability/methodologies/future-humans.json"
    : script === "invariant-coverage.ts" ? "packs/invariant-coverage.json"
    : script === "dcouplr-delivery-rules.ts" ? "packs/dcouplr/methodologies/delivery.json" : "docs/CLI.md";
  for (const target of script === "dcouplr-delivery-rules.ts" ? [relative, "packs/dcouplr/methodologies/logging.json", "packs/dcouplr/methodologies/queue-runtime.json", "packs/dcouplr/methodologies/saga-runtime.json", "packs/dcouplr/methodologies/factory-runtime.json", "packs/dcouplr/methodologies/utility-runtime.json", "packs/dcouplr/methodologies/observability.json"] : [relative]) {
    const path = join(root, target), original = readFileSync(path, "utf8");
    writeFileSync(path, original + "stale substantive output\r\n");
    staleOutputRejected(path, original, run);
  }
  expect(fingerprint()).toBe(clean);
}, 20000);
