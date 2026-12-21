BEGIN;

ALTER TABLE storage_accounts
  ADD COLUMN quota_bytes bigint NOT NULL DEFAULT 5000000000 CHECK (quota_bytes >= 0);

-- Preserve assigned quotas and all existing usage and ownership records.
UPDATE storage_accounts AS storage
SET quota_bytes = COALESCE(profile.firebase_quota_bytes, entitlement.quota_bytes, 5000000000)
FROM users AS profile
LEFT JOIN entitlements AS entitlement ON entitlement.user_id = profile.id
WHERE storage.user_id = profile.id;

DROP VIEW cloud_entitlements;
DROP TABLE subscription_events, store_transactions, store_original_owners, entitlements;
DROP TABLE auth_challenges, refresh_tokens;

ALTER TABLE users
  DROP CONSTRAINT users_firebase_profile,
  DROP COLUMN firebase_quota_bytes,
  DROP COLUMN app_account_token,
  DROP COLUMN apple_refresh_encrypted,
  ADD CONSTRAINT users_firebase_profile CHECK ((firebase_uid IS NULL) = (firebase_provider IS NULL));

COMMIT;
