<#
  Pushes changed rows from the EasyTrack LocalDB database to the reports site.
  READ-ONLY on the database: it only runs SELECT queries. It never changes POS data.

  Run:   powershell -File Sync-EasyTrack.ps1 -SiteUrl https://<your-site>.pages.dev -TokenFile .\sync-token.txt
  Test:  add -DryRun to see what would be sent without sending anything.
  First run sends everything; later runs send only rows that changed (state kept in .\state\).
#>
param(
  [Parameter(Mandatory)] [string]$SiteUrl,
  [string]$TokenFile = '',
  # Empty = the usual EasyTrack LocalDB file in this Windows user's AppData. For a full SQL Server use e.g.
  #   'Server=.;Database=PoS;Integrated Security=True;TrustServerCertificate=True'
  [string]$ConnectionString = '',
  [string]$ShopName = 'mainstore',
  [string[]]$WebLoginGroups = @('Management'),   # UserProfiles.UserGroup values allowed to sign in to the website
  [int]$ChunkSize = 200,
  [switch]$DryRun,
  [switch]$FullResync,
  [switch]$AllowRollupDelete   # only if you really removed many old sales days from EasyTrack
)
$ErrorActionPreference = 'Stop'
$here = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
if (-not $TokenFile) { $TokenFile = Join-Path $here 'sync-token.txt' }
if (-not $ConnectionString) {
  $mdf = Join-Path $env:APPDATA 'EasyTrackPoS\PoS.mdf'
  if (-not (Test-Path $mdf)) { Write-Host "EasyTrack database file not found at $mdf. Pass -ConnectionString for this shop's database."; exit 2 }
  $ConnectionString = "Data Source=(LocalDB)\MSSQLLocalDB;Initial Catalog=$mdf;Integrated Security=True;Connect Timeout=15;Application Name=EasyTrack Reports sync (read-only);"
}
$stateDir = Join-Path $here 'state'; New-Item -ItemType Directory -Force $stateDir | Out-Null
$logFile = Join-Path $here 'sync.log'
function Log($m) { $l = '{0:u} {1}' -f (Get-Date), $m; Write-Host $l
  foreach ($i in 1..5) { try { Add-Content $logFile $l -ErrorAction Stop; return } catch { Start-Sleep -Milliseconds 200 } } }   # a busy log file must never stop a sync

# column lists must match functions/[[path]].js SYNC_TABLES. "Expr AS Name" is used to turn dates into text.
$tables = @(
  @{ Name = 'sales_tranx'; Key = 'SalesTranxNo'; Sql = "SELECT SalesTranxNo, ItemCode, ItemName, QtySold, CONVERT(char(10), DateSold, 23) AS DateSold, BuyerName, SaleType, CredCustName, CAST(Amount AS float) AS Amount, SoldBy, RecieptNo, Paymode, TranxType, CAST(RetailPrice AS float) AS RetailPrice, CAST(DiscountAmount AS float) AS DiscountAmount, VAT, CAST(AmountPayable AS float) AS AmountPayable FROM dbo.SalesTranx" },
  @{ Name = 'expense'; Key = 'TransactionID'; Sql = "SELECT TransactionID, CONVERT(char(10), TransactionDate, 23) AS TransactionDate, Particulars, CAST(Amount AS float) AS Amount, Category, Description, PaymentMethod, Shopname, Shopno, ActiveUser FROM dbo.Expense" },
  @{ Name = 'inventory_ledger'; Key = 'TranxID'; Sql = "SELECT TranxID, ItemCode, ItemName, TranxType, QtyRecieved, QtyIssued, StockBalance, CONVERT(char(10), [date], 23) AS LedgerDate, CONVERT(char(8), [time], 108) AS LedgerTime FROM dbo.InventoryLedger" },
  @{ Name = 'stock_mast'; Key = 'ProdCode'; Sql = "SELECT ProdCode, ProdName, ItemName, CAST(ProdQty AS float) AS ProdQty, CAST(RetailPrice AS float) AS RetailPrice, CAST(CostPrice AS float) AS CostPrice, LeastQtyReminder, ProdCat, ProdLine, Units FROM dbo.StockMast" },
  @{ Name = 'customer'; Key = 'CustomerNo'; Sql = "SELECT CustomerNo, CustomerName, CAST(CurrentBalance AS float) AS CurrentBalance, CreditLimit FROM dbo.Customer" }
)
if (-not $DryRun) {
  if (-not (Test-Path $TokenFile)) { throw "Token file not found: $TokenFile" }
  $token = (Get-Content $TokenFile -Raw).Trim()
}
$SiteUrl = $SiteUrl.TrimEnd('/')

