-- The day the tax registration took effect, as the agency's letter says (YYYY-MM-DD). NULL means
-- registered for as long as these books matter. Tax paid on purchases before it is not claimed,
-- and a return that spans it starts on it.
ALTER TABLE company_profile ADD COLUMN tax_registered_from TEXT;
