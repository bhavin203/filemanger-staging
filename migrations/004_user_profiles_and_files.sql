BEGIN;
ALTER TABLE users
  ADD COLUMN google_sub text UNIQUE,
  ADD COLUMN email text,
  ADD COLUMN user_type text NOT NULL DEFAULT 'user',
  ADD COLUMN created_at timestamptz,
  ADD COLUMN updated_at timestamptz,
  ADD CONSTRAINT users_one_provider CHECK (apple_sub IS NULL OR google_sub IS NULL);

CREATE UNIQUE INDEX users_verified_email_unique ON users(lower(email))
  WHERE email IS NOT NULL;
CREATE INDEX nodes_owner_file_list ON nodes(user_id, id)
  WHERE kind='FILE' AND state='ACTIVE';
CREATE INDEX nodes_owner_file_name ON nodes(user_id, name)
  WHERE kind='FILE' AND state='ACTIVE';
COMMIT;