function Send($body) {
  if ($DryRun) { return }
  $json = $body | ConvertTo-Json -Depth 6 -Compress
  for ($try = 1; $try -le 3; $try++) {
    try {
      Invoke-RestMethod -Method Post -Uri "$SiteUrl/api/sync" -Headers @{ Authorization = "Bearer $token" } -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($json)) -TimeoutSec 60 | Out-Null
      return
    } catch { if ($try -eq 3) { throw }; Start-Sleep -Seconds (5 * $try) }
  }
}
function Ask($body) {
  $json = $body | ConvertTo-Json -Compress
  Invoke-RestMethod -Method Post -Uri "$SiteUrl/api/sync" -Headers @{ Authorization = "Bearer $token" } -ContentType 'application/json; charset=utf-8' -Body $json -TimeoutSec 60
}
function ReadState($path) {
  $h = @{}
  if (Test-Path $path) { (Get-Content $path -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $h[$_.Name] = $_.Value } }
  $h
}
# Write to a temporary file first, so a crash can never leave a half-written state file.
function SaveState($path, $map) { ($map | ConvertTo-Json -Compress) | Set-Content "$path.tmp" -Encoding utf8; Move-Item "$path.tmp" $path -Force }
function TextHash($s) { [BitConverter]::ToString([Security.Cryptography.SHA1]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($s))).Replace('-', '') }
function RowHash($row, $cols) {
  $s = ($cols | ForEach-Object { [string]$row[$_] }) -join [char]31
  $sha = [Security.Cryptography.SHA1]::Create()
  [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($s))).Replace('-', '')
}

# Profit per day, the way EasyTrack's "Sales Profit" report works it out: (selling price - cost price) x quantity,
# with the cost price StockMast holds TODAY (box cost for box lines). A line with no cost price counts no profit.
function Sync-Profit {
  # The same sum as the shop's "Sales Profit" report: Amount - QtySold x TotalDiscount, where TotalDiscount is the cost saved on the line when it was sold.
  # As in that report, a line with any of the three blank is left out, and a line saved with cost 0 counts its whole amount as profit.
  $have = @{}
  $cmd = $conn.CreateCommand(); $cmd.CommandText = "SELECT name FROM sys.columns WHERE object_id = OBJECT_ID('dbo.SalesTranx')"
  $rd = $cmd.ExecuteReader(); while ($rd.Read()) { $have[([string]$rd[0]).ToLower()] = $true }; $rd.Close()
  foreach ($c in 'datesold', 'qtysold', 'amount', 'totaldiscount') { if (-not $have[$c]) { throw "column dbo.SalesTranx.$c is missing" } }
  $ok = 's.QtySold IS NOT NULL AND s.Amount IS NOT NULL AND s.TotalDiscount IS NOT NULL'
  $sql = "SELECT CONVERT(char(10), s.DateSold, 23) AS Day, " +
    "ROUND(SUM(CASE WHEN $ok THEN CAST(s.Amount AS float) ELSE 0 END), 4) AS Sales, " +
    "ROUND(SUM(CASE WHEN $ok THEN CAST(s.QtySold AS float) * CAST(s.TotalDiscount AS float) ELSE 0 END), 4) AS Cost, " +
    "CAST(0 AS float) AS Discount, " +
    "CAST(SUM(CASE WHEN $ok AND s.TotalDiscount = 0 THEN 1 ELSE 0 END) AS float) AS NoCostLines, " +
    "ROUND(SUM(CASE WHEN $ok AND s.TotalDiscount = 0 THEN CAST(s.Amount AS float) ELSE 0 END), 4) AS NoCostSales " +
    "FROM dbo.SalesTranx s WHERE s.DateSold IS NOT NULL GROUP BY CONVERT(char(10), s.DateSold, 23)"
  $cmd = $conn.CreateCommand(); $cmd.CommandText = $sql; $cmd.CommandTimeout = 60
  $dt = New-Object System.Data.DataTable; (New-Object System.Data.SqlClient.SqlDataAdapter $cmd).Fill($dt) | Out-Null
  $cols = @($dt.Columns | ForEach-Object { $_.ColumnName })
  $statePath = Join-Path $stateDir 'profit_daily.json'
  $old = ReadState $statePath
  $new = @{}; $changed = New-Object System.Collections.Generic.List[object]
  foreach ($r in $dt.Rows) {
    $k = [string]$r['Day']; $h = RowHash $r $cols; $new[$k] = $h
    if ($FullResync -or $old[$k] -ne $h) {
      $o = [ordered]@{ Day = $k }; foreach ($c in $cols) { if ($c -ne 'Day') { $v = $r[$c]; $o[$c] = if ($v -is [DBNull]) { 0 } else { [double]$v } } }
      $changed.Add($o)
    }
  }
  $gone = @($old.Keys | Where-Object { -not $new.ContainsKey($_) })
  if ($dt.Rows.Count -eq 0 -and $old.Count -gt 3 -and -not $AllowRollupDelete) {
    Log 'WARNING: EasyTrack has no sales at all. The website profit figures were KEPT; use -AllowRollupDelete if this is intended.'
    return 0
  }
  Log ("profit: {0} days, {1} changed, {2} removed" -f $dt.Rows.Count, $changed.Count, $gone.Count)
  for ($i = 0; $i -lt $changed.Count; $i += $ChunkSize) {
    Send @{ table = 'profit_daily'; rows = @($changed[$i..([Math]::Min($i + $ChunkSize, $changed.Count) - 1)]) }
  }
  for ($i = 0; $i -lt $gone.Count; $i += $ChunkSize) {
    Send @{ table = 'profit_daily'; deleteKeys = @($gone[$i..([Math]::Min($i + $ChunkSize, $gone.Count) - 1)]) }
  }
  if (-not $DryRun) { SaveState $statePath $new }
  return $dt.Rows.Count
}

