<#
.SYNOPSIS
    One-way sync from independent local source repositories into pi-extensions.

.DESCRIPTION
    Pulls changes strictly one-way from:
      1. PiSsh   (default: D:\Code\pi_ssh or $env:PI_SSH_REPO)
         - Mirrors extensions/pi-ssh.ts and extensions/ssh/**/*.ts
         - Verifies dependencies.ssh2 matches package.json
      2. PiAgent (default: ~/.pi/agent or $env:PI_CODING_AGENT_DIR)
         - Syncs only whitelisted files already tracked in pi-extensions/extensions/
           and pi-extensions/skills/pi-upgrade-review/
         - Skips distribution-adapted files (reports them for manual diffing)
         - Never copies local-only extensions, preview/demo helpers, or credentials
         - Optionally syncs ~/.pi/agent/AGENTS.md -> agent/AGENTS.md with -IncludeAgentRules

    Source repositories are never modified.

.EXAMPLE
    .\scripts\sync.ps1 -DryRun
    .\scripts\sync.ps1 -Source PiSsh
    .\scripts\sync.ps1 -Source PiSsh -RunTests
    .\scripts\sync.ps1 -Source All -IncludeAgentRules -DryRun
#>
[CmdletBinding()]
param(
    [ValidateSet('All', 'PiSsh', 'PiAgent')]
    [string]$Source = 'All',

    [string]$PiSshDir = $(if ($env:PI_SSH_REPO) { $env:PI_SSH_REPO } else { 'D:\Code\pi_ssh' }),

    [string]$PiAgentDir = $(if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path $HOME '.pi\agent' }),

    [switch]$IncludeAgentRules,

    [switch]$DryRun,

    [switch]$RunTests,

    [string]$PiPackageDir
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot

# Distribution-adapted files in pi-extensions that must NOT be blindly overwritten from ~/.pi/agent.
# See extensions/AGENTS.md ("Distribution and validation") for why each file differs.
$protectedPiAgentFiles = [System.Collections.Generic.HashSet[string]]::new(
    [string[]]@(
        'extensions/notify-dot/presence-probe.ts',
        'extensions/permission-gate/lifecycle.test.ts',
        'extensions/plugin-manager/runtime.test.ts',
        'extensions/run-script/process.test.ts'
    ),
    [System.StringComparer]::OrdinalIgnoreCase
)

# Text extensions compared with normalized LF line endings to avoid noisy CRLF/LF diffs.
$textExtensions = [System.Collections.Generic.HashSet[string]]::new(
    [string[]]@('.ts', '.js', '.mjs', '.cjs', '.json', '.md', '.ps1', '.cs', '.txt', '.yml', '.yaml'),
    [System.StringComparer]::OrdinalIgnoreCase
)

$added = [System.Collections.Generic.List[string]]::new()
$updated = [System.Collections.Generic.List[string]]::new()
$deleted = [System.Collections.Generic.List[string]]::new()
$protected = [System.Collections.Generic.List[string]]::new()
$missingInSource = [System.Collections.Generic.List[string]]::new()
$newCandidates = [System.Collections.Generic.List[string]]::new()
$warnings = [System.Collections.Generic.List[string]]::new()

function Normalize-RelPath([string]$RelPath) {
    return ($RelPath -replace '\\', '/').TrimStart('/')
}

function Test-FilesDiffer([string]$SourcePath, [string]$TargetPath) {
    if (-not (Test-Path -LiteralPath $TargetPath -PathType Leaf)) {
        return $true
    }
    $ext = [System.IO.Path]::GetExtension($SourcePath)
    if ($textExtensions.Contains($ext)) {
        $srcText = ([System.IO.File]::ReadAllText($SourcePath)) -replace "`r`n", "`n"
        $dstText = ([System.IO.File]::ReadAllText($TargetPath)) -replace "`r`n", "`n"
        return -not [string]::Equals($srcText, $dstText, [System.StringComparison]::Ordinal)
    }
    $h1 = (Get-FileHash -LiteralPath $SourcePath -Algorithm SHA256).Hash
    $h2 = (Get-FileHash -LiteralPath $TargetPath -Algorithm SHA256).Hash
    return $h1 -ne $h2
}

