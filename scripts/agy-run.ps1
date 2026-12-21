# agy-brief.mjs 一行直包封装：完整输出落盘本地临时日志，终端仅输出预算内摘要并精确透传退出码。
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

    [string]$LogFile = '',

    [switch]$QuietPath
)

$ErrorActionPreference = 'Continue'
$briefScript = Join-Path $PSScriptRoot 'agy-brief.mjs'
if (-not (Test-Path -LiteralPath $briefScript)) {
    Write-Error "Missing agy-brief.mjs at $briefScript"
    exit 2
}

if (-not $LogFile) {
    $logDir = Join-Path $env:TEMP 'agy-run'
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss-fff')
    $suffix = [guid]::NewGuid().ToString('N').Substring(0, 6)
    $LogFile = Join-Path $logDir ("run-$stamp-$suffix.log")
} else {
    $parent = Split-Path -Parent $LogFile
    if ($parent) {
        New-Item -ItemType Directory -Force -Path $parent | Out-Null
    }
}

$rc = 0
$prevOutputEnc = $OutputEncoding
$prevConsoleEnc = [Console]::OutputEncoding
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
try {
    $OutputEncoding = $utf8NoBom
    [Console]::OutputEncoding = $utf8NoBom
    $global:LASTEXITCODE = 0
    if ($PSCmdlet.ParameterSetName -eq 'Exec') {
        $rawOut = & $FilePath @ArgumentList 2>&1
        $rc = $LASTEXITCODE
        if ($null -eq $rc) {
            $rc = if ($?) { 0 } else { 1 }
        }
        $lines = New-Object System.Collections.Generic.List[string]
        foreach ($item in $rawOut) {
            $lines.Add($item.ToString())
        }
        $content = if ($lines.Count -gt 0) { ($lines -join "`n") + "`n" } else { '' }
        [System.IO.File]::WriteAllText($LogFile, $content, $utf8NoBom)
    } else {
        $shellExe = if ($PSVersionTable.PSVersion.Major -ge 6) { (Get-Process -Id $PID).Path } else { Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' }
        $wrapped = "`$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(`$false); `$OutputEncoding=[System.Text.UTF8Encoding]::new(`$false); " + $Command
        $encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($wrapped))
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $shellExe
        $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -OutputFormat Text -EncodedCommand $encoded"
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.StandardOutputEncoding = $utf8NoBom
        $psi.StandardErrorEncoding = $utf8NoBom
        $psi.CreateNoWindow = $true
        $psi.WorkingDirectory = (Get-Location).Path
        $proc = [System.Diagnostics.Process]::Start($psi)
        $errTask = $proc.StandardError.ReadToEndAsync()
        $outText = $proc.StandardOutput.ReadToEnd()
        $proc.WaitForExit()
        $errText = $errTask.GetAwaiter().GetResult()
        $rc = $proc.ExitCode
        $combined = $outText
        if ($errText) {
            if ($combined -and -not $combined.EndsWith("`n")) { $combined += "`n" }
            $combined += $errText
        }
        [System.IO.File]::WriteAllText($LogFile, $combined, $utf8NoBom)
    }
} catch {
    $rc = 1
    $errText = $_.Exception.Message + "`n"
    [System.IO.File]::WriteAllText($LogFile, $errText, $utf8NoBom)
}

try {
    $OutputEncoding = $utf8NoBom
    [Console]::OutputEncoding = $utf8NoBom
    & node $briefScript $LogFile --budget $Budget --exit $rc
    $briefRc = $LASTEXITCODE
    if (-not $QuietPath) {
        $lblLog = [regex]::Unescape('\u539f\u6587\u65e5\u5fd7')
        $lblRead = [regex]::Unescape('\u8865\u8bfb')
        $lblRange = [regex]::Unescape('\u8d77:\u6b62')
        Write-Output ""
        Write-Output ("[$lblLog`: $LogFile | $lblRead`: node `"$briefScript`" `"$LogFile`" --lines $lblRange]")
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
