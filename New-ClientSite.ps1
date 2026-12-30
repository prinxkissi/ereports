<#
  Creates one client's online reports site in the Cloudflare account you are signed in to (wrangler login).
  Does: create database -> load tables -> create site -> set two secrets -> deploy -> save the sync token.
  Safe to re-run: it skips what already exists. Nothing here touches the shop's EasyTrack data.

  Usage (PowerShell, inside this folder):
    powershell -ExecutionPolicy Bypass -File .\New-ClientSite.ps1 -Name abc-mall
  -Name   lowercase letters, digits and dashes. The address becomes https://<name>.pages.dev  (must be unique worldwide)
  -AccountId  only if wrangler whoami shows more than one Cloudflare account.

  Undo (removes the client's site and its stored copy of the data):
    wrangler pages project delete <name>      wrangler d1 delete <name>
#>
param(
  [Parameter(Mandatory)] [ValidatePattern('^[a-z0-9][a-z0-9-]{2,40}$')] [string]$Name,
  [string]$AccountId = ''
)
$ErrorActionPreference = 'Continue'   # wrangler prints harmless warnings to stderr; real failures are caught by exit-code checks below
$env:WRANGLER_HIDE_BANNER = 'true'
$here = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
Set-Location $here
function Step($n, $t) { Write-Host ("`n[{0}] {1}" -f $n, $t) -ForegroundColor Cyan }
function Run($label, [scriptblock]$cmd) { $out = & $cmd 2>&1 | Out-String; if ($LASTEXITCODE -ne 0) { throw "$label failed:`n$out" }; $out }
if ($AccountId) { $env:CLOUDFLARE_ACCOUNT_ID = $AccountId }

Step 1 'Checking tools and Cloudflare sign-in'
if (-not (Get-Command wrangler -ErrorAction SilentlyContinue)) { throw 'wrangler is not installed. Run: npm install -g wrangler' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js is not installed. Install the LTS version from https://nodejs.org' }
$who = wrangler whoami 2>&1 | Out-String
if ($who -match 'not authenticated') { throw 'Not signed in. Run: wrangler login   (then sign in with the CLIENT''s Cloudflare account)' }
$bar = [string][char]0x2502
if (-not $AccountId -and ([regex]::Matches($who, "(?m)^$bar\s.+?\s+$bar\s+[0-9a-f]{32}\s+$bar")).Count -gt 1) { throw 'More than one Cloudflare account found. Re-run with -AccountId <id from wrangler whoami>.' }
Write-Host 'Signed in OK.'

Step 2 "Creating the database '$Name'"
function FindDb { (((wrangler d1 list --json 2>$null) | Out-String) | ConvertFrom-Json) | Where-Object { $_.name -eq $Name } | Select-Object -First 1 }
$db = FindDb
if (-not $db) { Run 'Create database' { wrangler d1 create $Name } | Out-Null; $db = FindDb }
$dbId = if ($db.uuid) { $db.uuid } else { $db.id }
if (-not $dbId) { throw 'Could not read the new database id.' }
Write-Host "Database ready ($dbId)."

Step 3 'Writing wrangler.toml for this client'
@"
name = "$Name"
compatibility_date = "2025-01-01"
pages_build_output_dir = "public"

[[d1_databases]]
binding = "DB"
database_name = "$Name"
database_id = "$dbId"
"@ | Set-Content wrangler.toml -Encoding ascii

Step 4 'Loading the database tables'
Run 'Load schema' { wrangler d1 execute $Name --remote --yes --file schema.sql } | Out-Null
$cols = (wrangler d1 execute $Name --remote --command "PRAGMA table_info(web_users)" 2>&1 | Out-String)
if ($cols -notmatch '"alias"') { Run 'Schema check' { wrangler d1 execute $Name --remote --yes --command "ALTER TABLE web_users ADD COLUMN alias TEXT" } | Out-Null }
Write-Host 'Tables ready.'

Step 5 'Creating the site'
$projects = (wrangler pages project list 2>&1 | Out-String)
if ($projects -notmatch "(?m)\b$([regex]::Escape($Name))\b") { Run 'Create site' { wrangler pages project create $Name --production-branch main } | Out-Null; Write-Host 'Site created.' } else { Write-Host 'Site already exists, reusing it.' }

Step 6 'Creating the two secret keys (random, stored only in Cloudflare and in sync\sync-token.txt)'
function NewSecret { $b = New-Object byte[] 48; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b).TrimEnd('=').Replace('+', '-').Replace('/', '_') }
$tokenFile = Join-Path $here 'sync\sync-token.txt'
$sync = NewSecret; $sess = NewSecret
$sess | wrangler pages secret put SESSION_SECRET --project-name $Name 2>&1 | Out-Null; if ($LASTEXITCODE -ne 0) { throw 'Could not store SESSION_SECRET' }
$sync | wrangler pages secret put SYNC_TOKEN --project-name $Name 2>&1 | Out-Null; if ($LASTEXITCODE -ne 0) { throw 'Could not store SYNC_TOKEN' }
New-Item -ItemType Directory -Force (Split-Path $tokenFile) | Out-Null
Set-Content $tokenFile $sync -NoNewline
& icacls $tokenFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" 2>&1 | Out-Null     # only this Windows user can read the token
Write-Host 'Secrets stored. Token saved to sync\sync-token.txt (keep it private).'

Step 7 'Publishing the site'
Run 'Deploy' { wrangler pages deploy public --project-name $Name --branch main --commit-dirty=true } | Out-Null
$url = "https://$Name.pages.dev"
Write-Host "`nDONE. Client site address: $url" -ForegroundColor Green
Write-Host 'If the page shows an error in the first minutes, wait 2-3 minutes: new Cloudflare sites need a short time to start.'
Write-Host 'Next: powershell -ExecutionPolicy Bypass -File .\sync\Install-SyncTask.ps1 -SiteUrl' $url '-ShopName "<Shop name>"'
