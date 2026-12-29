BEGIN;
CREATE TABLE folder_shares (
  id uuid PRIMARY KEY,
  folder_id uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX folder_shares_folder_id ON folder_shares(folder_id);
COMMIT;
