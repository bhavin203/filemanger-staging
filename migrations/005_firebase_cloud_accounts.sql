BEGIN;
ALTER TABLE users
  ADD COLUMN firebase_uid text UNIQUE,
  ADD COLUMN firebase_provider text CHECK (firebase_provider IN ('apple', 'google')),
  ADD COLUMN firebase_quota_bytes bigint CHECK (firebase_quota_bytes >= 0),
  ADD CONSTRAINT users_firebase_profile CHECK (
    (firebase_uid IS NULL AND firebase_provider IS NULL AND firebase_quota_bytes IS NULL)
    OR (firebase_uid IS NOT NULL AND firebase_provider IS NOT NULL AND firebase_quota_bytes IS NOT NULL)
  );

CREATE VIEW cloud_entitlements AS
  SELECT e.user_id,e.plan_id,e.status,e.quota_bytes,e.valid_until,e.recovery_until
  FROM entitlements e JOIN users u ON u.id=e.user_id
  WHERE u.firebase_uid IS NULL
  UNION ALL
  SELECT id,'cloud','ACTIVE',firebase_quota_bytes,'infinity'::timestamptz,NULL::timestamptz
  FROM users WHERE firebase_uid IS NOT NULL;
COMMIT;
