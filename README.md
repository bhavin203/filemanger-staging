# File Manager Cloud upload API

This is a **single PUT upload prototype** implementing `/api/v1/uploads/init`, `/:id`, `/:id/url`, `/:id/complete`, and `/:id/abort`. The `GET /api/v1/internal/jobs/run` endpoint deletes abandoned objects and releases quota reservations when invoked by a scheduler or developer. Apple sign-in, subscription verification, multipart uploads, file listing and downloads, and production rate limiting are future milestones.

## Setup

1. Run `npm install`. Apply [001_upload_api.sql](migrations/001_upload_api.sql) followed by [002_upload_finalization.sql](migrations/002_upload_finalization.sql) to an isolated PostgreSQL database. If you already applied 001, apply only 002. The [implementation guide](File_Manager_Cloud_Backend_Implementation.md#4-neon-and-vercel-setup) explains how to run these in Neon.
2. Copy `.env.example` to `.env.local` and supply real server-only staging values. Also set `CRON_SECRET`.
3. Provision a private staging R2 bucket. Do not enable public access.
4. Run `npm run dev:seed`. It creates a test user, session, entitlement and storage account, appends a temporary public key to `.env.local`, and prints a one-hour `TEST_TOKEN`. Keep that token private. This is development-only; real authentication is not implemented.
5. Run `npm run dev` and use `/api/v1` as the base path.

Upload init requires `Authorization: Bearer <JWT>` and `Idempotency-Key: <random unique value>`. For a 12,345-byte PDF, send `{"name":"sample.pdf","parentId":null,"sizeBytes":"12345","contentType":"application/pdf"}`. PUT the exact bytes to the returned `url` with all returned `headers`, then call complete. Use `urlExpiresAt` for the signed link expiry and `expiresAt` for the upload session expiry. If the link expires, request a new one while the upload session and subscription remain active. Show the file as uploaded when complete returns `COMPLETED`.

The direct PUT URL's exact length and conditional header enforcement **must be tested against R2 and iOS URLSession before production**. If R2/client cannot enforce byte limits, use the bounded upload gateway specified in the implementation document. Cleanup waits an hour after the last URL expires, but operational reconciliation and abuse limits are still required.

## API testing

Follow the [Postman and cURL testing guide](API_TESTING.md) or import the [Postman collection](File_Manager_API.postman_collection.json). The collection covers all six local API routes and the direct PUT to R2.

## Current upload limits and iOS handoff

| Rule | Current behavior |
|---|---|
| File size | Greater than 0 and at most 5,000,000,000 bytes (decimal 5 GB). There is **no special 10 MB or 50 MB cutoff**. Only single PUT is implemented; large files have no multipart resume. |
| Account quota | Init checks `used_bytes + reserved_bytes + new size <= quota_bytes` in the database while locking the account row. The development seed gives its test user 25,000,000,000 bytes; production plans are not wired up. |
| Pending uploads | Maximum 10 per user. No production rate limiter is implemented. |
| Upload session | 24 hours. PUT URL lasts up to 15 minutes and can be renewed while the session and entitlement remain active. |
| File name | 1–255 characters; blank names, `/`, `\`, control characters, `.` and `..` are rejected. Parent must be an active folder owned by the user. |
| Content type | Required printable ASCII string, 1–200 characters. It is declared by the client; file contents are **not** inspected to prove their type. No extension allowlist, malware scan, checksum comparison, or duplicate-name policy is implemented. |
| Idempotency | `Idempotency-Key` is required, max 128 characters. Reusing a key with different metadata returns 409. |

The iOS client must first obtain an app-owned bearer JWT from a future authentication service. The current `dev:seed` token is for local testing only and must not be shipped in the app. The backend verifies its RS256 signature, issuer, audience, expiry, user ID, session ID, and active database session. It also checks the user's live entitlement before starting or renewing an upload.

The iOS sequence is: `POST /api/v1/uploads/init` with bearer token, idempotency key and metadata; upload file bytes **directly to the returned R2 URL** using `PUT` and every returned header; `POST /api/v1/uploads/{id}/complete`; then check for `COMPLETED` and store `nodeId`. Use `GET /api/v1/uploads/{id}` for status, `POST /api/v1/uploads/{id}/url` for an expired URL, and `POST /api/v1/uploads/{id}/abort` to cancel a pending upload. Keep the same idempotency key when retrying init. Upload the exact declared byte count. Keep signed URLs and JWTs out of logs.

Completion checks R2's reported object length and content type before creating a file record and moving bytes from reserved to used quota. The direct PUT's exact-length enforcement has **not** been proven against R2 and iOS URLSession, so an oversized transfer might reach R2 before completion rejects it. Do not treat this prototype as a hard network upload cap. The backend does not yet provide Apple sign-in/token issuance, subscription purchases, file listing, file download, or multipart upload APIs.
