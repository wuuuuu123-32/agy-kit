param([ValidateRange(1,168)][int]$Hours = 6, [string]$LogFile = "", [switch]$Redact)
$ErrorActionPreference = 'Continue'
function Protect-Text([string]$Text) {
    if (-not $Redact -or -not $Text) { return $Text }
    $s = $Text
    $s = [regex]::Replace($s, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}', '<email>')
    $s = [regex]::Replace($s, '[A-Za-z]:\\(?:Users|Windows|Program Files|AppData)[^\s"'',;)]*', '<path>')
    $s = [regex]::Replace($s, '/(?:Users|home)/[^\s"'',;)]*', '<path>')
    $s = [regex]::Replace($s, '(?:ghp_[A-Za-z0-9]{12,}|sk-[A-Za-z0-9]{12,}|AIza[A-Za-z0-9_-]{12,})', '<secret>')
    return $s
}
$tools = foreach ($name in 'python', 'py', 'pip', 'node', 'pwsh') {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    [ordered]@{
        name    = $name
        path    = if ($cmd) { if ($Redact) { Split-Path -Leaf $cmd.Source } else { $cmd.Source } } else { $null }
        version = if ($cmd) { [string]$cmd.Version } else { "" }
    }
}
$eventReason = $null
try {
    $events = Get-WinEvent -FilterHashtable @{ LogName = 'System'; Level = 1, 2; StartTime = (Get-Date).AddHours(-$Hours) } -MaxEvents 500 -ErrorAction Stop
    $status = 'ok'
} catch {
    $events = @()
    if ($Redact) {
        $status = 'unknown'
        $msg = [string]$_.Exception.Message
        $eventReason = if ($msg -match 'denied|unauthorized|privilege|权限|拒绝') { 'access_denied' } else { 'event_read_failed' }
    } else {
        $status = $_.Exception.Message
    }
}
$summary = $events | Group-Object ProviderName, Id | Sort-Object Count -Descending | Select-Object -First 10 Name, Count, @{ n = 'latest'; e = { $_.Group[0].TimeCreated.ToString('s') } }
$lines = @()
$logStatus = 'skipped'
if ($LogFile) {
    if (Test-Path -LiteralPath $LogFile -PathType Leaf) {
        try {
            $lines = @(
                Get-Content -LiteralPath $LogFile -Tail 2000 -Encoding UTF8 -ErrorAction Stop |
                    Select-String -Pattern 'error|exception|traceback|failed' |
                    Select-Object -Last 10 |
                    ForEach-Object { Protect-Text ($_.Line.Substring(0, [Math]::Min(240, $_.Line.Length))) }
            )
            $logStatus = 'ok'
        } catch {
            $logStatus = if ($Redact) { 'unknown' } else { $_.Exception.Message }
        }
    } else {
        $logStatus = 'not_found'
    }
}
$out = [ordered]@{
    shell       = $PSVersionTable.PSVersion.ToString()
    tools       = @($tools)
    events      = @($summary)
    eventStatus = $status
    logStatus   = $logStatus
    log         = @($lines)
}
if ($Redact) {
    $out.eventReason = $eventReason
    $out.readOnly = $true
    try {
        $sysDrive = (Get-PSDrive -Name ($env:SystemDrive.TrimEnd(':')) -ErrorAction Stop)
        $out.systemFreeGb = [math]::Round($sysDrive.Free / 1GB, 2)
    } catch {
        $out.systemFreeGb = $null
    }
}
$out | ConvertTo-Json -Depth 5 -Compress