function Sync-OneFile([string]$SourcePath, [string]$RelPath) {
    $normRel = Normalize-RelPath $RelPath
    $targetPath = Join-Path $repoRoot ($normRel -replace '/', '\')
    $exists = Test-Path -LiteralPath $targetPath -PathType Leaf
    if (-not (Test-FilesDiffer -SourcePath $SourcePath -TargetPath $targetPath)) {
        return
    }
    if ($exists) {
        $updated.Add($normRel)
    } else {
        $added.Add($normRel)
    }
    if (-not $DryRun) {
        $parent = Split-Path -Parent $targetPath
        if (-not (Test-Path -LiteralPath $parent -PathType Container)) {
            [void](New-Item -ItemType Directory -Path $parent -Force)
        }
        Copy-Item -LiteralPath $SourcePath -Destination $targetPath -Force
    }
}

function Sync-PiSsh {
    if (-not (Test-Path -LiteralPath $PiSshDir -PathType Container)) {
        throw "PiSsh source directory not found: $PiSshDir"
    }
    $entrySrc = Join-Path $PiSshDir 'extensions\pi-ssh.ts'
    if (-not (Test-Path -LiteralPath $entrySrc -PathType Leaf)) {
        throw "Expected entry file not found in PiSsh source: $entrySrc"
    }
    Sync-OneFile -SourcePath $entrySrc -RelPath 'extensions/pi-ssh.ts'

    $sshSrcDir = Join-Path $PiSshDir 'extensions\ssh'
    if (-not (Test-Path -LiteralPath $sshSrcDir -PathType Container)) {
        throw "Expected ssh module directory not found in PiSsh source: $sshSrcDir"
    }

    $srcFiles = Get-ChildItem -LiteralPath $sshSrcDir -Recurse -File -Filter '*.ts'
    $srcRelSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)

    foreach ($file in $srcFiles) {
        $subRel = Normalize-RelPath ($file.FullName.Substring($sshSrcDir.Length + 1))
        $repoRel = "extensions/ssh/$subRel"
        [void]$srcRelSet.Add($repoRel)
        Sync-OneFile -SourcePath $file.FullName -RelPath $repoRel
    }

    # Mirror-clean removed .ts files under extensions/ssh/
    $sshDstDir = Join-Path $repoRoot 'extensions\ssh'
    if (Test-Path -LiteralPath $sshDstDir -PathType Container) {
        $dstFiles = Get-ChildItem -LiteralPath $sshDstDir -Recurse -File -Filter '*.ts'
        foreach ($file in $dstFiles) {
            $subRel = Normalize-RelPath ($file.FullName.Substring($sshDstDir.Length + 1))
            $repoRel = "extensions/ssh/$subRel"
            if (-not $srcRelSet.Contains($repoRel)) {
                $deleted.Add($repoRel)
                if (-not $DryRun) {
                    Remove-Item -LiteralPath $file.FullName -Force
                }
            }
        }
    }

    # Check ssh2 dependency range parity
    $srcPkgPath = Join-Path $PiSshDir 'package.json'
    $dstPkgPath = Join-Path $repoRoot 'package.json'
    if ((Test-Path -LiteralPath $srcPkgPath) -and (Test-Path -LiteralPath $dstPkgPath)) {
        $srcPkg = Get-Content -LiteralPath $srcPkgPath -Raw | ConvertFrom-Json
        $dstPkg = Get-Content -LiteralPath $dstPkgPath -Raw | ConvertFrom-Json
        $srcSsh2 = $srcPkg.dependencies.ssh2
        $dstSsh2 = $dstPkg.dependencies.ssh2
        if ($srcSsh2 -ne $dstSsh2) {
            $warnings.Add("dependencies.ssh2 mismatch: pi_ssh has '$srcSsh2', pi-extensions has '$dstSsh2' — update package.json if needed.")
        }
    }
}

