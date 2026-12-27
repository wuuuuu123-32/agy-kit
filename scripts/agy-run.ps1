# agy-brief.mjs 一行直包封装：受限 UTF-8 BOM 临时脚本 + 持续流式落盘 + 失败分类（禁止自动重跑）。
# 兼容 Windows PowerShell 5.1 与 PowerShell 7+（无 && / || / ?: / ??）。
[CmdletBinding(DefaultParameterSetName = 'Command')]
param(
    [Parameter(ParameterSetName = 'Command', Mandatory = $true, Position = 0)]
    [string]$Command,

    [Parameter(ParameterSetName = 'Exec', Mandatory = $true)]
    [string]$FilePath,

    [Parameter(ParameterSetName = 'Exec')]
    [string[]]$ArgumentList = @(),

    [ValidateRange(600, 16000)]
    [int]$Budget = 1800,

    [ValidateRange(0, 86400)]
    [int]$TimeoutSec = 0,

    [string]$LogFile = '',

    [switch]$QuietPath
)

$ErrorActionPreference = 'Continue'
$briefScript = Join-Path $PSScriptRoot 'agy-brief.mjs'
if (-not (Test-Path -LiteralPath $briefScript)) {
    Write-Error "Missing agy-brief.mjs at $briefScript"
    exit 2
}

function Format-NativeArg {
    param([string[]]$ArgsList)
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($a in $ArgsList) {
        if ($null -eq $a) { continue }
        $s = [string]$a
        if ($s.Length -eq 0) {
            $parts.Add('""')
        } elseif ($s -match '[\s"]') {
            $esc = [regex]::Replace($s, '(\\*)"', '$1$1\"')
            $esc = [regex]::Replace($esc, '(\\+)$', '$1$1')
            $parts.Add('"' + $esc + '"')
        } else {
            $parts.Add($s)
        }
    }
    return ($parts -join ' ')
}

