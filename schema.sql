-- Read-only mirror of the EasyTrack tables the old report pages use.
-- Dates are stored as text: 'YYYY-MM-DD'. Times as 'HH:MM:SS'.
-- Only the columns the reports need are copied. No passwords, no phone numbers, no IDs.

CREATE TABLE IF NOT EXISTS sales_tranx (
  SalesTranxNo   INTEGER PRIMARY KEY,
  ItemCode       TEXT, ItemName TEXT,
  QtySold        REAL, DateSold TEXT,
  BuyerName      TEXT, SaleType TEXT, CredCustName TEXT,
  Amount         REAL, SoldBy TEXT, RecieptNo TEXT,
  Paymode        TEXT, TranxType TEXT,
  RetailPrice    REAL, DiscountAmount REAL, VAT REAL, AmountPayable REAL
);
CREATE INDEX IF NOT EXISTS ix_sales_date ON sales_tranx(DateSold);

CREATE TABLE IF NOT EXISTS expense (
  TransactionID  INTEGER PRIMARY KEY,
  TransactionDate TEXT, Particulars TEXT, Amount REAL,
  Category TEXT, Description TEXT, PaymentMethod TEXT,
  Shopname TEXT, Shopno TEXT, ActiveUser TEXT
);
CREATE INDEX IF NOT EXISTS ix_expense_date ON expense(TransactionDate);

CREATE TABLE IF NOT EXISTS inventory_ledger (
  TranxID INTEGER PRIMARY KEY,
  ItemCode TEXT, ItemName TEXT, TranxType TEXT,
  QtyRecieved REAL, QtyIssued REAL, StockBalance REAL,
  LedgerDate TEXT, LedgerTime TEXT
);
CREATE INDEX IF NOT EXISTS ix_ledger_item_date ON inventory_ledger(ItemCode, LedgerDate);

CREATE TABLE IF NOT EXISTS stock_mast (
  ProdCode TEXT PRIMARY KEY,
  ProdName TEXT, ItemName TEXT, ProdQty REAL,
  RetailPrice REAL, CostPrice REAL, LeastQtyReminder REAL,
  ProdCat TEXT, ProdLine TEXT, Units TEXT
);

CREATE TABLE IF NOT EXISTS customer (
  CustomerNo INTEGER PRIMARY KEY,
  CustomerName TEXT, CurrentBalance REAL, CreditLimit REAL
);

-- Key/value: last_sync (ISO time of last laptop push), active_stocktakes, etc.
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);

-- Website logins. Created only by tools/make-user.mjs. Never copied from EasyTrack.
CREATE TABLE IF NOT EXISTS web_users (
  username TEXT PRIMARY KEY,
  pw_hash  TEXT NOT NULL,        -- pbkdf2$iterations$salt$hash
  display  TEXT,
  active   INTEGER NOT NULL DEFAULT 1,
  source   TEXT NOT NULL DEFAULT 'manual',  -- 'easytrack' = copied (hashed) from UserProfiles by the sync script
  alias    TEXT                             -- EasyTrack UserID, also accepted as a login name
);
-- existing databases: ALTER TABLE web_users ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';
--                     ALTER TABLE web_users ADD COLUMN alias TEXT;

CREATE TABLE IF NOT EXISTS login_attempts (
  k TEXT PRIMARY KEY, n INTEGER NOT NULL, first_ts INTEGER NOT NULL
);

-- Daily totals for sales older than the retention cutoff (see migrations/002_sales_daily.sql).
CREATE TABLE IF NOT EXISTS sales_daily (
  DateSold TEXT NOT NULL, SaleType TEXT NOT NULL, Amount REAL NOT NULL, Units REAL NOT NULL, Receipts INTEGER NOT NULL,
  PRIMARY KEY (DateSold, SaleType)
);

-- Goods received (see migrations/003_receiving.sql), mirrored line by line from dbo.RecieveStock. Kept in full: no compaction.
-- Safe to run more than once. Only adds; touches no existing table.
CREATE TABLE IF NOT EXISTS receiving (
  GoodsId      INTEGER PRIMARY KEY,   -- RecieveStock.GoodsID
  DateReceived TEXT,                  -- YYYY-MM-DD
  InvoiceNo    TEXT, Supplier TEXT,
  ProdCode     TEXT, ItemName TEXT,
  Qty          REAL,
  UnitCost     REAL,                  -- RecieveStock.Price: cost per unit typed at receiving (not selling price)
  Amount       REAL,                  -- RecieveStock.Amount: stored line cost, before discount and VAT
  Discount     REAL,                  -- receipt-level discount, repeated on each line by EasyTrack
  Vat          REAL,
  TranxType    TEXT, ReceivedBy TEXT
);
CREATE INDEX IF NOT EXISTS ix_receiving_date ON receiving(DateReceived, InvoiceNo);
CREATE INDEX IF NOT EXISTS ix_receiving_item ON receiving(ProdCode, DateReceived);

-- Profit per day (see migrations/004_profit.sql).
-- Profit per day, worked out on the shop laptop (EasyTrack "Sales Profit" rule). Kept in full.
-- Safe to run more than once. Only adds; touches no existing table.
CREATE TABLE IF NOT EXISTS profit_daily (
  Day TEXT PRIMARY KEY,   -- YYYY-MM-DD
  Sales REAL,             -- quantity x selling price
  Cost REAL,              -- quantity x current cost price (lines that have one)
  Discount REAL,          -- discounts given (EasyTrack's profit report ignores these; the page shows them separately)
  NoCostLines REAL,       -- lines with no cost price
  NoCostSales REAL        -- their selling value: no profit is counted on them
);
