param([ValidateRange(1,168)][int]$Hours = 6, [string]$LogFile = "")
$ErrorActionPreference = 'Continue'
$tools = foreach ($name in 'python', 'py', 'pip', 'node', 'pwsh') {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    [ordered]@{
        name    = $name
        path    = if ($cmd) { $cmd.Source } else { $null }
        version = if ($cmd) { [string]$cmd.Version } else { "" }
    }
}
try {
    $events = Get-WinEvent -FilterHashtable @{ LogName = 'System'; Level = 1, 2; StartTime = (Get-Date).AddHours(-$Hours) } -MaxEvents 500 -ErrorAction Stop
    $status = 'ok'
} catch {
    $events = @()
    $status = $_.Exception.Message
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
                    ForEach-Object { $_.Line.Substring(0, [Math]::Min(240, $_.Line.Length)) }
            )
            $logStatus = 'ok'
        } catch {
            $logStatus = $_.Exception.Message
        }
    } else {
        $logStatus = 'not_found'
    }
}
[ordered]@{
    shell       = $PSVersionTable.PSVersion.ToString()
    tools       = @($tools)
    events      = @($summary)
    eventStatus = $status
    logStatus   = $logStatus
    log         = @($lines)
} | ConvertTo-Json -Depth 5 -Compress