function Append-StreamFile {
    param([string]$TargetPath, [string]$SourcePath)
    if (-not (Test-Path -LiteralPath $SourcePath)) { return }
    $srcInfo = Get-Item -LiteralPath $SourcePath -ErrorAction SilentlyContinue
    if (-not $srcInfo -or $srcInfo.Length -le 0) { return }
    $dstInfo = Get-Item -LiteralPath $TargetPath -ErrorAction SilentlyContinue
    $buf = New-Object byte[] 65536
    $dstFs = [System.IO.File]::Open($TargetPath, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read)
    try {
        if ($dstInfo -and $dstInfo.Length -gt 0) {
            $chk = [System.IO.File]::Open($TargetPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
            $lastByte = 10
            try {
                if ($chk.Length -gt 0) {
                    $null = $chk.Seek(-1, [System.IO.SeekOrigin]::End)
                    $lastByte = $chk.ReadByte()
                }
            } finally {
                $chk.Dispose()
            }
            if ($lastByte -ne 10) {
                $nl = [byte[]](10)
                $dstFs.Write($nl, 0, 1)
            }
        }
        $srcFs = [System.IO.File]::Open($SourcePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        try {
            while ($true) {
                $read = $srcFs.Read($buf, 0, $buf.Length)
                if ($read -le 0) { break }
                $dstFs.Write($buf, 0, $read)
            }
        } finally {
            $srcFs.Dispose()
        }
    } finally {
        $dstFs.Dispose()
    }
}

$runDir = Join-Path $env:TEMP 'agy-run'
New-Item -ItemType Directory -Force -Path $runDir | Out-Null
$stamp = (Get-Date).ToString('yyyyMMdd-HHmmss-fff')
$suffix = [guid]::NewGuid().ToString('N').Substring(0, 6)

if (-not $LogFile) {
    $LogFile = Join-Path $runDir ("run-$stamp-$suffix.log")
} else {
    $parent = Split-Path -Parent $LogFile
    if ($parent) {
        New-Item -ItemType Directory -Force -Path $parent | Out-Null
    }
}

$errTmp = "$LogFile.$suffix.err.tmp"
$tmpScript = ''
$rc = 0
$statusKind = 'ok'
$prevOutputEnc = $OutputEncoding
$prevConsoleEnc = [Console]::OutputEncoding
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$utf8WithBom = [System.Text.UTF8Encoding]::new($true)

try {
    $OutputEncoding = $utf8NoBom
    [Console]::OutputEncoding = $utf8NoBom

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.WorkingDirectory = (Get-Location).Path

    if ($PSCmdlet.ParameterSetName -eq 'Exec') {
        if ($FilePath -match '\.ps1$') {
            $shellExe = if ($PSVersionTable.PSVersion.Major -ge 6) { (Get-Process -Id $PID).Path } else { Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' }
            $psi.FileName = $shellExe
            $execArgs = New-Object System.Collections.Generic.List[string]
            $execArgs.Add('-NoProfile')
            $execArgs.Add('-ExecutionPolicy')
            $execArgs.Add('Bypass')
            $execArgs.Add('-InputFormat')
            $execArgs.Add('None')
            $execArgs.Add('-File')
            $execArgs.Add($FilePath)
            foreach ($a in $ArgumentList) { $execArgs.Add($a) }
            $psi.Arguments = Format-NativeArg -ArgsList $execArgs.ToArray()
        } else {
            $psi.FileName = $FilePath
            $psi.Arguments = Format-NativeArg -ArgsList $ArgumentList
        }
    } else {
        $shellExe = if ($PSVersionTable.PSVersion.Major -ge 6) { (Get-Process -Id $PID).Path } else { Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' }
        $tmpScript = Join-Path $runDir ("cmd-$stamp-$suffix.ps1")
        $scriptHeader = @(
            "`$ProgressPreference = 'SilentlyContinue'"
            "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(`$false)"
            "`$OutputEncoding = [System.Text.UTF8Encoding]::new(`$false)"
            "`$global:LASTEXITCODE = 0"
        ) -join "`r`n"
        $scriptFooter = "if (`$null -ne `$global:LASTEXITCODE -and `$global:LASTEXITCODE -ne 0) { exit `$global:LASTEXITCODE }"
        $scriptBody = $scriptHeader + "`r`n" + $Command + "`r`n" + $scriptFooter + "`r`n"
        [System.IO.File]::WriteAllText($tmpScript, $scriptBody, $utf8WithBom)
        $psi.FileName = $shellExe
        $psi.Arguments = Format-NativeArg -ArgsList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-InputFormat', 'None', '-File', $tmpScript)
    }

    $proc = $null
    $outFs = $null
    $errFs = $null
    $outTask = $null
    $errTask = $null
    try {
        try {
            $proc = [System.Diagnostics.Process]::Start($psi)
        } catch {
            $statusKind = 'launch_failed'
            $rc = 127
            [System.IO.File]::WriteAllText($LogFile, "[agy-run:launch_failed] $($_.Exception.Message)`n", $utf8NoBom)
        }

        if ($null -ne $proc) {
            $outFs = [System.IO.File]::Open($LogFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read)
            $errFs = [System.IO.File]::Open($errTmp, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read)
            $outTask = $proc.StandardOutput.BaseStream.CopyToAsync($outFs)
            $errTask = $proc.StandardError.BaseStream.CopyToAsync($errFs)

            if ($TimeoutSec -gt 0) {
                $exited = $proc.WaitForExit($TimeoutSec * 1000)
                if (-not $exited) {
                    $statusKind = 'timeout'
                    $rc = 124
                    try { $proc.Kill() } catch {}
                    try { $null = $proc.WaitForExit(3000) } catch {}
                } else {
                    $proc.WaitForExit()
                    $rc = $proc.ExitCode
                    if ($rc -ne 0) { $statusKind = 'exit_code' }
                }
            } else {
                $proc.WaitForExit()
                $rc = $proc.ExitCode
                if ($rc -ne 0) { $statusKind = 'exit_code' }
            }

            if ($null -ne $outTask) { try { $null = $outTask.GetAwaiter().GetResult() } catch {} }
            if ($null -ne $errTask) { try { $null = $errTask.GetAwaiter().GetResult() } catch {} }
        }
    } finally {
        if ($null -ne $outFs) { try { $outFs.Flush(); $outFs.Dispose() } catch {} }
        if ($null -ne $errFs) { try { $errFs.Flush(); $errFs.Dispose() } catch {} }
        if ($null -ne $proc) { try { $proc.Dispose() } catch {} }
    }

    if ($statusKind -ne 'launch_failed') {
        Append-StreamFile -TargetPath $LogFile -SourcePath $errTmp
    }
    if ($statusKind -eq 'timeout') {
        [System.IO.File]::AppendAllText($LogFile, "`n[agy-run:timeout] exceeded ${TimeoutSec}s (no auto-rerun)`n", $utf8NoBom)
    }
} catch {
    if ($statusKind -eq 'ok') {
        $statusKind = 'launch_failed'
        $rc = 127
    }
    [System.IO.File]::AppendAllText($LogFile, "`n[agy-run:$statusKind] $($_.Exception.Message)`n", $utf8NoBom)
} finally {
    if (Test-Path -LiteralPath $errTmp) {
        try { Remove-Item -LiteralPath $errTmp -Force -ErrorAction SilentlyContinue } catch {}
    }
    if ($tmpScript -and (Test-Path -LiteralPath $tmpScript)) {
        try { Remove-Item -LiteralPath $tmpScript -Force -ErrorAction SilentlyContinue } catch {}
    }
}

$briefRc = 0
try {
    $OutputEncoding = $utf8NoBom
    [Console]::OutputEncoding = $utf8NoBom
    # Only the wrapper propagates the command exit status.
    if ($rc -ne 0) {
        $label = [regex]::Unescape('\u539f\u547d\u4ee4\u9000\u51fa\u7801')
        Write-Output "[$label $rc]"
    }
    if ($rc -eq 0 -and $statusKind -eq 'ok') {
        & node $briefScript $LogFile --budget $Budget --compact-pass yes
    } else {
        & node $briefScript $LogFile --budget $Budget
    }
    $briefRc = $LASTEXITCODE
    if ($briefRc -ne 0) {
        Write-Output ("[agy-run:brief_failed] agy-brief exited with code $briefRc (command_exit=$rc; no auto-rerun)")
    }
    if (-not $QuietPath) {
        $lblLog = [regex]::Unescape('\u539f\u6587\u65e5\u5fd7')
        $lblRead = [regex]::Unescape('\u8865\u8bfb')
        $lblRange = [regex]::Unescape('\u8d77:\u6b62')
        Write-Output ""
        Write-Output ("[$lblLog`: $LogFile | $lblRead`: node `"$briefScript`" `"$LogFile`" --lines $lblRange | status=$statusKind]")
    }
} finally {
    $OutputEncoding = $prevOutputEnc
    [Console]::OutputEncoding = $prevConsoleEnc
}
if ($rc -ne 0) {
    exit $rc
}
if ($briefRc -ne 0) {
    exit $briefRc
}
exit 0
