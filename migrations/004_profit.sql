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
