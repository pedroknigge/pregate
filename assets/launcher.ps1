$env:PSModulePath = $PSHOME + '\Modules;' + $env:PSModulePath
$ErrorActionPreference = 'Stop'
# These are for the Bun programs of the person who sets them. PREGATE is one too: it would stop on them.
$env:BUN_OPTIONS = $env:BUN_INSPECT = $env:BUN_INSPECT_CONNECT_TO = $null
$version = '@ENGINE_VERSION@'
$script:LaunchArgs = $args
$data = Split-Path $PSScriptRoot -Parent
$engine = Join-Path $data "$version/pregate.exe"

function To-Key([string]$p) {
    if ([string]::IsNullOrWhiteSpace($p)) { return $null }
    $plain = $p
    if ($plain.StartsWith('\\?\UNC\')) { $plain = '\\' + $plain.Substring(7) }
    elseif ($plain.StartsWith('\\?\')) { $plain = $plain.Substring(4) }
    try { $full = [IO.Path]::GetFullPath($plain) } catch { return $null }
    return ($full -replace '\\', '/').TrimEnd('/').ToLowerInvariant()
}

function Git-Common([string]$dir) {
    # A worktree's common dir is on disk. Read it before starting git, which can be missing or slow.
    $marker = Join-Path $dir '.git'
    if (Test-Path -LiteralPath $marker -PathType Leaf) {
        try {
            $text = Get-Content -LiteralPath $marker -Raw -ErrorAction Stop
            if ($text -match '(?m)^gitdir: (.+?)\s*$') {
                $pointed = $Matches[1].Trim()
                if (-not [IO.Path]::IsPathRooted($pointed)) { $pointed = [IO.Path]::GetFullPath((Join-Path $dir $pointed)) }
                $commonFile = Join-Path $pointed 'commondir'
                if (Test-Path -LiteralPath $commonFile -PathType Leaf) {
                    $rel = (Get-Content -LiteralPath $commonFile -Raw -ErrorAction Stop).Trim()
                    $common = if ([IO.Path]::IsPathRooted($rel)) { $rel } else { [IO.Path]::GetFullPath((Join-Path $pointed $rel)) }
                    return (To-Key $common)
                }
                return (To-Key $pointed)
            }
        } catch {}
    }
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = 'git'
        $psi.Arguments = '-C "' + ($dir -replace '"', '\"') + '" rev-parse --path-format=absolute --git-common-dir'
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.CreateNoWindow = $true
        $p = [System.Diagnostics.Process]::Start($psi)
        if (-not $p.WaitForExit(5000)) { try { $p.Kill() } catch {} ; return $null }
        if ($p.ExitCode -ne 0) { return $null }
        $line = ($p.StandardOutput.ReadToEnd() -split "`r?`n")[0]
        if ([string]::IsNullOrWhiteSpace($line)) { return $null }
        $line = $line.Trim()
        if (-not [IO.Path]::IsPathRooted($line)) { $line = Join-Path $dir $line }
        return (To-Key $line)
    } catch { return $null }
}

function Test-Candidate([string]$candidate) {
    if ([string]::IsNullOrWhiteSpace($candidate)) { return 'no' }
    $dir = $candidate
    try {
        # An edit names a file, which may not exist yet: its nearest existing folder decides.
        while ($candidate -and -not (Test-Path -LiteralPath $candidate -PathType Container)) { $candidate = [IO.Path]::GetDirectoryName($candidate) }
        if (-not $candidate) { return 'no' }
        $item = Get-Item -LiteralPath $candidate -Force -ErrorAction Stop
        $dir = $item.FullName
        # Windows PowerShell 5.1 has no .Target. A junction must become the path consent stored.
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            $quoted = '"' + ($item.FullName -replace '"', '""') + '"'
            $out = & cmd.exe /d /c "cd /d $quoted && cd"
            $line = @($out | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }) | Select-Object -Last 1
            if ($line) { $dir = $line.Trim() }
        }
    } catch { return 'no' }
    $dKey = To-Key $dir
    if (-not $dKey) { return 'no' }
    $gitPath = Join-Path $dir '.git'
    $gitDir = $false
    if (Test-Path -LiteralPath $gitPath -PathType Container) {
        $gitItem = Get-Item -LiteralPath $gitPath -Force
        if (-not ($gitItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $gitDir = $true }
    }
    $gKey = $null
    $gitKnown = $true
    if ($gitDir) { $gKey = To-Key $gitPath }
    else {
        $gKey = Git-Common $dir
        if (-not $gKey) { $gitKnown = $false }
    }
    $rootOff = $false; $projectOff = $false; $rootOn = $false; $repoOn = $false; $proposal = $false
    foreach ($rec in $script:ConsentRecords) {
        $root = To-Key ([string]$rec.root)
        $common = To-Key ([string]$rec.common)
        $repo = To-Key ([string]$rec.repo)
        if ($root -and $root -eq $dKey) {
            if ($rec.disabled -eq $true) { $rootOff = $true }
            if ($common -and $common -eq $gKey) { $rootOn = $true }
        }
        if ($repo -and $repo -eq $gKey) {
            if ($rec.disabled -eq $true) { $projectOff = $true } else { $repoOn = $true }
        }
        if ($rec.kind -eq 'proposal' -and $root -eq $dKey) { $proposal = $true }
    }
    if ($projectOff -or $rootOff) { return 'no' }
    if ($rootOn -or $repoOn -or $proposal) { return 'yes' }
    # Unknown git runs the engine, matching the shell. A known repo with no record does not.
    if (-not $gitKnown) { return 'yes' }
    if ($gitDir -or (Test-Path -LiteralPath $gitPath)) { return 'no' }
    $parent = Split-Path $dir -Parent
    if ($parent -and ($parent -ne $dir)) { return (Test-Candidate $parent) }
    return 'no'
}

# The root a review belongs to, from the head of its file. A review holds a compiled contract, about
# 1 MB, and names its root first: the rest of the reviews of other projects is never read.
function Read-ProposalRoot([string]$path) {
    $reader = [IO.StreamReader]::new($path, [Text.UTF8Encoding]::new($false))
    try {
        $buffer = New-Object char[] 4096
        $count = $reader.ReadBlock($buffer, 0, $buffer.Length)
    } finally { $reader.Dispose() }
    $head = [string]::new($buffer, 0, $count)
    if ($head -cmatch '^\{"root":("(?:[^"\\]|\\.)*")') { return [string](('[' + $Matches[1] + ']' | ConvertFrom-Json)[0]) }
    if ($head.StartsWith('{"at":')) { return $null }
    return [string]((Get-Content -LiteralPath $path -Raw -ErrorAction Stop | ConvertFrom-Json).root)
}

function Test-PregateEnforced([string]$raw) {
    $script:ConsentRecords = @()
    foreach ($pair in @(
        @{ Dir = (Join-Path $data 'consent'); Kind = 'consent' },
        @{ Dir = (Join-Path $data 'proposals'); Kind = 'proposal' }
    )) {
        if (-not (Test-Path -LiteralPath $pair.Dir)) { continue }
        foreach ($f in [IO.Directory]::EnumerateFiles($pair.Dir, '*.json')) {
            try {
                if ($pair.Kind -eq 'proposal') {
                    $obj = [pscustomobject]@{ root = (Read-ProposalRoot $f); kind = 'proposal' }
                } else {
                    $obj = Get-Content -LiteralPath $f -Raw -ErrorAction Stop | ConvertFrom-Json
                    $obj | Add-Member -NotePropertyName kind -NotePropertyValue $pair.Kind -Force
                }
                $script:ConsentRecords += $obj
            } catch {}
        }
    }
    foreach ($c in @($env:CLAUDE_PROJECT_DIR, $env:CURSOR_PROJECT_DIR, $env:GROK_WORKSPACE_ROOT, $PWD.Path)) {
        if ($c -and (Test-Candidate $c) -eq 'yes') { return $true }
    }
    if ($raw) {
        try {
            $parsed = $raw | ConvertFrom-Json
            foreach ($w in @($parsed.cwd) + @($parsed.workspacePaths) + @($parsed.toolCall.args.Path) + @($parsed.toolCall.args.TargetFile)) {
                if ($w -and (Test-Candidate ([string]$w)) -eq 'yes') { return $true }
            }
        } catch {
            $parsed = $null
        }
        foreach ($m in [regex]::Matches($raw, '"(?:cwd|workspaceRoot|workspace_root|file_path|filePath|TargetFile|Path|Cwd)"\s*:\s*"([^"\\]*)"')) {
            if ($m.Groups[1].Value -and (Test-Candidate $m.Groups[1].Value) -eq 'yes') { return $true }
        }
        if ($raw -match '"workspacePaths"\s*:\s*\[\s*"([^"\\]*)"') {
            if ((Test-Candidate $Matches[1]) -eq 'yes') { return $true }
        }
    }
    return $false
}

function Test-UncertaintyClosed([string]$start) {
    $q = $start
    for ($i = 0; $i -lt 40 -and $q; $i++) {
        $preset = Join-Path $q '.pregate/preset.json'
        if (Test-Path -LiteralPath $preset) {
            $text = Get-Content -LiteralPath $preset -Raw -ErrorAction SilentlyContinue
            return [bool]($text -match '"uncertainty"\s*:\s*"closed"')
        }
        if (Test-Path -LiteralPath (Join-Path $q '.git')) { return $false }
        $q = [IO.Path]::GetDirectoryName($q)
    }
    return $false
}

function Exit-AgyPreFailure([string]$reason, [string]$raw) {
    $closed = Test-UncertaintyClosed $PWD.Path
    if (-not $closed -and $raw) {
        foreach ($m in [regex]::Matches($raw, '"(?:cwd|workspacePaths|Path|TargetFile)"\s*:\s*"([^"\\]*)"')) {
            if (Test-UncertaintyClosed $m.Groups[1].Value) { $closed = $true; break }
        }
    }
    if ($closed) {
        [Console]::Out.WriteLine((@{ decision = 'deny'; reason = $reason } | ConvertTo-Json -Compress))
        exit 0
    }
    [Console]::Error.WriteLine("PREGATE NOTE engine-failure: $reason. This call was not checked. Not blocked.")
    exit 0
}

function Require-Engine {
    if (!(Test-Path -LiteralPath $engine -PathType Leaf) -or (Get-Item -LiteralPath $engine).Length -eq 0) {
        $line = "PREGATE: engine $version is not installed; reinstall PREGATE"
        if ($script:LaunchArgs.Count -ge 4 -and $script:LaunchArgs[0] -eq 'hook' -and $script:LaunchArgs[1] -eq 'pre' -and $script:LaunchArgs[3] -eq 'agy') {
            Exit-AgyPreFailure $line ''
        }
        [Console]::Error.WriteLine($line)
        exit 1
    }
}

$guided = $args.Count -eq 0 -and !$MyInvocation.ExpectingInput -and ![Console]::IsInputRedirected -and ![Console]::IsOutputRedirected -and !$env:CI
if ($guided) {
    Require-Engine
    & $engine guide
    exit $LASTEXITCODE
}
if ($args.Count -eq 0 -or $args[0] -eq 'hook') {
    [Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $raw = if ($MyInvocation.ExpectingInput) { $input | Out-String } else { [Console]::In.ReadToEnd() }
    # Only a registered `hook pre`. A bare call is `hook auto` and must still start the engine.
    # Never-enabled and disabled checkouts exit 0 with empty stdout even when the engine is
    # missing, crashes, or would hang.
    if ($args.Count -ge 2 -and $args[0] -eq 'hook' -and $args[1] -eq 'pre') {
        try { if (-not (Test-PregateEnforced $raw)) { exit 0 } } catch { exit 0 }
    }
    Require-Engine
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $engine
    $info.Arguments = '--supervise "' + $data + '" ' + $version + ' ' + ($args -join ' ')
    $info.UseShellExecute = $false
    $info.RedirectStandardInput = $info.RedirectStandardOutput = $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = $info.StandardErrorEncoding = [Text.UTF8Encoding]::new($false)
    $process = [Diagnostics.Process]::Start($info)
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    # agy 1.5.25 fails open past its hook timeout (default 30s). 25s stays under that and over the 5s engine budget.
    $agyPre = $args.Count -ge 4 -and $args[1] -eq 'pre' -and $args[3] -eq 'agy'
    $deadline = if ($args[1] -eq 'stop') { 50000 } elseif ($args[1] -eq 'session-start' -or $args[1] -eq 'post-invocation') { 12000 } elseif ($agyPre) { 25000 } else { 110000 }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $bytes = [Text.Encoding]::UTF8.GetBytes($raw)
    $inputTask = $process.StandardInput.BaseStream.WriteAsync($bytes, 0, $bytes.Length)
    if (!$inputTask.Wait($deadline)) { $process.Kill(); if ($agyPre) { Exit-AgyPreFailure 'PREGATE could not evaluate: the engine did not read its input in time; report it to the user' $raw }; exit 1 }
    $process.StandardInput.Close()
    if (!$process.WaitForExit([int][Math]::Max(1, $deadline - $clock.ElapsedMilliseconds))) { $process.Kill(); if ($agyPre) { Exit-AgyPreFailure 'PREGATE could not evaluate: the engine timed out; report it to the user' $raw }; exit 1 }
    [Console]::Out.Write($stdout.Result)
    [Console]::Error.Write($stderr.Result)
    exit $process.ExitCode
} else {
    Require-Engine
    & $engine @args
}
exit $LASTEXITCODE
