// Compares every version this repository pins with the latest published one: the Bun that builds the
// engine, the development packages, the vendored parsers and the GitHub Actions.
// Usage: bun scripts/updates.ts [--check] [--release-only]
// --check fails when a newer version has no answer. An answer is the update itself, or an entry in
// docs/releases/updates.json for that exact version, with the reason it is not used.
// --release-only does nothing unless package.json has a version that the commit in BASE does not have.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

const ROOT = join(import.meta.dir, "..");
// A version younger than this is listed but needs no answer yet: a bad or hostile publication is
// usually withdrawn in the first days, and a release must not stop for a version of this morning.
export const COOL_DOWN_DAYS = 7;

export interface Pin { name: string; pinned: string; source: "npm" | "github"; at: string }
export interface Latest { version: string; published: string }
export interface Answer { version: string; reason: string }
export type State = "current" | "new" | "answered" | "open" | "unknown";
export interface Row extends Pin { latest: Latest | null; state: State }

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

export function pins(): Pin[] {
  const out: Pin[] = [{ name: "bun", pinned: read(".bun-version").trim(), source: "npm", at: "bun" }];
  const dev = (JSON.parse(read("package.json")) as { devDependencies: Record<string, string> }).devDependencies;
  for (const [name, pinned] of Object.entries(dev)) out.push({ name, pinned, source: "npm", at: name });
  for (const file of [...new Glob("vendor/*/ORIGIN").scanSync({ cwd: ROOT })].sort()) {
    const text = read(file);
    const named = /^package: (\S+)@(\S+)$/m.exec(text), repo = /^source: https:\/\/github\.com\/([^/\s]+\/[^/\s]+)/m.exec(text);
    if (!named || !repo) throw new Error(`${file}: expected a package line and a GitHub source line`);
    out.push({ name: named[1]!, pinned: named[2]!, source: "github", at: repo[1]! });
  }
  const actions = new Map<string, string>();
  for (const file of [...new Glob(".github/workflows/*.yml").scanSync({ cwd: ROOT, dot: true })].sort()) {
    for (const m of read(file).matchAll(/uses: ([\w.-]+\/[\w.-]+)@[0-9a-f]{40} # v(\S+)/g)) actions.set(m[1]!, m[2]!);
  }
  for (const [name, pinned] of actions) out.push({ name, pinned, source: "github", at: name });
  return out;
}

// An action pinned as `v5` follows that major line: v5.0.1 is not a newer version than the pin.
export function same(pinned: string, latest: string): boolean {
  return latest === pinned || latest.startsWith(`${pinned}.`);
}

export function judge(pin: Pin, latest: Latest | null, answers: Record<string, Answer>, now: number): Row {
  const state = (): State => {
    if (latest === null) return "unknown";
    if (same(pin.pinned, latest.version)) return "current";
    if (answers[pin.name]?.version === latest.version && answers[pin.name]!.reason.trim() !== "") return "answered";
    return now - Date.parse(latest.published) < COOL_DOWN_DAYS * 86_400_000 ? "new" : "open";
  };
  return { ...pin, latest, state: state() };
}

async function json(url: string): Promise<Record<string, unknown>> {
  const token = url.startsWith("https://api.github.com/") ? process.env.GITHUB_TOKEN : undefined;
  const response = await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return await response.json() as Record<string, unknown>;
}

async function latest(pin: Pin): Promise<Latest | null> {
  try {
    if (pin.source === "npm") {
      const doc = await json(`https://registry.npmjs.org/${pin.at}`) as { "dist-tags": { latest: string }; time: Record<string, string> };
      const version = doc["dist-tags"].latest;
      return { version, published: doc.time[version]! };
    }
    const doc = await json(`https://api.github.com/repos/${pin.at}/releases/latest`) as { tag_name: string; published_at: string };
    return { version: doc.tag_name.replace(/^v/, ""), published: doc.published_at };
  } catch (error) {
    console.error(`${pin.name}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function changesVersion(base: string): boolean {
  const before = Bun.spawnSync(["git", "show", `${base}:package.json`], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  if (before.exitCode !== 0) throw new Error(`cannot read package.json at BASE: ${before.stderr}`);
  return JSON.parse(before.stdout.toString()).version !== JSON.parse(read("package.json")).version;
}

async function main(args: string[]): Promise<number> {
  const unknown = args.filter((arg) => arg !== "--check" && arg !== "--release-only");
  if (unknown.length > 0) throw new Error(`unknown option ${unknown.join(" ")}`);
  if (args.includes("--release-only") && !changesVersion(process.env.BASE ?? "origin/main")) {
    console.log("This change does not set a new version: no update review is necessary.");
    return 0;
  }
  const answers = JSON.parse(read("docs/releases/updates.json")) as Record<string, Answer>;
  const rows = (await Promise.all(pins().map(async (pin) => judge(pin, await latest(pin), answers, Date.now()))))
    .sort((a, b) => a.state.localeCompare(b.state) || a.name.localeCompare(b.name));
  for (const row of rows) {
    const reason = row.state === "answered" ? `  ${answers[row.name]!.reason}` : "";
    console.log(`${row.state.padEnd(9)} ${row.name.padEnd(34)} ${row.pinned.padEnd(9)} ${(row.latest?.version ?? "?").padEnd(9)} ${row.latest?.published.slice(0, 10) ?? ""}${reason}`);
  }
  const blocking = rows.filter((row) => row.state === "open" || row.state === "unknown");
  if (blocking.length === 0) return 0;
  console.log(`\nNo answer for: ${blocking.map((row) => row.name).join(", ")}. Apply the update, or record in docs/releases/updates.json why this version is not used.`);
  return args.includes("--check") ? 1 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
