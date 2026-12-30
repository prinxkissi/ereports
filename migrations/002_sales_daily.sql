-- Additive only: creates the daily rollup table. It deletes nothing.
-- Older sales detail is removed later, day by day, by the updated sync script.
CREATE TABLE IF NOT EXISTS sales_daily (
  DateSold TEXT NOT NULL,          -- 'YYYY-MM-DD'
  SaleType TEXT NOT NULL,
  Amount   REAL NOT NULL,          -- daily total for this sale type
  Units    REAL NOT NULL,          -- daily units total (the Sales page shows units)
  Receipts INTEGER NOT NULL,       -- number of receipts (the Credit Sales page counts transactions)
  PRIMARY KEY (DateSold, SaleType)
);
