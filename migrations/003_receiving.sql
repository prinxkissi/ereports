-- Goods received, mirrored line by line from dbo.RecieveStock. Kept in full: no compaction.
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
