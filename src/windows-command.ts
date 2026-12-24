import type * as Zlib from "node:zlib";
import { slash } from "./paths.ts";
import type { HarnessId, HookKind } from "./types.ts";

// Loaded on first use: node:zlib takes milliseconds to initialize, and every hook would pay it.
const zlib = () => require("node:zlib") as typeof Zlib;

// PS7 -> intermediate process -> powershell.exe otherwise inherits incompatible modules.
export const PS_MODULES = "$env:PSModulePath=$PSHOME+'\\Modules;'+$env:PSModulePath; ";

// EncodedCommand is UTF-16LE and has no shell metacharacters: cmd, PowerShell and Git Bash
// pass the same bytes, including paths containing spaces, quotes, dollars and non-ASCII text.
export function powershellCommand(script: string): string {
  return `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${Buffer.from(PS_MODULES + script, "utf16le").toString("base64")}`;
}

// cmd.exe refuses a command line over 8191 characters, and UTF-16 + base64 makes the hook script
// 2.7× its length: with the inline fallback, a data path past ~43 characters (a 14-letter user
// name) stopped every hook from running under cmd. Such a script travels deflated in ASCII base64,
// unpacked by a fixed bootstrap that still contains no shell metacharacter. Unpacking costs about
// 0.6 s per call, so a script that fits keeps the plain form (docs/research/windows-hook-latency.md).
const CMD_LINE = 8191 - 64;
const UNPACK = /^\$ProgressPreference='SilentlyContinue'; iex \(\[IO\.StreamReader\]::new\(\[IO\.Compression\.DeflateStream\]::new\(\[IO\.MemoryStream\]::new\(\[Convert\]::FromBase64String\('([A-Za-z0-9+/=]+)'\)\),\[IO\.Compression\.CompressionMode\]0\)\)\)\.ReadToEnd\(\)$/;
export function packedPowershellCommand(script: string): string {
  const packed = zlib().deflateRawSync(Buffer.from(PS_MODULES + script, "utf8"), { level: 9 }).toString("base64");
  return powershellCommand(`$ProgressPreference='SilentlyContinue'; iex ([IO.StreamReader]::new([IO.Compression.DeflateStream]::new([IO.MemoryStream]::new([Convert]::FromBase64String('${packed}')),[IO.Compression.CompressionMode]0))).ReadToEnd()`);
}

export function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

