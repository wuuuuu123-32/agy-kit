param([string]$ScriptPath)
$ErrorActionPreference='Stop'
. $ScriptPath
function Get-AgyWindow { [pscustomobject]@{Id=123;StartTime=[datetime]::Today;MainWindowHandle=1} }
function Test-AgyForeground { return $script:active }
function Test-AgyZoomed { return $false }
function Test-AgyIconic { return $false }
function Start-Sleep {param($Seconds)}
function Set-AgyMinimized([bool]$minimize) { $script:moves+=$minimize }
function Measure-AgyPhase($phase,$min) {
    if ($phase -eq 'minimized') {throw 'fixture'}
    $cpu=200
    if ($phase -eq 'guard2') {$cpu=$script:second}
    return [pscustomobject]@{valid=$true; minimized=$min;cpuMsPerSecond=$cpu;foregroundChecks=0;gpu3DSpotPct=$null;videoDecodeSpotPct=$script:decode}
}
$script:moves=@()
$script:active=$false
$script:second=150
$script:decode=5
if ((Invoke-AgyEnergy).minimized -or $moves.Count) {throw 'default changed window'}
$Mode='Guard'
$script:active=$true
if ((Invoke-AgyEnergy).action -ne 'skip_window') {throw 'foreground guard'}
$script:active=$false
$script:decode=$null
if ((Invoke-AgyEnergy).action -ne 'skip_load') {throw 'missing GPU'}
$script:decode=5
$script:second=20
if ((Invoke-AgyEnergy).action -ne 'skip_load' -or $moves.Count) {throw 'transient load'}
$script:second=200
if ((Invoke-AgyEnergy).action -ne 'park' -or $moves.Count -ne 1) {throw 'sustained load'}
$Mode='Compare'
$script:moves=@()
try {Invoke-AgyEnergy;throw 'missed failure'} catch {if ($_.Exception.Message -ne 'fixture'){throw}}
if (($moves -join ',') -ne 'True,False') {throw 'restore failed'}
'PASS energy policy'
