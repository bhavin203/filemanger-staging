ALTER TABLE sessions
  ADD COLUMN refresh_hash text UNIQUE,
  ADD COLUMN refresh_expires_at timestamptz;
