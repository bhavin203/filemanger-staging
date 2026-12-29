# File Manager Cloud

A Next.js backend for profile-based login, per-user storage quotas, file transfers to private Cloudflare R2, and file metadata in PostgreSQL.

Login trusts the submitted provider and authid. Anyone who knows both can access the account and its files. Treat user_type as untrusted profile data.

## Start locally

1. Run `npm install`.
2. Copy `.env.example` to `.env.local` and configure staging PostgreSQL, R2, and the backend JWT settings.
3. Apply the missing SQL migrations in order through migration 011. Migration 011 adds folder sharing. Migration 010 allows plan keywords anywhere in a product ID. Migration 009 supports full store product IDs such as `com.file.yearly29`. Migration 008 adds the optional product to users without changing existing quotas. Migration 007 adds refresh credentials to sessions. Migration 006 moves assigned quotas to `storage_accounts` and drops retired subscription and login tables. Back up any historical records you need before applying it to an existing database.
4. Before switching existing accounts, populate `apple_sub` or `google_sub` on each original user row from a trusted mapping of provider subjects. Legacy UIDs and email addresses cannot establish that mapping. Unmapped users may receive a conflict or a separate empty account.
5. Run `npm run dev`. Use `http://localhost:3000/api/v1` as the local API base URL.

Use the [Postman testing guide](API_TESTING.md) for a complete file transfer and download. Use the [iOS handoff](IOS_DEVELOPER_HANDOFF.md) for the login, JWT renewal, and storage contracts.

Set the server environment variable `SHARE_BASE_URL` to your public HTTPS origin if the API receives requests on a different origin. Otherwise folder share links use the API request origin.
