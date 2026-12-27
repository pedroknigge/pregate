import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { setUpGrammars } from "../src/assets.ts";
import { listChecks } from "../src/compile.ts";
import * as disk from "../src/disk.ts";
import { testCheck } from "../src/fixtures.ts";
import { clock } from "../src/gate.ts";
import { librarySource, librarySources } from "../src/library.ts";
import { PS_MODULES } from "../src/windows-command.ts";

// The release (MULTI-HARNESS MH-32): the catalog must pass `rules test`, then one binary per target,
// each in a tar with its notices, plus install.sh and one SHA256SUMS that covers all of them: the
// release's only checksum file.
// Usage: bun run scripts/build.ts [target…]              (default: every target)
//        bun run scripts/build.ts --archives <target…>   the archives only, on the system of the target
//        bun run scripts/build.ts --finish               the checks, and SHA256SUMS of archives built elsewhere

const TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "windows-x64"] as const;
export type Target = (typeof TARGETS)[number];

const ROOT = join(import.meta.dir, "..");
const DIST = join(ROOT, "dist");

const isTarget = (t: string): t is Target => (TARGETS as readonly string[]).includes(t);

// `bun build --compile` hard-links its persistent build cache into the working directory as an
// ~88 MB `.hash-*.bun-build` scratch file it never removes, with the cache entry's old mtime.
// Building in a disposable directory keeps the repo root clean regardless of fence timing; the
// bundler resolves sources, tsconfig and the embedded catalog from their file paths, not the cwd.
export function compileBinary(target: Target, outfile: string, testApproval = false): void {
  const scratch = join(DIST, `.compile-${process.pid}-${target}`);
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  try {
    run([process.execPath, import.meta.path, "--engine", target, resolve(outfile), String(testApproval)], {}, scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// Bun compiles to machine code only for the system it runs on, so the release builds each target on
// its own system. An engine for another system gets bytecode and the JIT: the same answers, with
// about three times the CPU for the check of one edit. `trim` leaves out the parts of Bun that the
// engine does not use, such as the package manager.
async function compileEngine(target: Target, outfile: string, testApproval: boolean): Promise<void> {
  const pinned = readFileSync(join(ROOT, ".bun-version"), "utf8").trim();
  if (Bun.semver.order(Bun.version, pinned) < 0) throw new Error(`Bun ${Bun.version} is older than ${pinned} in .bun-version, and it ignores options of this build`);
  const aot = target === hostTarget();
  const built = await Bun.build({
    entrypoints: [join(ROOT, "src/entry.ts")], minify: true, bytecode: !aot,
    define: { PREGATE_TEST_BUILD: String(testApproval) },
    compile: { target: `bun-${target}`, outfile, autoloadBunfig: false, autoloadDotenv: false, trim: true, ...(aot ? { aot, functionSource: false } : {}) },
    plugins: [{ name: "embed", setup(build) {
      build.onLoad({ filter: /[\\/]src[\\/](?:embedded|library-assets|fixture-replay)\.ts$/ }, ({ path }) => ({ loader: "ts", contents: inlineMacros(readFileSync(path, "utf8")) }));
      build.onLoad({ filter: /[\\/]web-tree-sitter\.js$/ }, ({ path }) => ({ loader: "js", contents: embeddedParser(readFileSync(path, "utf8")) }));
    } }],
  });
  if (!built.success) throw new Error(built.logs.map(String).join("\n"));
}

// `aot` refuses macros, so the build runs them itself. Each call has the form `return name(…);`
// with a literal argument or none; a call of another form stops the build.
export function inlineMacros(source: string): string {
  const calls = new Map<string, (...args: unknown[]) => unknown>();
  const text = source.replace(/^import \{ (.+) \} from "\.\/disk\.ts" with \{ type: "macro" \};$/gm, (_, names: string) => {
    for (const name of names.split(", ")) {
      const [exported, local = exported] = name.split(" as ") as [keyof typeof disk, string?];
      calls.set(local, disk[exported] as (...args: unknown[]) => unknown);
    }
    return "";
  });
  const called = new Set<string>();
  const inlined = text.replace(/\breturn (\w+)\((\w*)\);/g, (call, name: string, arg: string) => {
    if (!calls.has(name)) return call;
    called.add(name);
    return `return ${JSON.stringify(calls.get(name)!(...(arg === "" ? [] : [JSON.parse(arg)])))};`;
  });
  const missed = [...calls.keys()].filter((name) => !called.has(name));
  if (missed.length > 0) throw new Error(`macro calls that the build cannot read: ${missed.join(", ")}`);
  return inlined;
}

// The engine gives the parser runtime its bytes. The code of that runtime for Node.js, which finds
// the file itself, and its `eval` for C programs with inline JavaScript never run here, and with
// them `trim` must keep the module loader and the interpreter.
export function embeddedParser(source: string): string {
  const unused = [
    ['typeof process == "object" && process.versions?.node && process.type != "renderer"', "false"],
    ["ASM_CONSTS[start] = eval(func);", 'throw new Error("EM_ASM is not supported");'],
    ["moduleExports[name] = eval(func);", 'throw new Error("EM_JS is not supported");'],
  ] as const;
  return unused.reduce((text, [code, replacement]) => {
    if (text.split(code).length !== 2) throw new Error(`web-tree-sitter.js does not have this code one time: ${code}`);
    return text.replace(code, replacement);
  }, source);
}

export function hostTarget(): Target {
  const t = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
  if (!isTarget(t)) throw new Error(`no build target for ${t}`);
  return t;
}

// dist/pregate-<version>-<target>.tar.gz: the name install.sh and the CI template download.
const archiveOf = (target: Target): string => `pregate-${pkg.version}-${target}.${target === "windows-x64" ? "zip" : "tar.gz"}`;

function release(target: Target): void {
  const name = `pregate-${pkg.version}-${target}`;
  const dir = join(DIST, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const windows = target === "windows-x64";
  compileBinary(target, join(dir, windows ? "pregate.exe" : "pregate"));
  const files = [windows ? "pregate.exe" : "pregate", "LICENSE", "THIRD_PARTY_NOTICES"];
  for (const f of files.slice(1)) copyFileSync(join(ROOT, f), join(dir, f));
  mkdirSync(join(dir, "skills/pregate"), { recursive: true });
  writeFileSync(join(dir, "skills/pregate/SKILL.md"), readFileSync(join(ROOT, "assets/pregate/SKILL.md"), "utf8").replaceAll("@ENGINE_VERSION@", pkg.version));
  files.push("skills/pregate/SKILL.md");
  const tar = archiveOf(target);
  // COPYFILE_DISABLE: macOS tar would otherwise add AppleDouble (._*) entries. tar runs inside the
  // folder with relative names: Git for Windows' GNU tar reads "C:\..." as a remote host.
  if (windows && process.platform === "win32") {
    run(["powershell.exe", "-NoProfile", "-Command", PS_MODULES + `Compress-Archive -Path '${dir.replaceAll("'", "''")}/*' -DestinationPath '${join(DIST, tar).replaceAll("'", "''")}' -Force`]);
  } else if (windows) {
    rmSync(join(DIST, tar), { force: true });
    run(["zip", "-q", join(DIST, tar), ...files], {}, dir);
  } else {
    // Bun's strongest gzip makes the download about 6 % smaller than `tar -z`.
    run(["tar", "-cf", `../${name}.tar`, ...files], { COPYFILE_DISABLE: "1" }, dir);
    writeFileSync(join(DIST, tar), Bun.gzipSync(readFileSync(join(DIST, `${name}.tar`)), { library: "libdeflate", level: 12 }));
    rmSync(join(DIST, `${name}.tar`));
  }
}

function run(cmd: string[], env: Record<string, string> = {}, cwd = ROOT): void {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit", env: { ...process.env, ...env } });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} exited ${r.exitCode}`);
}

// install.sh, install.ps1 and the Action download the release named here. Published under another
// version, the bootstrap of MH-32 would install the previous release, and the Action's default
// would ask for bundles that tag never published.
export function assertReleaseVersions(root = ROOT): void {
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version as string;
  const pinned = /^DEFAULT_VERSION=(.*)$/m.exec(readFileSync(join(root, "install.sh"), "utf8"))?.[1];
  if (pinned !== version) throw new Error(`install.sh DEFAULT_VERSION=${pinned} differs from package.json ${version}`);
  const psPinned = /^\$DEFAULT_VERSION = '(.+)'$/m.exec(readFileSync(join(root, "install.ps1"), "utf8"))?.[1];
  if (psPinned !== version) throw new Error(`install.ps1 DEFAULT_VERSION=${psPinned} differs from package.json ${version}`);
  const actionPinned = /^  version:\n(?:    .*\n)*?    default: "([^"]*)"/m.exec(readFileSync(join(root, "action.yml"), "utf8"))?.[1];
  if (actionPinned !== version) throw new Error(`action.yml version default=${actionPinned ?? "missing"} differs from package.json ${version}`);
}

// Builds accumulate one directory per release ever produced locally (a 0.0.20 checkout still
// holds 0.0.8's 123 MB tree). A build keeps only the versions it just made, plus the installer
// scripts and SHA256SUMS of the current one; `git clean -X dist` covers the rest by hand.
function pruneOtherDistReleases(version: string): void {
  for (const entry of readdirSync(DIST, { withFileTypes: true })) {
    if (!entry.name.startsWith(`pregate-${version}-`) && entry.name.startsWith(`pregate-`)) {
      rmSync(join(DIST, entry.name), { recursive: true, force: true });
    }
  }
}

async function checkSources(): Promise<void> {
  run([process.execPath, "scripts/core-invariants.ts", "--check"]);
  run([process.execPath, "scripts/readiness-packs.ts", "--check"]);
  run([process.execPath, "scripts/dcouplr-delivery-rules.ts", "--check"]);
  run([process.execPath, "scripts/source-invariants.ts", "--check"]);
  run([process.execPath, "scripts/invariant-coverage.ts", "--check"]);
  run([process.execPath, "scripts/docs-reference.ts", "--check"]);
  run([process.execPath, "src/main.ts", "rules", "test", "catalog"]);
  await testPacks();
}

// The same as `rules test --library` for each pack, in this process: a process for each pack read
// the 17,000 files of all the packs again.
async function testPacks(): Promise<void> {
  await setUpGrammars();
  for (const { ns } of librarySources()) {
    const files = librarySource(ns, true)!, listed = listChecks(files);
    if ("errors" in listed) throw new Error(`${ns}: ${listed.errors.join("\n")}`);
    const tested = listed.ids.map((id) => testCheck(files, id, clock));
    console.log(tested.flatMap((t) => t.lines).join("\n"));
    if (!tested.every((t) => t.ok)) throw new Error(`a fixture of the pack ${ns} fails`);
  }
}

// The installers, and the checksums of them and of the archive of each target. A missing archive stops here.
function finish(targets: readonly Target[]): void {
  const assets = [...targets.map(archiveOf), "install.sh", "install.ps1"];
  copyFileSync(join(ROOT, "install.sh"), join(DIST, "install.sh"));
  copyFileSync(join(ROOT, "install.ps1"), join(DIST, "install.ps1"));
  const sum = (f: string): string => createHash("sha256").update(readFileSync(join(DIST, f))).digest("hex");
  writeFileSync(join(DIST, "SHA256SUMS"), assets.map((f) => `${sum(f)}  ${f}\n`).join(""));
  for (const f of [...assets, "SHA256SUMS"]) console.log(`dist/${f}`);
}

if (import.meta.main && process.argv[2] === "--engine") {
  const [target, outfile, testApproval] = process.argv.slice(3) as [Target, string, string];
  await compileEngine(target, outfile, testApproval === "true");
} else if (import.meta.main) {
  const mode = ["--archives", "--finish"].find((flag) => flag === process.argv[2]);
  const asked = process.argv.slice(mode ? 3 : 2);
  const unknown = asked.filter((t) => !isTarget(t));
  if (unknown.length > 0) throw new Error(`unknown target ${unknown.join(", ")}; known: ${TARGETS.join(", ")}`);
  const targets = asked.length > 0 ? (asked as Target[]) : TARGETS;
  assertReleaseVersions();
  mkdirSync(DIST, { recursive: true });
  pruneOtherDistReleases(pkg.version);
  if (mode !== "--archives") await checkSources();
  if (mode !== "--finish") targets.forEach(release);
  if (mode !== "--archives") finish(targets);
}
