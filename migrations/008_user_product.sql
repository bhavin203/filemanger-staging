-- Unassigned accounts retain their existing quota.
ALTER TABLE users ADD COLUMN product text
  CHECK (product IN ('weekly', 'monthly', 'yearly'));
