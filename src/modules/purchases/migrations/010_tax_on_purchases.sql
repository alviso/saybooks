-- Tax on purchases (purchases 1.1): the GST or VAT inside what was bought, as the supplier's tax
-- invoice or receipt prints it. A business registered for the tax claims it back on its return
-- (the salestax area), so it posts to Sales Tax Payable and the category takes the rest.
ALTER TABLE purch_transaction ADD COLUMN tax INTEGER;   -- minor units inside the row's amount; NULL = not stated, 0 = none
ALTER TABLE purch_transaction ADD COLUMN tax_from TEXT; -- who said so: review | split | B-0001 (the bill) | R-0001 (the receipt)
ALTER TABLE purch_split ADD COLUMN tax INTEGER;         -- the part's own tax, inside its amount
ALTER TABLE purch_bill ADD COLUMN tax INTEGER;          -- as the bill prints it
ALTER TABLE purch_receipt ADD COLUMN tax INTEGER;       -- as the receipt prints it