function Sync-Receiving {
  $have = @{}   # older EasyTrack databases may lack some columns: those are sent empty
  $cmd = $conn.CreateCommand(); $cmd.CommandText = "SELECT name FROM sys.columns WHERE object_id = OBJECT_ID('dbo.RecieveStock')"
  $rd = $cmd.ExecuteReader(); while ($rd.Read()) { $have[([string]$rd[0]).ToLower()] = $true }; $rd.Close()
  foreach ($c in 'goodsid', 'daterecieved', 'itemname', 'qtyrecieved', 'price', 'amount') {
    if (-not $have[$c]) { throw "dbo.RecieveStock has no column '$c'" }
  }
  $opt = { param($col, $expr) if ($have[$col]) { $expr } else { 'NULL' } }
  $sql = "SELECT GoodsID AS GoodsId, CONVERT(char(10), CONVERT(date, dateRecieved, 103), 23) AS DateReceived, " +
    "$(& $opt 'invoiceno' 'invoiceno') AS InvoiceNo, $(& $opt 'suppliername' 'SupplierName') AS Supplier, $(& $opt 'prodcode' 'prodcode') AS ProdCode, ItemName, " +
    "CAST(QtyRecieved AS float) AS Qty, CAST(Price AS float) AS UnitCost, CAST(Amount AS float) AS Amount, " +
    "$(& $opt 'discountamt' 'TRY_CONVERT(float, DiscountAmt)') AS Discount, $(& $opt 'vatamt' 'TRY_CONVERT(float, vatamt)') AS Vat, " +
    "$(& $opt 'tranxtype' 'tranxtype') AS TranxType, $(& $opt 'recievedby' 'Recievedby') AS ReceivedBy FROM dbo.RecieveStock"
  $cmd = $conn.CreateCommand(); $cmd.CommandText = $sql; $cmd.CommandTimeout = 60
  $dt = New-Object System.Data.DataTable; (New-Object System.Data.SqlClient.SqlDataAdapter $cmd).Fill($dt) | Out-Null
  $cols = @($dt.Columns | ForEach-Object { $_.ColumnName })
  $statePath = Join-Path $stateDir 'receiving.json'
  $old = ReadState $statePath
  $new = @{}; $changed = New-Object System.Collections.Generic.List[object]
  foreach ($r in $dt.Rows) {
    $k = [string]$r['GoodsId']; $h = RowHash $r $cols; $new[$k] = $h
    if ($FullResync -or $old[$k] -ne $h) {
      $o = [ordered]@{}; foreach ($c in $cols) { $v = $r[$c]; if ($v -is [DBNull]) { $o[$c] = $null } elseif ($v -is [string]) { $o[$c] = $v.Trim() } else { $o[$c] = [double]$v } }
      $changed.Add($o)
    }
  }
  $gone = @($old.Keys | Where-Object { -not $new.ContainsKey($_) })
  if ($dt.Rows.Count -eq 0 -and $old.Count -gt 3 -and -not $AllowRollupDelete) {
    Log 'WARNING: EasyTrack has no receiving lines at all. The website copy was KEPT; use -AllowRollupDelete if this is intended.'
    return 0
  }
  Log ("receiving: {0} rows read, {1} changed, {2} removed" -f $dt.Rows.Count, $changed.Count, $gone.Count)
  # remember every id BEFORE sending, so a line sent by an interrupted run is still noticed if it is deleted later
  if (-not $DryRun -and $changed.Count) {
    $pending = @{}; foreach ($k in $old.Keys) { $pending[$k] = $old[$k] }; foreach ($o in $changed) { $pending[[string][int]$o.GoodsId] = '' }
    SaveState $statePath $pending
  }
  for ($i = 0; $i -lt $changed.Count; $i += $ChunkSize) {
    Send @{ table = 'receiving'; rows = @($changed[$i..([Math]::Min($i + $ChunkSize, $changed.Count) - 1)]) }
  }
  for ($i = 0; $i -lt $gone.Count; $i += $ChunkSize) {
    Send @{ table = 'receiving'; deleteKeys = @($gone[$i..([Math]::Min($i + $ChunkSize, $gone.Count) - 1)]) }
  }
  if ($FullResync -and $new.Count) { Send @{ table = 'receiving'; keepKeys = @($new.Keys | ForEach-Object { [int]$_ }) } }
  if (-not $DryRun) { SaveState $statePath $new }
  return $dt.Rows.Count
}

