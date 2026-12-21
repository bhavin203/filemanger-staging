ALTER TABLE uploads
  ADD COLUMN finalization_token uuid,
  ADD COLUMN finalization_lease_until timestamptz;
