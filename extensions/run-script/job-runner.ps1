$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Load-PiJobRunner([string]$SourcePath) {
    if ($null -ne ('PiJobRunner' -as [type])) { return }
    $sourceBytes = [IO.File]::ReadAllBytes($SourcePath)
    $versionBytes = [Text.Encoding]::UTF8.GetBytes("`n$($PSVersionTable.PSVersion)")
    $hashInput = [byte[]]::new($sourceBytes.Length + $versionBytes.Length)
    [Buffer]::BlockCopy($sourceBytes, 0, $hashInput, 0, $sourceBytes.Length)
    [Buffer]::BlockCopy($versionBytes, 0, $hashInput, $sourceBytes.Length, $versionBytes.Length)
    $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($hashInput)).Substring(0, 16).ToLowerInvariant()
    $cacheDll = [IO.Path]::Combine([IO.Path]::GetTempPath(), "pi-job-runner-$hash.dll")

    if ([IO.File]::Exists($cacheDll)) {
        try {
            [void][Reflection.Assembly]::LoadFrom($cacheDll)
            if ($null -ne ('PiJobRunner' -as [type])) { return }
        } catch {
            # Corrupted or incompatible cached assembly; fall through and recompile.
        }
    }

    $tmpDll = [IO.Path]::Combine([IO.Path]::GetTempPath(), "pi-job-runner-$hash.$([guid]::NewGuid().ToString('N')).tmp.dll")
    try {
        Add-Type -Path $SourcePath -OutputAssembly $tmpDll
        try {
            [IO.File]::Move($tmpDll, $cacheDll)
        } catch {
            if ([IO.File]::Exists($tmpDll)) {
                try { [IO.File]::Delete($tmpDll) } catch {}
            }
        }
        if ([IO.File]::Exists($cacheDll)) {
            [void][Reflection.Assembly]::LoadFrom($cacheDll)
            if ($null -ne ('PiJobRunner' -as [type])) { return }
        }
    } catch {
        if ([IO.File]::Exists($tmpDll)) {
            try { [IO.File]::Delete($tmpDll) } catch {}
        }
    }

    Add-Type -Path $SourcePath
}

try {
    $doc = [Text.Json.JsonDocument]::Parse([Console]::In.ReadToEnd())
    try {
        $root = $doc.RootElement
        $exe = $root.GetProperty('exe').GetString()
        $cwd = $root.GetProperty('cwd').GetString()
        $argsList = [Collections.Generic.List[string]]::new()
        foreach ($item in $root.GetProperty('args').EnumerateArray()) {
            $argsList.Add($item.GetString())
        }
        $argsArray = $argsList.ToArray()
    } finally {
        $doc.Dispose()
    }

    Load-PiJobRunner (Join-Path $PSScriptRoot 'job-runner.cs')
    $application = Get-Command -Name $exe -CommandType Application -ErrorAction Stop | Select-Object -First 1
    if ($application.Source -notmatch '\.exe$') {
        throw 'Managed execution requires a native executable; invoke cmd.exe explicitly for .cmd/.bat files.'
    }
    $code = [PiJobRunner]::Run($application.Source, $argsArray, $cwd)
    exit $code
} catch {
    [Console]::Error.WriteLine(('Pi managed process launch/cleanup failed: ' + $_.Exception.Message))
    exit 125
}