// The preset gate in the fallback wrappers parses JSON, as the engine does: only a top-level
// "uncertainty" whose value is the exact string "closed" closes it. Malformed input stays open.
export const POSIX_UNCERTAINTY_CLOSED = String.raw`uncertainty_closed() { [ -f "@ARG@" ] || return 1; awk 'BEGIN { for (x=1; x<32; x++) CTRL=CTRL sprintf("%c",x); while ((getline line < ARGV[1]) > 0) s=s line "\n"; close(ARGV[1]); n=length(s); i=1; bad=0; found=0; closed=0; VT=""; VS=""; skipws(); if (substr(s,i,1)!="{") exit 1; pval(1); if (bad) exit 1; skipws(); if (i<=n) exit 1; exit (found && closed ? 0 : 1) } function skipws( ch) { while (i<=n) { ch=substr(s,i,1); if (ch==" " || ch=="\t" || ch=="\n" || ch=="\r") i++; else break } } function pstr( out,ch,code,h,k,c2) { if (substr(s,i,1)!="\"") { bad=1; return "" } i++; out=""; while (i<=n) { ch=substr(s,i,1); if (ch=="\"") { i++; return out } if (ch=="\\") { i++; if (i>n) { bad=1; return "" } c2=substr(s,i,1); if (c2=="\"") out=out "\""; else if (c2=="\\") out=out "\\"; else if (c2=="/") out=out "/"; else if (c2=="b") out=out "\b"; else if (c2=="f") out=out "\f"; else if (c2=="n") out=out "\n"; else if (c2=="r") out=out "\r"; else if (c2=="t") out=out "\t"; else if (c2=="u") { h=substr(s,i+1,4); if (h !~ /^[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]$/) { bad=1; return "" } code=0; for (k=1; k<=4; k++) { c2=tolower(substr(h,k,1)); code=code*16+index(" 0123456789abcdef",c2)-2 } if (code>=32 && code<127) out=out sprintf("%c",code); else out=out "?"; i=i+4 } else { bad=1; return "" } i++ } else { if (index(CTRL,ch)) { bad=1; return "" } out=out ch; i++ } } bad=1; return "" } function pval(depth, ch,key,rest) { if (depth>200) { bad=1; return } skipws(); ch=substr(s,i,1); if (ch=="{") { i++; skipws(); if (substr(s,i,1)=="}") { i++; VT="object"; VS=""; return } while (!bad) { skipws(); key=pstr(); if (bad) return; skipws(); if (substr(s,i,1)!=":") { bad=1; return } i++; pval(depth+1); if (bad) return; if (depth==1 && key=="uncertainty") { found=1; closed=(VT=="string" && VS=="closed") } skipws(); ch=substr(s,i,1); if (ch==",") { i++; continue } if (ch=="}") { i++; VT="object"; VS=""; return } bad=1; return } } else if (ch=="[") { i++; skipws(); if (substr(s,i,1)=="]") { i++; VT="array"; VS=""; return } while (!bad) { pval(depth+1); if (bad) return; skipws(); ch=substr(s,i,1); if (ch==",") { i++; continue } if (ch=="]") { i++; VT="array"; VS=""; return } bad=1; return } } else if (ch=="\"") { VT="string"; VS=pstr(); return } else if (ch=="-" || ch ~ /^[0-9]$/) { rest=substr(s,i); if (match(rest, /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/)==0) { bad=1; return } VT="number"; VS=""; i+=RLENGTH; return } else if (substr(s,i,4)=="true") { VT="literal"; VS=""; i+=4; return } else if (substr(s,i,5)=="false") { VT="literal"; VS=""; i+=5; return } else if (substr(s,i,4)=="null") { VT="literal"; VS=""; i+=4; return } else { bad=1; return } }' "@ARG@" >/dev/null 2>&1; }; `.replaceAll("@ARG@", "$" + "{1}");

export const POWERSHELL_UNCERTAINTY_CLOSED = String.raw`function uncertaintyClosed($f) { try { $r = Get-Content -LiteralPath $f -Raw -ErrorAction Stop; $t = $r.Trim(); if (!$t.StartsWith('{') -or !$t.EndsWith('}')) { return $false }; $c = $r -replace '"(?:\\.|[^"\\])*"', '""'; if ($c -match ',\s*[}\]]') { return $false }; $j = $t | ConvertFrom-Json -ErrorAction Stop } catch { return $false }; if ($j -is [array]) { return $false }; $p = @($j.PSObject.Properties | Where-Object { $_.Name -ceq 'uncertainty' }); return ($p.Count -eq 1 -and $p[0].Value -is [string] -and $p[0].Value -ceq 'closed') }; `;

// PowerShell: a missing project launcher lets the call through unless the nearest preset at or
// above start holds the exact JSON top-level "uncertainty": "closed". The same rule as POSIX.
export function windowsOpen(start: string, allow = ""): string {
  return `${POWERSHELL_UNCERTAINTY_CLOSED}$q=${start}; $c=$false; for($i=0;$i -lt 40 -and $q;$i++) { $pf=Join-Path $q '.pregate/preset.json'; `
    + `if (Test-Path -LiteralPath $pf) { if (uncertaintyClosed $pf) { $c=$true }; break }; `
    + `if (Test-Path -LiteralPath (Join-Path $q '.git')) { break }; $q=[IO.Path]::GetDirectoryName($q) }; if (!$c) { ${allow}exit 0 }; `;
}

