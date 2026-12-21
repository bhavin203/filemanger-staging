# File Manager Cloud

A Next.js backend for Firebase sign-in, per-user storage quotas, file transfers to private Cloudflare R2, and file metadata in PostgreSQL.

## Start locally

1. Run `npm install`.
2. Copy `.env.example` to `.env.local` and configure staging PostgreSQL, R2, and the backend JWT settings. Set `FIREBASE_PROJECT_ID` for real Apple or Google login through the existing Firebase project.
3. Apply the missing SQL migrations in order through migration 006. This migration moves assigned quotas to `storage_accounts` and drops retired subscription and login tables. Back up any historical records you need before applying it to an existing database.
4. Run `npm run dev`. Use `http://localhost:3000/api/v1` as the local API base URL.

Use the [Postman testing guide](API_TESTING.md) for a complete file transfer and download. Use the [iOS handoff](IOS_DEVELOPER_HANDOFF.md) for the login, JWT refresh, and storage contracts.
