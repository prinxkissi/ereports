<#
  Run this ON THE SHOP LAPTOP (normal PowerShell window, signed in as the Windows user who uses EasyTrack).
  Does: test-read the EasyTrack database -> first copy to the online site -> create a Windows task that repeats it.
  It only READS the shop database. It never changes EasyTrack data.

  Usage:
    powershell -ExecutionPolicy Bypass -File .\Install-SyncTask.ps1 -SiteUrl https://abc-mall.pages.dev -ShopName "ABC Mall"
  Options:
    -IntervalMinutes 1      how often to copy (use 5 when you manage many shops)
    -WebLoginGroups Management,Operational   which EasyTrack user groups may sign in to the website (default Management)
    -ConnectionString '...'  only if the shop does not use the normal EasyTrack LocalDB file
    -TaskName               default: EasyTrackReportsSync-<site name>

  The task runs in the background with no window.
  One folder = one site (the key and the record of what was sent belong to that site).
  For a second site, copy the whole folder and run the copy.

  Undo:  Unregister-ScheduledTask -TaskName EasyTrackReportsSync-abc-mall -Confirm:$false
#>
param(
  [Parameter(Mandatory)] [string]$SiteUrl,
  [string]$ShopName = 'shop',
  [int]$IntervalMinutes = 1,
  [string[]]$WebLoginGroups = @('Management'),
  [string]$ConnectionString = '',
  [string]$TaskName = ''
)
$ErrorActionPreference = 'Stop'
$here = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$sync = Join-Path $here 'Sync-EasyTrack.ps1'
if (-not (Test-Path (Join-Path $here 'sync-token.txt'))) { throw 'sync\sync-token.txt is missing. Run New-ClientSite.ps1 first (it creates the token).' }
$SiteUrl = $SiteUrl.TrimEnd('/')
if (-not $TaskName) { $TaskName = 'EasyTrackReportsSync-' + ([Uri]$SiteUrl).Host.Split('.')[0] }
# Refuse to point a folder that already copies to one site at a second one.
$mine = @(Get-ScheduledTask | Where-Object { ("$($_.Actions.Arguments)").Contains($sync) })
foreach ($t in $mine) {
  if ("$($t.Actions.Arguments)" -notmatch ('-SiteUrl\s+"?' + [regex]::Escape($SiteUrl) + '/?"?(\s|$)')) {
    throw "This folder already copies to another site (Windows task '$($t.TaskName)'). Copy the whole folder and run the copy for the new site."
  }
}
function Step($n, $t) { Write-Host ("`n[{0}] {1}" -f $n, $t) -ForegroundColor Cyan }
function SyncArgs([switch]$Dry) {
  $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $sync, '-SiteUrl', $SiteUrl, '-ShopName', $ShopName, '-WebLoginGroups', ($WebLoginGroups -join ','))
  if ($ConnectionString) { $a += @('-ConnectionString', $ConnectionString) }
  if ($Dry) { $a += '-DryRun' }
  $a
}

Step 1 'Reading the EasyTrack database (test only, nothing is sent)'
& powershell.exe @(SyncArgs -Dry)
if ($LASTEXITCODE -ne 0) { throw 'Could not read the EasyTrack database. See sync\sync.log. If the shop uses a full SQL Server, pass -ConnectionString.' }

Step 2 'First copy to the online site (can take a minute or two)'
& powershell.exe @(SyncArgs)
if ($LASTEXITCODE -ne 0) { throw 'The first copy failed. See sync\sync.log. Check the internet connection and the -SiteUrl.' }

Step 3 "Creating the Windows task '$TaskName' (every $IntervalMinutes minute(s))"
$argLine = (SyncArgs | ForEach-Object { if ($_ -match '\s|,') { '"' + $_ + '"' } else { $_ } }) -join ' '
$argLine = $argLine -replace '-NoProfile', '-NoProfile -WindowStyle Hidden'
# conhost --headless: powershell.exe on its own opens a terminal window on every run, even with -WindowStyle Hidden.
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument "--headless powershell.exe $argLine"
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes) -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Description 'Read-only copy of EasyTrack report tables to the online reports site.' -Force | Out-Null
$mine | Where-Object { $_.TaskName -ne $TaskName } | ForEach-Object { Unregister-ScheduledTask -TaskName $_.TaskName -Confirm:$false }   # same folder, older task name
Write-Host "Task created. Next run in about a minute. Log file: $(Join-Path $here 'sync.log')"
Write-Host "`nDONE. Sign in at $SiteUrl with an EasyTrack Management username (or UserID) and its password." -ForegroundColor Green