export function windowsHook(data: string, kind: HookKind, harness: HarnessId): string {
  const path = psQuote(`${slash(data)}/bin/launcher.ps1`);
  // Let the supervisor decide whether protection is active. A directory listing with suppressed
  // errors cannot prove that consent is absent, and hidden records are still valid records.
  const dirs = `$c=${psQuote(`${slash(data)}/consent`)}; $proposals=${psQuote(`${slash(data)}/proposals`)}; `;
  // fail-closed: the PowerShell catch does not allow. It falls through to the consent fallback, which denies a consenting worktree.
  const script = `$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; $OutputEncoding=[Console]::InputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $raw=[Console]::In.ReadToEnd(); ${dirs}try { if (!(Test-Path -LiteralPath ${path} -PathType Leaf)) { throw 'Missing launcher' }; $raw | & ${path} hook ${kind} --harness ${harness}; $rc=$LASTEXITCODE; if ($rc -eq 0 -or $rc -eq 2) { exit $rc } } catch {}; ${fallback(data, kind, harness)}`;
  const plain = powershellCommand(script);
  const command = plain.length <= CMD_LINE ? plain : packedPowershellCommand(script);
  if (command.length > CMD_LINE) throw new Error("Windows hook exceeds the cmd.exe command limit; use a shorter PREGATE data directory and rerun setup.");
  return command;
}

// Independent of the installation: a missing/corrupt launcher must still deny a consenting
// worktree. Match both canonical root and Git common directory, never a committed preset alone.
function fallback(data: string, kind: HookKind, harness: HarnessId): string {
  const stop = kind === "stop" && harness === "claude-code";
  const agyPath = harness === "agy" ? ",$p.toolCall.args.Path" : "";
  const output = kind === "session-start" || kind === "post-invocation" || (kind === "stop" && !stop) ? "exit 0"
    : stop ? `if ($env:GROK_HOOK_EVENT -or $env:CURSOR_VERSION) { exit 0 }; if ($p.stop_hook_active) { [Console]::Out.WriteLine('{"systemMessage":"PREGATE could not verify this turn; run pregate doctor"}'); exit 0 }; [Console]::Out.WriteLine('{"decision":"block","reason":"PREGATE could not verify this turn; run pregate doctor"}'); exit 2`
      : harness === "agy" && kind === "pre"
        ? `[Console]::Out.WriteLine((@{decision='deny';reason='PREGATE could not evaluate: its launcher failed; report it to the user'} | ConvertTo-Json -Compress)); exit 0`
        : `[Console]::Error.WriteLine('PREGATE could not evaluate: its launcher failed; report it to the user'); exit 2`;
  const allow = kind === "pre" && harness === "cursor" ? `[Console]::Out.WriteLine('{"permission":"allow"}'); ` : "";
  // Every directory the call names is searched, not only the one whose consent matched: the search
  // above may have ended in its catch, with no directory left in $d, and a closed preset must still deny.
  const open = `$open=$true; foreach ($s in @($d)+@($dirs)+@((Get-Location).Path)) { if (!$s) { continue }; $q=[string]$s; for($i=0;$i -lt 40 -and $q;$i++) { $f=Join-Path $q '.pregate/preset.json'; if (Test-Path -LiteralPath $f) { if (uncertaintyClosed $f) { $open=$false }; break }; if (Test-Path -LiteralPath (Join-Path $q '.git')) { break }; $q=[IO.Path]::GetDirectoryName($q) } }; if ($open) { ${allow}exit 0 }; `;
  return `$ErrorActionPreference='Continue'; $active=$false; ${REAL}${POWERSHELL_UNCERTAINTY_CLOSED} try { $p=$raw | ConvertFrom-Json -ErrorAction SilentlyContinue; $dirs=@($env:CLAUDE_PROJECT_DIR,$env:CURSOR_PROJECT_DIR,$env:GROK_WORKSPACE_ROOT,(Get-Location).Path,$p.cwd,$p.workspaceRoot,$p.tool_input.file_path,$p.toolInput.file_path,$p.toolCall.args.TargetFile${agyPath})+@($p.workspacePaths)+@($p.workspace_roots); $records=@(Get-ChildItem -Force -LiteralPath $c -Filter '*.json' -ErrorAction SilentlyContinue | ForEach-Object { Get-Content -LiteralPath $_.FullName -Raw -Encoding UTF8 | ConvertFrom-Json }); $reviews=@(Get-ChildItem -Force -LiteralPath $proposals -Filter '*.json' -ErrorAction SilentlyContinue | ForEach-Object { Get-Content -LiteralPath $_.FullName -Raw -Encoding UTF8 | ConvertFrom-Json }); foreach ($candidate in $dirs) { if (!$candidate) { continue }; $d=real $candidate; while ($d) { $g=(& git -C $d rev-parse --path-format=absolute --git-common-dir 2>$null); if ($LASTEXITCODE -eq 0 -and $g) { $g=real $g } else { $g=$null }; if ($records | Where-Object { -not $_.disabled -and $_.root -is [string] -and $_.root.TrimEnd('/') -ieq $d.TrimEnd('/') -and (!$g -or ($_.common -is [string] -and $_.common.TrimEnd('/') -ieq $g.TrimEnd('/'))) }) { $active=$true; break }; if ($reviews | Where-Object { $_.root -is [string] -and $_.root.TrimEnd('/') -ieq $d.TrimEnd('/') }) { $active=$true; break }; if (Test-Path -LiteralPath (Join-Path $d '.git')) { break }; $parent=[IO.Directory]::GetParent($d); $d=if ($parent) { $parent.FullName } else { $null } }; if ($active) { break } } } catch { if ($records.Count -or $reviews.Count) { $active=$true } }; if (!$active) { exit 0 }; ${open}${output}`;
}

