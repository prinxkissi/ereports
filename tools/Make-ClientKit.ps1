<#
  Builds dist\EasyTrackReports-ClientKit.zip: everything needed to set up a new client, with NO secrets
  (no tokens, no saved logins, no database ids of existing clients).
  Run from anywhere:  powershell -ExecutionPolicy Bypass -File tools\Make-ClientKit.ps1
#>
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$stage = Join-Path $env:TEMP 'etr-kit-stage'
Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
$kit = Join-Path $stage 'EasyTrackReports-ClientKit'
New-Item -ItemType Directory -Force $kit | Out-Null

foreach ($d in 'functions', 'public') { Copy-Item (Join-Path $root $d) $kit -Recurse }
New-Item -ItemType Directory -Force (Join-Path $kit 'sync') | Out-Null
Copy-Item (Join-Path $root 'sync\Sync-EasyTrack.ps1'), (Join-Path $root 'sync\Install-SyncTask.ps1') (Join-Path $kit 'sync')
Copy-Item (Join-Path $root 'schema.sql'), (Join-Path $root 'schema-console.sql'), (Join-Path $root 'New-ClientSite.ps1') $kit
Copy-Item (Join-Path $root 'CLIENT-SETUP-GUIDE.md') (Join-Path $kit 'START-HERE.md')
# placeholder settings file: New-ClientSite.ps1 rewrites it for each client
@"
name = "client-site-name"
compatibility_date = "2025-01-01"
pages_build_output_dir = "public"

[[d1_databases]]
binding = "DB"
database_name = "client-site-name"
database_id = "00000000-0000-0000-0000-000000000000"
"@ | Set-Content (Join-Path $kit 'wrangler.toml') -Encoding ascii

$bad = Get-ChildItem $kit -Recurse -Force -File | Where-Object { $_.Name -match 'token|\.dev\.vars|local-test|\.log$|new-user' -or $_.FullName -match '\\(state|\.wrangler)\\' }
if ($bad) { throw ('Secret-looking files in the kit: ' + (($bad | ForEach-Object Name) -join ', ')) }

$dist = Join-Path $root 'dist'; New-Item -ItemType Directory -Force $dist | Out-Null
$zip = Join-Path $dist 'EasyTrackReports-ClientKit.zip'
Remove-Item $zip -ErrorAction SilentlyContinue
Compress-Archive -Path $kit -DestinationPath $zip
Remove-Item $stage -Recurse -Force
"Kit written: $zip ($([int]((Get-Item $zip).Length / 1KB)) KB)"