$conn = New-Object System.Data.SqlClient.SqlConnection $ConnectionString
try {
  $conn.Open()
  $counts = @{}
  # ---- retention cutoff: item lines older than this date are sent as daily totals only.
  # The website decides the date (Ghana = UTC). An older website without retention returns none: then nothing is compacted.
  $utc = [DateTime]::UtcNow
  $localCutoff = (New-Object DateTime($utc.Year, $utc.Month, 1)).AddMonths(-2).ToString('yyyy-MM-dd')
  if ($DryRun) { $cutoff = $localCutoff } else { $cutoff = [string](Ask @{ ask = 'cutoff' }).cutoff }
  if ($cutoff) { Log "sales detail kept from $cutoff" } else { Log 'website has no retention support yet: sales are sent in full' }
  foreach ($t in $tables) {
    $cmd = $conn.CreateCommand(); $cmd.CommandText = $t.Sql; $cmd.CommandTimeout = 60
    $dt = New-Object System.Data.DataTable; (New-Object System.Data.SqlClient.SqlDataAdapter $cmd).Fill($dt) | Out-Null
    $cols = @($dt.Columns | ForEach-Object { $_.ColumnName })
    $statePath = Join-Path $stateDir ($t.Name + '.json')
    $old = ReadState $statePath    # also read on FullResync, so removed rows are still noticed
    $isSales = ($t.Name -eq 'sales_tranx') -and $cutoff
    $new = @{}; $changed = New-Object System.Collections.Generic.List[object]
    $oldDays = @{}; $oldKeys = @{}   # sales older than the cutoff: day -> saletype -> totals, and every old line key
    foreach ($r in $dt.Rows) {
      if ($isSales -and ($r['DateSold'] -isnot [DBNull]) -and ([string]::CompareOrdinal([string]$r['DateSold'], $cutoff) -lt 0)) {
        $day = [string]$r['DateSold']; $k = [string]$r[$t.Key]; $oldKeys[$k] = $day
        $st = if ($r['SaleType'] -is [DBNull]) { 'Unknown' } else { ([string]$r['SaleType']).Trim() }
        if (-not $oldDays.ContainsKey($day)) { $oldDays[$day] = @{} }
        if (-not $oldDays[$day].ContainsKey($st)) { $oldDays[$day][$st] = @{ Amount = [decimal]0; Units = [decimal]0; Receipts = @{} } }
        $g = $oldDays[$day][$st]
        if ($r['Amount'] -isnot [DBNull]) { $g.Amount += [decimal]$r['Amount'] }
        if ($r['QtySold'] -isnot [DBNull]) { $g.Units += [decimal]$r['QtySold'] }
        $rec = if ($r['RecieptNo'] -is [DBNull]) { $k } else { ([string]$r['RecieptNo']).Trim() }
        $g.Receipts[$rec] = 1
        continue
      }
      $k = [string]$r[$t.Key]; $h = RowHash $r $cols; $new[$k] = $h
      if ($FullResync -or $old[$k] -ne $h) {
        $o = [ordered]@{}; foreach ($c in $cols) { $v = $r[$c]; if ($v -is [DBNull]) { $o[$c] = $null } elseif ($v -is [string]) { $o[$c] = $v.Trim() } elseif ($v -is [double] -or $v -is [decimal] -or $v -is [int] -or $v -is [long] -or $v -is [single]) { $o[$c] = [double]$v } else { $o[$c] = [string]$v } }
        $changed.Add($o)
      }
    }
    # a line that only moved behind the cutoff is not "gone": its day total replaces it
    $gone = @($old.Keys | Where-Object { -not $new.ContainsKey($_) -and -not $oldKeys.ContainsKey($_) })
    $counts[$t.Name] = $dt.Rows.Count

    if ($isSales) {
      # ---- daily totals go first (each day is replaced in one transaction), so nothing is ever counted twice
      $dayPath = Join-Path $stateDir 'sales_daily.json'
      $dayOld = ReadState $dayPath; $dayNew = @{}; $send = New-Object System.Collections.Generic.List[object]
      $movedByDay = @{}
      foreach ($k in $old.Keys) { if ($oldKeys.ContainsKey($k)) { $d = $oldKeys[$k]; if (-not $movedByDay.ContainsKey($d)) { $movedByDay[$d] = New-Object System.Collections.Generic.List[object] }; $movedByDay[$d].Add([int]$k) } }
      foreach ($day in ($oldDays.Keys | Sort-Object)) {
        $rows = @($oldDays[$day].Keys | Sort-Object | ForEach-Object { $g = $oldDays[$day][$_]; [ordered]@{ SaleType = $_; Amount = [double]$g.Amount; Units = [double]$g.Units; Receipts = $g.Receipts.Count } })
        $h = TextHash (($rows | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.SaleType, $_.Amount, $_.Units, $_.Receipts }) -join ';')
        $dayNew[$day] = $h
        if ($FullResync -or $dayOld[$day] -ne $h -or $movedByDay.ContainsKey($day)) {
          $keys = @(); if ($movedByDay.ContainsKey($day)) { $keys = $movedByDay[$day].ToArray() }
          $send.Add([ordered]@{ day = $day; rows = $rows; detailKeys = @($keys) })
        }
      }
      # days that were totals before but have no sales in EasyTrack any more
      $lost = @($dayOld.Keys | Where-Object { -not $oldDays.ContainsKey($_) -and [string]::CompareOrdinal($_, $cutoff) -lt 0 })
      if ($lost.Count -and -not $AllowRollupDelete -and ($dt.Rows.Count -eq 0 -or $lost.Count -gt 3)) {
        Log ("WARNING: {0} older sales days are missing from EasyTrack. Their totals were KEPT. Check the database; use -AllowRollupDelete if this is intended." -f $lost.Count)
        foreach ($d in $lost) { $dayNew[$d] = $dayOld[$d] }
      } else { foreach ($d in $lost) { $send.Add([ordered]@{ day = $d; rows = @(); detailKeys = @() }) } }
      Log ("sales totals: {0} older days, {1} to send" -f $oldDays.Count, $send.Count)
      for ($i = 0; $i -lt $send.Count; $i += 10) {
        $batch = @($send[$i..([Math]::Min($i + 10, $send.Count) - 1)])
        Send @{ table = 'sales_daily'; days = $batch }
      }
      if (-not $DryRun) { SaveState $dayPath $dayNew }
    }
    Log ("{0}: {1} rows read, {2} changed, {3} removed" -f $t.Name, $dt.Rows.Count, $changed.Count, $gone.Count)
    for ($i = 0; $i -lt $changed.Count; $i += $ChunkSize) {
      Send @{ table = $t.Name; rows = @($changed[$i..([Math]::Min($i + $ChunkSize, $changed.Count) - 1)]) }
    }
    if ($gone.Count) { Send @{ table = $t.Name; deleteKeys = $gone } }
    if (-not $DryRun) { SaveState $statePath $new }   # saved only after sending succeeded
  }
  # ---- goods received (RecieveStock). Kept in full. Its own error handling: a problem here never stops the other reports.
  try { $counts['receiving'] = Sync-Receiving }
  catch { Log ('WARNING: receiving not synced, will retry next run: ' + $_.Exception.Message) }

  # ---- profit per day. Also on its own, so a problem here never stops the other reports.
  try { $counts['profit_daily'] = Sync-Profit }
  catch { Log ('WARNING: profit not synced, will retry next run: ' + $_.Exception.Message) }

  # ---- website logins from UserProfiles. The password is hashed HERE (salted PBKDF2-SHA256); plain text is never sent or logged.
  $cmd = $conn.CreateCommand(); $cmd.CommandText = 'SELECT Username, [Password], UserGroup, UserID FROM dbo.UserProfiles'
  $ut = New-Object System.Data.DataTable; (New-Object System.Data.SqlClient.SqlDataAdapter $cmd).Fill($ut) | Out-Null
  $uPath = Join-Path $stateDir 'web_users.json'
  $uOld = @{}; if ((Test-Path $uPath) -and -not $FullResync) { (Get-Content $uPath -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $uOld[$_.Name] = $_.Value } }
  $uNew = @{}; $uSend = New-Object System.Collections.Generic.List[object]
  $b64u = { param($b) [Convert]::ToBase64String($b).TrimEnd('=').Replace('+', '-').Replace('/', '_') }
  $sha = [Security.Cryptography.SHA256]::Create()
  foreach ($r in $ut.Rows) {
    $name = ([string]$r['Username']).Trim(); $pw = [string]$r['Password']; $grp = ([string]$r['UserGroup']).Trim(); $uid = ([string]$r['UserID']).Trim().ToLower()
    if (-not $name -or -not $pw -or ($WebLoginGroups -notcontains $grp)) { continue }
    $key = $name.ToLower()
    $fp = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes("$name|$pw|$grp|$uid"))).Replace('-', '')
    $uNew[$key] = $fp
    if ($uOld[$key] -ne $fp) {
      $salt = New-Object byte[] 16; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($salt)
      $kdf = [Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 100000, [Security.Cryptography.HashAlgorithmName]::SHA256)
      $hash = $kdf.GetBytes(32); $kdf.Dispose()
      $uSend.Add([ordered]@{ username = $key; alias = $uid; display = $name; pw_hash = ('pbkdf2$100000${0}${1}' -f (& $b64u $salt), (& $b64u $hash)) })
    }
  }
  $uGone = @($uOld.Keys | Where-Object { -not $uNew.ContainsKey($_) })
  Log ("web logins: {0} allowed ({1}), {2} new/changed, {3} removed" -f $uNew.Count, ($WebLoginGroups -join ','), $uSend.Count, $uGone.Count)
  if ($uSend.Count) { $uRows = $uSend.ToArray(); Send @{ table = 'web_users'; rows = $uRows } }
  if ($uGone.Count) { Send @{ table = 'web_users'; deleteKeys = $uGone } }
  if (-not $DryRun) { ($uNew | ConvertTo-Json -Compress) | Set-Content $uPath -Encoding utf8 }

  $cmd = $conn.CreateCommand(); $cmd.CommandText = 'SELECT COUNT(*) FROM dbo.ActiveStockTaking'; $active = [int]$cmd.ExecuteScalar()
  Send @{ heartbeat = $true; meta = @{ shop_name = $ShopName; active_stocktakes = $active; row_counts = ($counts | ConvertTo-Json -Compress) } }
  Log 'sync finished OK'
} catch {
  Log ('SYNC FAILED: ' + $_.Exception.Message + ' @ line ' + $_.InvocationInfo.ScriptLineNumber); exit 1
} finally { $conn.Dispose() }