// PowerShell 5.1 exposes junction/symlink targets, including relative targets. Resolve every
// ancestor so a registration reached through a junction is still the same consenting worktree.
const REAL = String.raw`function real($x) { for($n=0;$n -lt 40;$n++) { $x=[IO.Path]::GetFullPath($x); $d=$x; $tail=''; while($d) { $i=Get-Item -LiteralPath $d -Force -ErrorAction SilentlyContinue; if($i.Target) { $t=@($i.Target)[0]; if(![IO.Path]::IsPathRooted($t)) { $t=Join-Path (Split-Path $d) $t }; $x=Join-Path $t $tail; break }; $tail=(Split-Path $d -Leaf)+'/'+$tail; $d=Split-Path $d -Parent }; if(!$d) { return $x.Replace('\\?\UNC\','//').Replace('\\?\','').Replace('\','/') } }; throw 'Path loop' };`;

// The script a registered command runs, unpacking the deflated form; older registrations are plain.
export function commandScript(command: string): string {
  const encoded = /-EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(command)?.[1];
  if (encoded === undefined) return command;
  const script = Buffer.from(encoded, "base64").toString("utf16le");
  const packed = UNPACK.exec(script.startsWith(PS_MODULES) ? script.slice(PS_MODULES.length) : script)?.[1];
  if (packed === undefined) return script;
  return inflatedScript(packed, command);
}

// Registrations can belong to another tool. Invalid or oversized compressed data stays opaque.
function inflatedScript(packed: string, command: string): string {
  try { return zlib().inflateRawSync(Buffer.from(packed, "base64"), { maxOutputLength: 1024 * 1024 }).toString("utf8"); }
  catch (error) {
    const code = (error as { code?: string }).code;
    // Invalid or oversized data stays opaque: it is not decoded into a script.
    if (code === "Z_DATA_ERROR" || code === "Z_BUF_ERROR" || code === "ERR_BUFFER_TOO_LARGE") return command;
    throw error;
  }
}