function Test-IsLocalOnlyCandidate([string]$RelUnderExtensions) {
    $norm = Normalize-RelPath $RelUnderExtensions
    if ($norm -match '(^|/)[^/]*-demo/') { return $true }
    if ($norm -match 'preview|focus-mock|demo(\.test)?\.(md|ts)$') { return $true }
    if ($norm -in @('run-script/run-script.test.ts', 'run-script/source.test.ts', 'shared/command-loader.ts')) {
        return $true
    }
    return $false
}

function Sync-PiAgent {
    if (-not (Test-Path -LiteralPath $PiAgentDir -PathType Container)) {
        throw "PiAgent source directory not found: $PiAgentDir"
    }
    $piExtDir = Join-Path $PiAgentDir 'extensions'
    if (-not (Test-Path -LiteralPath $piExtDir -PathType Container)) {
        throw "Expected extensions directory not found in PiAgent source: $piExtDir"
    }

    $repoExtDir = Join-Path $repoRoot 'extensions'
    $trackedExtFiles = Get-ChildItem -LiteralPath $repoExtDir -Recurse -File | Sort-Object FullName
    $trackedExtSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)

    foreach ($file in $trackedExtFiles) {
        $extRel = Normalize-RelPath ($file.FullName.Substring($repoExtDir.Length + 1))
        if ($extRel -eq 'AGENTS.md' -or $extRel -eq 'pi-ssh.ts' -or $extRel.StartsWith('ssh/', [System.StringComparison]::OrdinalIgnoreCase)) {
            continue
        }
        [void]$trackedExtSet.Add($extRel)
        $repoRel = "extensions/$extRel"
        $srcPath = Join-Path $piExtDir ($extRel -replace '/', '\')

        if (-not (Test-Path -LiteralPath $srcPath -PathType Leaf)) {
            $missingInSource.Add($repoRel)
            continue
        }

        if ($protectedPiAgentFiles.Contains($repoRel)) {
            if (Test-FilesDiffer -SourcePath $srcPath -TargetPath $file.FullName) {
                $protected.Add($repoRel)
            }
            continue
        }

        Sync-OneFile -SourcePath $srcPath -RelPath $repoRel
    }

    # Scan distributed extension subdirectories for newly added production/test modules (report only, never auto-copy)
    $distributedDirs = Get-ChildItem -LiteralPath $repoExtDir -Directory |
        Where-Object { $_.Name -ne 'ssh' } |
        Select-Object -ExpandProperty Name

    foreach ($dirName in $distributedDirs) {
        $srcSubDir = Join-Path $piExtDir $dirName
        if (-not (Test-Path -LiteralPath $srcSubDir -PathType Container)) { continue }
        $candidates = Get-ChildItem -LiteralPath $srcSubDir -Recurse -File |
            Where-Object { $_.Extension -in @('.ts', '.ps1', '.cs') }
        foreach ($cand in $candidates) {
            $extRel = Normalize-RelPath ($cand.FullName.Substring($piExtDir.Length + 1))
            if ($trackedExtSet.Contains($extRel)) { continue }
            if (Test-IsLocalOnlyCandidate $extRel) { continue }
            $newCandidates.Add("extensions/$extRel")
        }
    }

    # Sync whitelisted skill: skills/pi-upgrade-review
    $repoSkillDir = Join-Path $repoRoot 'skills\pi-upgrade-review'
    $piSkillDir = Join-Path $PiAgentDir 'skills\pi-upgrade-review'
    if ((Test-Path -LiteralPath $repoSkillDir -PathType Container) -and (Test-Path -LiteralPath $piSkillDir -PathType Container)) {
        $skillFiles = Get-ChildItem -LiteralPath $repoSkillDir -Recurse -File | Sort-Object FullName
        foreach ($file in $skillFiles) {
            $subRel = Normalize-RelPath ($file.FullName.Substring($repoSkillDir.Length + 1))
            $repoRel = "skills/pi-upgrade-review/$subRel"
            $srcPath = Join-Path $piSkillDir ($subRel -replace '/', '\')
            if (Test-Path -LiteralPath $srcPath -PathType Leaf) {
                Sync-OneFile -SourcePath $srcPath -RelPath $repoRel
            } else {
                $missingInSource.Add($repoRel)
            }
        }
    }

    # Optional personal rules archive sync
    if ($IncludeAgentRules) {
        $srcAgents = Join-Path $PiAgentDir 'AGENTS.md'
        if (Test-Path -LiteralPath $srcAgents -PathType Leaf) {
            Sync-OneFile -SourcePath $srcAgents -RelPath 'agent/AGENTS.md'
        } else {
            $warnings.Add("Requested -IncludeAgentRules, but not found: $srcAgents")
        }
    }
}

function Resolve-PiPackageDir {
    if ($PiPackageDir) {
        return (Resolve-Path -LiteralPath $PiPackageDir).Path
    }
    $currentFile = Join-Path $PiAgentDir 'install\current-version'
    if (Test-Path -LiteralPath $currentFile -PathType Leaf) {
        $ver = (Get-Content -LiteralPath $currentFile -Raw).Trim()
        if ($ver) {
            $managed = Join-Path $PiAgentDir "install\releases\$ver\node_modules\@earendil-works\pi-coding-agent"
            if (Test-Path -LiteralPath (Join-Path $managed 'dist\index.js')) {
                return $managed
            }
        }
    }
    throw "Could not auto-detect @earendil-works/pi-coding-agent under $PiAgentDir\install. Pass -PiPackageDir explicitly."
}

$modeLabel = if ($DryRun) { 'DRY-RUN (no files modified)' } else { 'APPLY' }
Write-Output "=== pi-extensions one-way sync [$modeLabel] (Source: $Source) ==="
if ($Source -in @('All', 'PiSsh')) {
    Write-Output "  PiSsh   <- $PiSshDir"
    Sync-PiSsh
}
if ($Source -in @('All', 'PiAgent')) {
    Write-Output "  PiAgent <- $PiAgentDir"
    Sync-PiAgent
}

Write-Output ""
if ($added.Count -gt 0) {
    Write-Output "[ADDED ($($added.Count))]"
    foreach ($p in $added) { Write-Output "  + $p" }
}
if ($updated.Count -gt 0) {
    Write-Output "[UPDATED ($($updated.Count))]"
    foreach ($p in $updated) { Write-Output "  ~ $p" }
}
if ($deleted.Count -gt 0) {
    Write-Output "[DELETED ($($deleted.Count))]"
    foreach ($p in $deleted) { Write-Output "  - $p" }
}
if ($added.Count -eq 0 -and $updated.Count -eq 0 -and $deleted.Count -eq 0) {
    Write-Output "No file changes."
}

if ($protected.Count -gt 0) {
    Write-Output ""
    Write-Output "[PROTECTED - skipped distribution-adapted files ($($protected.Count))]"
    foreach ($p in $protected) { Write-Output "  ! $p (review manually with git diff --no-index)" }
}
if ($newCandidates.Count -gt 0) {
    Write-Output ""
    Write-Output "[NEW CANDIDATES in PiAgent - not auto-copied ($($newCandidates.Count))]"
    foreach ($p in $newCandidates) { Write-Output "  ? $p" }
}
if ($missingInSource.Count -gt 0) {
    Write-Output ""
    Write-Output "[MISSING IN SOURCE - kept in repo ($($missingInSource.Count))]"
    foreach ($p in $missingInSource) { Write-Output "  ? $p" }
}
if ($warnings.Count -gt 0) {
    Write-Output ""
    Write-Output "[WARNINGS ($($warnings.Count))]"
    foreach ($w in $warnings) { Write-Output "  * $w" }
}

if ($RunTests) {
    if ($DryRun) {
        Write-Output ""
        Write-Output "Skipping -RunTests in -DryRun mode."
    } else {
        $resolvedPi = Resolve-PiPackageDir
        Write-Output ""
        Write-Output "=== Running offline verification (PiPackageDir: $resolvedPi) ==="
        & (Join-Path $repoRoot 'tests\run.ps1') -PiPackageDir $resolvedPi
    }
} elseif (-not $DryRun -and ($added.Count + $updated.Count + $deleted.Count) -gt 0) {
    Write-Output ""
    Write-Output "Next steps: review 'git diff', run '.\tests\run.ps1 -PiPackageDir <dir>' (or re-run with -RunTests), then commit/push."
}
