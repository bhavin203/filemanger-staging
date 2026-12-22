# File Manager Cloud — Backend Implementation Specification

**Project:** iOS File Manager & Documents (App Store ID 1478159954)  
**Audience:** Backend developer and iOS integration developer  
**Version:** 1.0 · 18 December 2026  
**Status:** Implementation brief; no services have been provisioned and no production credentials are included.

## 1. Objective and scope

Build a private, subscription-based cloud drive for the existing iOS File Manager, which currently stores documents in its local Documents directory. Users should be able to back up or upload documents, photos, videos and archives, browse cloud folders, download files, rename/move/delete files, and access the same cloud drive from multiple signed-in devices.

Use Vercel for lightweight API/business logic, Neon PostgreSQL for metadata, and Cloudflare R2 for the actual bytes. Do not proxy ordinary file uploads/downloads through Vercel. The iOS client transfers files directly to R2 with short-lived, operation-specific signed URLs generated after server authorization.

### MVP deliverables

- Native Sign in with Apple and app-owned, revocable authenticated sessions.
- Server-side App Store subscription verification, entitlement and quota management.
- Private R2 bucket; direct resumable uploads and downloads; upload verification.
- Folder/file CRUD, paginated listing, search by filename, trash/restore, and cloud sync.
- Durable cleanup jobs, audit logs, monitoring, account deletion and data export.
- API documentation and a staging environment for iOS developer integration.

Out of scope for MVP: web UI, third-party drive connections, File Provider extension, public sharing links (optional later), end-to-end encryption, OCR and AI document processing. Do not claim end-to-end encryption until implemented and independently reviewed. iCloud integration is separate from this backend and uses Apple's document storage; never sell access to iCloud itself.

### Configurable product defaults (confirm before production)

| Setting | Proposed default |
|---|---|
| Annual subscription | 25 GB cloud quota, 25,000,000,000 bytes |
| Weekly/monthly subscription | 5 GB cloud quota, 5,000,000,000 bytes |
| Free user | Local/iCloud usage; no paid R2 uploads |
| Subscription expired/refunded | Block new uploads and modifications; allow existing file download/export/delete during disclosed recovery window |
| Recovery window | Proposed 60 days; notify users before purge, confirm policy/legal requirements |
| Trash retention | 30 days; trash consumes quota until permanently deleted |
| Max individual file | 5 GB initially; configurable, cannot exceed remaining quota |
| Multipart threshold | 32 MiB |
| Multipart part size | 16 MiB (last part can be smaller); adjust for provider limits |
| Signed PUT/part URL lifetime | 15 minutes; renew for interrupted uploads |
| Signed GET lifetime | 5 minutes; refresh for a delayed retry |
| Upload session lifetime | 24 hours; adjustable and periodically cleaned |
| Access token lifetime | 24 hours |
| Refresh token lifetime | No fixed expiry, single use with rotation and revocation |

GB means decimal GB for customer quotas; MiB means binary MiB for transfer sizes. Store all byte counts in PostgreSQL bigint; return byte counts as decimal strings to avoid JavaScript precision issues. Pricing, quotas, product IDs, retention and trial rules are configuration, not iOS hardcoded assertions.

## 2. Architecture

```mermaid
flowchart TD
  IOS[iOS File Manager] -->|Bearer access token and JSON| API[Vercel Next.js API]
  API -->|TLS, pooled SQL| DB[(Neon PostgreSQL)]
  API -->|Server credentials, metadata and signing| R2[(Private Cloudflare R2)]
  API -->|Signed transaction verification| APPLE[App Store Server API]
  APPLE -->|Signed notifications V2| API
  API -->|Short-lived authorized URLs| IOS
  IOS <-->|Direct HTTPS upload and download| R2
  JOB[Cron or durable worker] -->|Cleanup and reconciliation| DB
  JOB -->|Abort and delete| R2
```

- Backend: Next.js App Router, TypeScript, Node.js runtime on Vercel Pro.
- Data: Neon PostgreSQL, the `pg` Node.js client, and versioned SQL migrations. The runtime uses a pooled URL. Run schema changes from the SQL Editor or a direct connection. Drizzle is optional for a future migration-tooling change.
- R2: AWS SDK v3 S3-compatible client and presigner.
- Auth: Apple's identity token plus authorization code, server verification and backend-issued sessions; alternatively integrate an existing vetted identity provider if one already exists.
- API host placeholder: https://api.example.com/v1; actual domain and App Store identifiers supplied by project owner.
- Separate staging and production databases, buckets, credentials, signing keys and Apple environments. Never let preview builds receive production credentials.

## 3. Cloudflare R2 account and bucket setup

### Owner/setup instructions

1. Sign in at https://dash.cloudflare.com/ using the company's Cloudflare account.
2. Open **Storage & databases → R2 → Overview** (dashboard labels can change). Activate R2/billing if prompted.
3. Choose **Create bucket**. Example production bucket: `filemanager-cloud-prod`. Create a separate `filemanager-cloud-staging`.
4. Select **Standard** storage class because files are actively read/downloaded. Select data location/jurisdiction based on intended customer regions and contractual/privacy requirements. Location hints are not residency guarantees; use the jurisdiction option if required.
5. Create the bucket. Leave public access disabled: no public r2.dev URL, no public custom domain, no anonymous access. A private bucket is still accessible through correctly signed S3 URLs.
6. From R2 Overview, choose **Manage** next to API Tokens.
7. Choose **Create Account API token** for service-owned credentials (or the appropriate account-authorized equivalent). Name it e.g. `filemanager-prod-r2-backend`.
8. Select **Object Read & Write** permissions and **Apply to specific buckets only**. Select only the corresponding production bucket. Create a separately scoped token for staging.
9. Create the token and securely record the following values:
   - **Account ID**: Cloudflare account identifier, visible in R2 account details.
   - **Bucket Name**: exact name created above.
   - **Access Key ID**: S3 credential generated by R2.
   - **Secret Access Key**: S3 secret; store immediately because it is not shown again.
   - **S3 API endpoint**: displayed on token confirmation/R2 Overview, typically `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`.
   - **Region**: `auto` for the R2 S3 client. Use the exact endpoint displayed for the selected jurisdiction, if applicable.
10. Put the credentials directly into Vercel project's encrypted environment-variable settings, separately for each environment. Do not send them in email/chat, commit them, or include them in an iOS build.
11. Configure lifecycle rules to abort incomplete multipart uploads after an agreed period; Cloudflare's default is 7 days. Our backend must also abort sessions it expires. Do not configure automatic deletion of the entire bucket or all user files.
12. No browser CORS is needed for native URLSession. For future web file manager, configure bucket CORS for the exact approved web origins, GET/HEAD/PUT, required signed headers, and exposed ETag. Never set a public bucket merely to fix CORS.
13. Set R2 usage alerts/budget monitoring, document rotation/revocation procedure, and restrict dashboard access with MFA.

### Environment variable values from R2

```dotenv
R2_ACCOUNT_ID=<cloudflare-account-id>
R2_BUCKET=<private-bucket-name>
R2_ENDPOINT=https://<cloudflare-account-id>.r2.cloudflarestorage.com
R2_ACCESS_KEY_ID=<generated-s3-access-key>
R2_SECRET_ACCESS_KEY=<generated-s3-secret-key>
R2_REGION=auto
```

Use the S3 Access Key ID and Secret Access Key, not a general Cloudflare account API bearer token. The bucket name and endpoint are not authentication secrets, but the Secret Access Key is. The iOS client receives only temporary URLs and required request headers.

### Smoke test after provisioning

Use the staging credentials in an authorized developer environment. Test a small non-sensitive test file through the AWS SDK or AWS CLI using the exact R2 endpoint and region auto. Verify PutObject, HeadObject (size), GetObject, DeleteObject, and denied access to an unrelated bucket. Confirm unsigned access is denied. Do not grant bucket-list/admin permissions merely to support a smoke test. Delete test objects afterward.

Official setup: https://developers.cloudflare.com/r2/get-started/s3/  
Token permissions: https://developers.cloudflare.com/r2/api/tokens/  
Bucket creation: https://developers.cloudflare.com/r2/buckets/create-buckets/  
Data residency: https://developers.cloudflare.com/r2/reference/data-location/

## 4. Neon and Vercel setup

1. Create a company-owned Vercel project. Use a commercial plan such as Pro.
2. Create Next.js TypeScript repository, select current supported Node.js LTS, commit lockfile, enable type checking and tests.
3. From Vercel → Marketplace, install **Neon** into the Vercel project (or connect the existing company Neon project).
4. Create production database and isolated staging database/branch. Keep production personal data out of developer previews; use synthetic fixtures.
5. Configure `DATABASE_URL` (runtime pooled connection), and `DATABASE_URL_DIRECT` if direct migration URL needed. Use TLS. Use a least-privilege application DB role distinct from migrations/admin.
6. Run reviewed Drizzle migrations in CI/CD with a controlled migration job; no schema creation on request. Set query timeouts, indexes and database recovery settings appropriate for user metadata.
7. Deploy staging, configure domain/TLS, test with R2 staging and Apple's sandbox; then deploy production with production environment variables.
8. Configure Vercel Cron or a durable scheduled job runner. Ensure jobs are resumable, batched, independently authenticated, idempotent and observable. Do not rely on in-memory queues/timers after a request has ended.
9. Configure alerts for storage growth, failed database operations, webhook errors and job backlogs. Set cost limits where available.

### Suggested packages

```bash
npm install @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
npm install @neondatabase/serverless drizzle-orm zod jose
npm install @apple/app-store-server-library
npm install -D drizzle-kit typescript vitest
```

Verify current stable versions and Node.js runtime compatibility. Use Neon transaction-capable Pool/Client driver (or a compatible pooled Postgres driver) for interactive transactions/row locking. Do not use independent stateless queries when a single atomic quota transaction is required.

### Server-only environment settings

```dotenv
DATABASE_URL=<neon-pooled-connection>
DATABASE_URL_DIRECT=<neon-direct-migration-connection>
API_BASE_URL=https://api.example.com
APP_ENV=staging
R2_ACCOUNT_ID=<account-id>
R2_BUCKET=<staging-bucket>
R2_ENDPOINT=<r2-s3-endpoint>
R2_ACCESS_KEY_ID=<secret>
R2_SECRET_ACCESS_KEY=<secret>
R2_REGION=auto
AUTH_JWT_ISSUER=https://api.example.com
AUTH_JWT_AUDIENCE=filemanager-api
AUTH_SIGNING_PRIVATE_KEY=<server-only-private-key-or-secret-manager-reference>
AUTH_SIGNING_KEY_ID=<key-id>
AUTH_SESSION_PEPPER=<random-server-only-secret>
APPLE_TEAM_ID=<team-id>
APPLE_BUNDLE_ID=<real-ios-bundle-id>
APPLE_SIGNIN_KEY_ID=<sign-in-key-id>
APPLE_SIGNIN_PRIVATE_KEY=<sign-in-with-apple-private-key>
APPLE_SERVICE_ID=<web-service-id-if-used>
APPLE_APP_STORE_APP_ID=1478159954
APPLE_IAP_ISSUER_ID=<app-store-connect-issuer-id>
APPLE_IAP_KEY_ID=<in-app-purchase-api-key-id>
APPLE_IAP_PRIVATE_KEY=<in-app-purchase-private-key>
APPLE_STORE_ENV=Sandbox
CRON_SECRET=<long-random-server-only-secret>
```

Sign in with Apple private key and App Store Server API key are separate credentials. Use a secret manager or protected Vercel environment variables; never use NEXT_PUBLIC_ for secrets. Manage PEM newline formatting correctly, restrict access, rotate keys and support verification with current/previous JWT public keys during rotation. Keep example .env files placeholder-only; gitignore local secrets.

## 5. Security and authenticated API headers

### Mandatory design

The developer must not embed a permanent shared API password, R2 secret or HMAC signing secret in the iOS app. Even if disguised, an attacker can recover a static secret from the app or a compromised device. It also does not establish who owns a file.

Use HTTPS/TLS and an authenticated **per-user bearer access token** issued after sign-in. Token verification, expiry, session revocation and ownership checks are mandatory for each protected endpoint.

Example:

```http
POST /v1/uploads/init HTTP/1.1
Host: api.example.com
Authorization: Bearer <short-lived-backend-access-token>
Content-Type: application/json
Accept: application/json
X-Request-ID: <unique-random-uuid>
Idempotency-Key: <unique-random-uuid-for-this-logical-operation>
X-App-Version: 1.0.0
X-Platform: ios
```

- Authorization is the actual secure header. Request ID, app version and platform are telemetry only and not proof of identity.
- Idempotency-Key required for non-idempotent mutations, especially upload creation/completion and quota-affecting requests; reuse same key for retry of same request, reject same key with a different payload.
- Validate bearer signature using allowlisted algorithm and key ID, issuer, audience, expiry, subject and session ID; look up unrevoked session/active account (or use an explicitly bounded revocation cache). Reject wrong environments and malformed tokens. Check live subscription entitlement separately from JWT claims.
- Backend never trusts request body userId, storage quota, isPremium, file path, R2 key or subscription price/plan. Resolve user from verified token.
- Scope every query and object operation to authenticated owner; validate parent, destination, target and referenced versions independently.
- Error responses must not expose SQL, credentials, internal file paths or signed URLs.
- No raw bearer/refresh tokens or presigned URL query strings in logs, Crashlytics, Mixpanel or GA. Do not send filenames/documents to analytics either.
- Apply per-IP, per-user and per-session rate limits with shared/durable state (not a function's in-memory counter); stricter login/upload URL issuance quotas and outstanding upload limits.
- Set Cache-Control: no-store for authentication, signed URL, sensitive metadata and account responses; never publicly cache user data.
- Use safe filename validation (Unicode supported; reject control characters, path separators, dot traversal, empty names; enforce length and folder depth). Use generated object keys, not raw filenames. Sanitize download Content-Disposition values.
- Use parameterized SQL, schema validation (Zod), request size caps, and protect state-changing browser requests with CSRF defenses when adding cookie-based web login.

### Native Apple login and session flow

1. iOS requests `POST /v1/auth/challenge` (throttled). Backend generates cryptographically random nonce, stores hashed value, expiry and one-use status.
2. iOS invokes AuthenticationServices / Sign in with Apple using the properly SHA-256 encoded nonce expected in the Apple token. Send identityToken, authorizationCode and challengeId to the backend over TLS.
3. Backend validates the Apple identity token's signature from Apple's official JWKS, expected issuer and audience (real app identifier), expiry, nonce and stable subject. Validate/exchange the authorization code with Apple's official token endpoint; reject replay and consume challenge atomically. Store necessary Apple refresh token encrypted at rest for account revocation, never send it back to iOS. Use stable Apple subject + provider as identity, never the user's email as identity.
4. On success find/create internal user and stable random UUID used for appAccountToken. Handle Apple private relay email and absent name on later logins; do not require email.
5. Issue a signed access JWT (24 hours) containing user UUID as sub, sid, iss, aud, iat, exp, jti. Issue an opaque cryptographically random refresh token with no fixed expiry. Store only a SHA-256 hash of the refresh token, not its plaintext; keep session and token family.
6. iOS stores access/refresh credentials in Keychain, not UserDefaults; refresh on expiry.
7. Refresh endpoint atomically invalidates old refresh token and issues new one; use one refresh at a time on client; detect reuse and revoke affected session family. Logout revokes session. Account deletion revokes all sessions.
8. Existing local-only users do not need to create an account to access their current local files. Ask sign-in only when they choose cloud features.

### Optional stronger client authenticity (recommended before broad rollout)

Add Apple App Attest for native iOS abuse resistance when available. This supplements, not replaces, bearer authentication. Use server-generated one-use challenges and verify attestation/registered public key; bind assertions to HTTP method, path, request body hash and challenge, and check counters/replay. App Attest capability and fallback risk policy must be tested on real devices; no universal permanent client secret. Apply especially to upload-init, refresh and purchase-claim abuse-risk endpoints.

Official Apple identity verification: https://developer.apple.com/documentation/signinwithapple/verifying-a-user  
App Attest: https://developer.apple.com/documentation/devicecheck/validating-apps-that-connect-to-your-server

## 6. Database schema (Drizzle migrations)

Use UUID primary keys, timestamptz UTC, bigint byte fields, and foreign keys. Suggested schema below is a model, not executable migration; developer must implement migrations, indexes and constraints.

| Table | Fields / constraints |
|---|---|
| users | id UUID PK, apple_sub unique, app_account_token UUID unique, email nullable, created_at, status, deleted_at nullable |
| sessions | id UUID PK, user_id FK, created_at, expires_at, revoked_at, last_seen_at, token_family |
| refresh_tokens | id PK, session_id FK, token_hash unique, expires_at, rotated_at, revoked_at, previous_token_id nullable |
| auth_challenges | id PK, nonce_hash, expires_at, consumed_at |
| entitlements | user_id PK, plan_id, status, quota_bytes, valid_until, grace_until nullable, recovery_until nullable, updated_at |
| store_transactions | environment, transaction_id, original_transaction_id, app_account_token nullable, owner_user_id, product_id, expires_at, revocation_at, signed_at, verified_at; unique (environment, transaction_id) |
| store_original_owners | environment, original_transaction_id, user_id, unique original transaction per environment; prevents two cloud accounts from claiming same purchase |
| subscription_events | environment, notification_uuid unique per environment, event_type, signed_payload protected/minimized, processed_at, status, retry_count |
| storage_accounts | user_id PK, used_bytes bigint, reserved_bytes bigint, change_seq bigint; CHECK counters >= 0 |
| nodes | id UUID PK, user_id FK, parent_id nullable, kind FILE/FOLDER, name, normalized_name, current_version_id nullable, revision bigint, state ACTIVE/TRASHED/DELETING, created_at, updated_at, deleted_at |
| file_versions | id UUID PK, file_id FK, user_id FK, object_key unique, size_bytes, content_type, etag, checksum nullable, state, created_at |
| uploads | id UUID PK, user_id, file_id nullable, parent_id, original_name, object_key unique, expected_bytes, content_type, kind SINGLE/MULTIPART, r2_upload_id nullable, state, expected_revision nullable, expires_at, reserved_bytes, idempotency_key, timestamps |
| upload_parts | upload_id, part_number, expected_bytes, optional etag/state; UNIQUE (upload_id, part_number) |
| changes | user_id, seq, node_id, operation, revision, metadata/tombstone, created_at; PK (user_id, seq) |
| idempotency | user_id, endpoint, key, request_hash, outcome, expiry; unique (user_id, endpoint, key) |
| jobs | id, type, payload reference, unique dedupe key, status, attempt_count, run_after, lease_until, last_error redacted |
| security_events | user_id nullable, session_id nullable, event_type, request_id, timestamp; no secrets/file contents |

### Important constraints

- A single root per user or explicit NULL root parent. Use composite owner-scoped foreign keys or equivalent transactional validation so parent and file ownership cannot mismatch.
- Unique live sibling names per user/folder (fix NULL-root semantics via a dedicated root node or NULLS NOT DISTINCT / expression index); trash collisions resolve explicitly on restore.
- Index nodes by (user_id, parent_id, state, id); search by normalized_name (optional trigram); changes by (user_id, seq), uploads by (state, expires_at), jobs by (status, run_after).
- Do not recursively update object keys when a folder is moved. Object key: `users/<user-uuid>/objects/<random-version-uuid>`; immutable version keys, unrelated to human-readable paths.
- Use PostgreSQL transactional row locks on storage_accounts and relevant nodes for concurrent usage, quota and revisions. Atomic counters and transactional changes feed; never compute quota using client claims or frequent full R2 bucket listings.
- For bigint read/write, validate strings and convert using BigInt safely; bound JSON responses (and convert BigInt to strings).

## 7. App Store subscriptions / entitlement verification

Use StoreKit 2 in iOS and Apple's official App Store Server Library and API on Vercel.

### Setup and flow

1. In App Store Connect configure the real weekly, monthly and yearly product IDs/levels. Confirm quota mapping, trial benefits, restore behavior and treatment of existing users. Store product ID mapping server-side; do not trust displayed price or plan from the app.
2. In App Store Connect generate an **In-App Purchase** API key with the required permissions. Securely record issuer ID, key ID and downloaded private key. Configure Apple's server notification V2 URLs in App Store Connect, separate sandbox and production.
3. Set up backend verifier with Apple's trusted root certificates, correct bundle ID, numeric App Store app ID in production and correct environment; use official library verification methods. Handle certificate validation per library documentation.
4. Authenticated `GET /v1/me/entitlement` returns stable appAccountToken UUID for purchase association.
5. In iOS, pass appAccountToken with StoreKit's purchase option for newly initiated purchases. Send signed StoreKit transaction JWS to `POST /v1/subscriptions/verify` on purchase/restore; backend cryptographically validates it and checks actual subscription status from Apple where appropriate.
6. Validate product ID allowlist, bundle, environment, transaction ID, original transaction, expiration, revocation/refund and account token ownership. Record original transaction ownership uniquely. A signed transaction or originalTransactionId alone is not proof of current account ownership; never allow arbitrary reassociation. Existing/legacy purchases without appAccountToken require a separately reviewed authenticated restore/claim flow; prevent duplicate cloud entitlements and provide support if linked to a different account.
7. Update entitlements based on verified active period, grace period policy, upgrades, downgrades, cancellations, expiry, refunds and revocation. Cancellation of auto-renewal does not invalidate the already-paid period.
8. Apple posts `signedPayload` to `POST /v1/webhooks/apple`. This route does not use a customer bearer token: verify outer JWS and nested signed transaction/renewal data according to Apple's docs. Deduplicate notification UUID plus environment; durably write verified event before success response; process/update idempotently. Handle out-of-order events by reconciling current state from authoritative transaction/status information, not blind last-arrival wins.
9. Periodically reconcile missed notifications and stale subscriptions against Apple. Handle upstream failure without inventing an entitlement; short, bounded last-known-state policy for valid paid users; log and retry.
10. Account downgrade above quota: deny new bytes, allow downloads/export/delete; never automatically erase files immediately. Expiry starts disclosed recovery period; warn before any purge. Grandfather benefits already purchased as appropriate. Define Family Sharing policy explicitly before launch.

Note: App Store keys, Apple identity keys and backend access-token signing keys are independent. Never hardcode any of them into iOS.

Apple references:
- https://developer.apple.com/documentation/appstoreserverapi
- https://developer.apple.com/documentation/appstoreservernotifications/receiving-app-store-server-notifications
- https://github.com/apple/app-store-server-library-node
- https://developer.apple.com/documentation/appstoreserverapi/set-app-account-token

## 8. REST API contracts

Base URL: `https://api.example.com/v1`. JSON except direct R2 binary transfer. All endpoints authenticate with backend bearer token unless explicitly marked. Validate all input and enforce ownership; use integer decimal strings for bytes; integer Unix timestamps in seconds and empty strings for null response fields; bounded page sizes (default 50, max 100). Use cursor-based rather than offset pagination.

### Routing

| Method | Path | Purpose |
|---|---|---|
| POST | /auth/challenge | Public, rate-limited login challenge |
| POST | /auth/apple | Public, rate-limited Apple signin/token exchange |
| POST | /auth/refresh | Refresh token required, rotate session credentials |
| POST | /auth/logout | Revoke current session |
| GET | /me | User profile |
| GET | /me/entitlement | Verified plan/status, appAccountToken |
| GET | /storage/usage | Quota, used/reserved/available bytes |
| POST | /subscriptions/verify | Verify signed StoreKit transaction and reconcile |
| POST | /webhooks/apple | Apple JWS authenticated notification, deduped |
| GET | /nodes?parentId=&cursor=&limit= | List immediate children |
| GET | /nodes/:id | Metadata |
| GET | /search?q=&cursor=&limit= | Owner-scoped name search |
| POST | /folders | Create folder |
| PATCH | /nodes/:id | Rename/move; require expectedRevision |
| DELETE | /nodes/:id | Move to trash; require expectedRevision |
| GET | /trash?cursor=&limit= | List trash |
| POST | /trash/:id/restore | Restore with collision policy |
| DELETE | /trash/:id | Schedule permanent delete |
| POST | /uploads/init | Validate entitlement, reserve bytes, initiate transfer |
| GET | /uploads/:id | Status, resume information |
| POST | /uploads/:id/url | Renew single PUT URL if valid |
| POST | /uploads/:id/part-urls | Generate requested multipart part URLs |
| POST | /uploads/:id/complete | Confirm and verify upload, commit metadata |
| POST | /uploads/:id/abort | Cancel and schedule cleanup |
| POST | /files/:id/download-url | Return short-lived GET URL |
| GET | /sync?cursor=&limit= | Ordered per-user change feed |
| POST | /sync/bootstrap | Start consistent bootstrap/resync |
| GET | /sync/bootstrap/:id?cursor= | Fetch bounded bootstrap pages |
| DELETE | /me | Reauthenticate, initiate permanent account deletion |
| GET | /me/deletion | Authenticated deletion status during pending deletion if supported |
| GET | /health | Public non-sensitive liveness |
| GET | /internal/jobs/run | Server-only scheduled invocation, CRON_SECRET |
| GET | /internal/reconcile | Server-only scheduled invocation, CRON_SECRET |

No upload endpoint accepts file bytes. R2 direct PUT/GET are the separate binary APIs.

### Common error envelope

```json
{
  "error": {
    "code": "QUOTA_EXCEEDED",
    "message": "Your cloud storage is full.",
    "requestId": "request-uuid",
    "details": { "remainingBytes": "1000000" }
  }
}
```

HTTP codes: 400 invalid input, 401 auth, 403 subscription or forbidden action, 404 inaccessible/missing item, 409 duplicate name/revision conflict/idempotency conflict, 410 expired upload or sync cursor, 413 file exceeds configured size, 429 rate limited (Retry-After), 502/503 retryable upstream or transient issue. Return 404 for cross-tenant object lookups to reduce enumeration. No internal errors in response.

### Example: entitlement and storage usage

```json
{
  "plan": "yearly",
  "status": "active",
  "appAccountToken": "stable-user-uuid",
  "validUntil": "2027-12-18T12:00:00Z",
  "quotaBytes": "25000000000",
  "usedBytes": "4800000000",
  "reservedBytes": "100000000",
  "availableBytes": "20100000000",
  "uploadAllowed": true,
  "downloadAllowed": true
}
```

Usage calculation = max(0, quota - used - reserved). Free and expired users may access appropriate recovery operations, not new uploads. Enforce on the server; client uses this response to display status.

### Example: upload init

Request with bearer and Idempotency-Key:

```json
{
  "parentId": null,
  "name": "Invoice.pdf",
  "sizeBytes": "123456",
  "contentType": "application/pdf",
  "replaceFileId": null,
  "expectedRevision": null
}
```

Response for single PUT:

```json
{
  "uploadId": "upload-uuid",
  "fileId": "file-uuid",
  "strategy": "single",
  "status": "pending",
  "uploadUrl": "https://<private-r2-s3-endpoint>/<signed-object-url>",
  "method": "PUT",
  "requiredHeaders": {
    "Content-Type": "application/pdf",
    "If-None-Match": "*",
    "Content-Length": "123456"
  },
  "urlExpiresAt": 1797596100,
  "sessionExpiresAt": 1797681600
}
```

Illustrative expiry timestamps; actual server generates them. For multipart init return uploadId, partSizeBytes, partCount, session expiry and strategy; call part-urls for batches of part numbers. Required headers must exactly match signed request; test URLSession/provider behavior as described below.

### Example: direct upload and complete

iOS uses URLSession upload task from local file URL to uploadUrl (PUT) with the exact returned required headers. Do not send the Vercel bearer token, cookies or R2 credentials to R2. Do not log the URL. Wait for successful HTTP status; on network uncertainty ask backend status/retry. If key already exists with correct object, completion can still succeed after server verification.

Single complete:

```json
{ "uploadId": "upload-uuid" }
```

Multipart complete:

```json
{
  "parts": [
    { "partNumber": 1, "etag": "<etag-returned-by-r2>" },
    { "partNumber": 2, "etag": "<etag-returned-by-r2>" }
  ]
}
```

### Example: download

`POST /v1/files/:id/download-url` with bearer; optional requested version ID is allowed only if owned and retained.

```json
{
  "downloadUrl": "https://<private-r2-s3-endpoint>/<signed-object-url>",
  "method": "GET",
  "name": "Invoice.pdf",
  "sizeBytes": "123456",
  "expiresAt": 1797595500
}
```

Backend verifies authorizations; expired signed URL requires another authenticated request. Support Range downloads where storage/client permits. Download endpoint returns JSON, not redirect to untrusted destinations.

### Example: folder creation / file modification

```json
{ "parentId": null, "name": "Invoices" }
```

PATCH node:

```json
{ "name": "Invoice 2026.pdf", "parentId": "folder-uuid", "expectedRevision": "7" }
```

Require explicit optimistic concurrency revision for moves/renames/deletes and replacements; return 409 with current revision on conflict. Reject moving folder into its descendants. For large recursive trash operations, use durable job and consistent subtree state; never expose partly processed descendants through normal listing.

## 9. R2 server integration and upload safety

### SDK setup (illustrative code; server-only)

```ts
import "server-only";
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const s3 = new S3Client({
  region: "auto",
  endpoint: process.env.R2_ENDPOINT!,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID!,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
  },
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
});
const Bucket = process.env.R2_BUCKET!;

// Only call after user authentication, entitlement/quota transaction,
// generated object key and upload session creation. Never accept Key from iOS.
export async function signUpload(
  key: string, contentType: string, bytes: number
) {
  const cmd = new PutObjectCommand({
    Bucket, Key: key, ContentType: contentType,
    ContentLength: bytes, IfNoneMatch: "*",
  });
  return getSignedUrl(s3, cmd, {
    expiresIn: 900,
    signableHeaders: new Set(["content-type", "content-length", "if-none-match"]),
  });
}

export async function signDownload(key: string) {
  return getSignedUrl(s3, new GetObjectCommand({ Bucket, Key: key }), {
    expiresIn: 300,
  });
}
```

This is a skeleton, not a complete security middleware or tested SDK implementation. Validate inputs and configuration before use. Integration-test that X-Amz-SignedHeaders really includes required headers, that altered size/content-type/conditional headers are rejected on R2, and that URLSession sends the expected wire Content-Length. If client/provider cannot reliably enforce exact byte length for direct signed PUT/parts, do not promise a hard transport cap from the URL alone; see quota section. R2 conditional writes with If-None-Match:* prevent overwrite/replay of an already-created object when signed/enforced.

Do not use public buckets or public CDN URL for private files. R2 presigned URLs expire but are bearer capabilities until expiry; no per-URL immediate revocation. Keep TTL short and use unique immutable keys. Never issue long-lived signed URLs.

### Single upload transaction/state machine

1. Authenticate user, check active entitlement, validate filename, allowed size, target parent ownership, replacement revision; reject empty/invalid policy inputs. Use server-generated random IDs and object key.
2. In one database transaction lock storage account row; check user quota, pending session count and entitlement; atomically reserve expected byte count and insert upload record, idempotency record and expiry. For replacement reserve new object full size while old version still exists; prevent silent overwrites.
3. After commit sign PUT for the specific immutable key. If signing fails release reservation safely or leave recoverable session and let retry/cleanup handle it. Create idempotent status for client.
4. iOS uploads directly to R2. Incomplete upload may be retried using same session; do not create new keys on network retries. A successful PUT must not be treated as committed until backend verifies.
5. Complete: transition session to FINALIZING with an exclusive worker/lease. Call HeadObject using server credentials; verify exact key, declared length, expected content-type metadata where applicable, acceptable integrity/checksum behavior, and upload state. ETag is opaque; multipart ETags are not a whole-file MD5. Do not trust client's ETag/file size or content-type as proof of actual data type or scanned safety.
6. In one DB transaction lock account and node; verify still owned/allowed, reservation intact and expected revision; recheck entitlement and actual byte cost. Create file/version or update current version, transfer reserved bytes to used bytes, create per-user change and mark upload COMPLETED. Store idempotent result.
7. On invalid size/metadata, expired session, stale revision or failed entitlement, never publish node. Abort, mark cleanup pending, and schedule object deletion. Keep reserved usage until verified cleanup or controlled reconciliation. Do not remove quota immediately while bytes may still exist.
8. If R2 succeeds but DB fails, object remains pending and completion is safely retried; avoid duplicate nodes/charges. If completion transaction succeeded but response lost return previously committed result.

### Strict quota enforcement and abuse control

The client-declared file size is untrusted. A presigned URL without an enforceable signed length can permit oversized transfer before server verification. Enforce signed exact Content-Length (including each multipart part) only after passing mismatch and wire tests; reserve quota beforehand; verify resulting bytes afterward. If enforcement cannot be established reliably for chosen client and provider, use a **bounded streaming Cloudflare Worker upload gateway** for that path to enforce maximum bytes and prevent quota bypass, while keeping Vercel out of binary traffic. Review worker setup separately; do not buffer multi-GB files in memory. This is a launch-security requirement if strict ingestion caps are promised.

Limit signed URL issuance, pending sessions, upload attempts, per-user bytes over time and concurrent files. Abandoned sessions and orphan data are storage costs. Cleanup jobs must account for outstanding valid signed URLs: prevent further renewals, abort multipart uploads, keep or reconcile reservations, and for single PUT defer final cleanup/verification until all issued URL lifetimes and in-flight writes can no longer recreate the object. Run repeated orphan reconciliation to handle ambiguous or delayed writes. Never reuse a key after abort/expiry.

### Multipart upload (large files)

- Use CreateMultipartUpload server-side; assign upload ID and expected part sizes. Each part has fixed size except last; enforce R2 minimum 5 MiB except last, and max 10,000 parts. Set modest concurrency (e.g. 3).
- Generate brief presigned UploadPart PUT URLs for allowed part numbers only with bound upload ID and length where supported/verified. Renew when session is valid and owner/entitlement permit.
- iOS split file into disk-backed chunks, persist completed part numbers/ETags and URLs' expiry; do not load full file into RAM. Prefer background URLSession and file-backed requests; renew URLs through backend when necessary.
- Server gets authoritative ListParts prior to CompleteMultipartUpload, checks all parts, expected lengths/total and ETags against planned session (do not trust client list). Prevent completion races; complete only allowed session with unique immutable key and conditional create where applicable. Then HeadObject and transactional finalize as above.
- Handle ambiguous completion (network timeout after provider may have committed): head/check result, reconcile session, and retry safely. AbortMultipartUpload when cancelled; cleanup residual object if completed but not published. Lifecycle expiry is a safety net, not a substitute for backend cleanup.

R2 references:
- https://developers.cloudflare.com/r2/api/s3/presigned-urls/
- https://developers.cloudflare.com/r2/objects/upload-objects/
- https://developers.cloudflare.com/r2/api/s3/conditional-operations/
- https://developers.cloudflare.com/r2/platform/limits/

## 10. Cloud synchronization and iOS client behavior

Cloud storage and local Documents directory are separate locations; upload is explicit. Never delete the existing local file merely because the upload was started. Verify the confirmed remote record and successful transfer before offering to remove local offline copy. Backups should not propagate a local accidental deletion unless user explicitly selected two-way sync semantics.

For MVP implement two-way changes to the cloud location with a bounded offline queue, and an opt-in backup mode with clear deletion semantics.

### Change feed

- Every committed file/folder create, rename, move, replace, trash, restore and purge updates revision and writes a change/tombstone inside the same DB transaction.
- Allocate per-user monotonic change sequence while holding the same per-user serialization row lock, so committed changes cannot appear late behind a previously delivered cursor.
- Cursor is opaque, tied to user and environment, contains last delivered sequence. Return changes ordered ascending with nextCursor and hasMore; never advance cursor before processing an acknowledged page locally.
- Bootstrap: create consistent high-water sequence and materialized snapshot/pagination strategy with an expiring snapshot ID (or equivalent consistent approach). Apply change pages after high-water sequence; merge by stable node ID + revision. If snapshot/cursor expires, return 410 and require re-bootstrap. Retain tombstones/change feed for a configured window (e.g. 90 days); no permanent missing/deleted data due to expired cursor.
- Background sync is best effort, not real-time guaranteed on iOS. Trigger on launch, foreground, completed mutations and supported background scheduling. Handle airplane mode/retries. Preserve local offline copy during conflicts.
- Conflicting revision: return 409; client refreshes and prompts user or creates explicit conflict copy. No silent last-writer-wins for file data, particularly offline edits.
- Cache only on-demand cloud files in an appropriate app-managed directory, with user-controlled offline pinning and eviction. No unintended iCloud/device-backup duplication for disposable remote cache; respect iOS backup/data protection policies.

Example response:

```json
{
  "changes": [
    { "seq": "102", "nodeId": "file-uuid", "operation": "UPSERT", "revision": "8", "node": { "name": "Invoice.pdf", "parentId": "" } },
    { "seq": "103", "nodeId": "old-file-uuid", "operation": "TRASH", "revision": "3" }
  ],
  "nextCursor": "<opaque-cursor>",
  "hasMore": false
}
```

### Native integration contract

- API requests use bearer header; R2 requests use only signed URL + required signed headers.
- URLSession background transfers from file URLs, progress reporting, persisted session IDs, pause/cancel/retry; map upload chunk progress and finalization states.
- Local-only users can retain old Documents directory behavior. Signed-in cloud users see explicit storage usage, upload errors and plan status. Never upload existing local files automatically without opt-in.
- Show read-only recovery state after expiry; download/export existing cloud data and delete files while allowed; keep local files independent.
- Persist server revisions, last cursor and cached metadata using SQLite/Core Data. Avoid logging sensitive data or URLs.

## 11. Deletion, privacy, and reliability

- Soft delete: mark trashed and record original parent; descendants not visible in active view. Trash consumes quota until purge. Restore only within retention period with parent/name collision resolution.
- Permanent purge: mark DELETING, write durable job and block new signed GETs. Delete R2 objects (and multipart sessions) idempotently; verify/reconcile deletion and then release used bytes and finalize tombstone. Already-issued signed URLs may remain usable until expiration unless object is removed.
- Subscription expiry: block new writes, allow recovery reads/delete during disclosed period; notify before irreversible purge. Reactivating before purge restores access as allowed by current quota; do not restore deleted bytes by inventing metadata.
- Account deletion: provide in-app account deletion, require recent authentication, confirm irreversible action; revoke sessions, stop uploads, cancel pending jobs, queue deletion of R2 objects and DB PII, revoke Apple sign-in token per Apple requirements, retain only necessary legally required transaction/audit records with documented retention. Explain subscription management separately; deleting account does not necessarily cancel Apple subscription.
- Define export procedure to allow user to download files before deletion/expiry; for large export use own manifest and paginated short-lived URLs rather than server-generated huge ZIP on Vercel. Confirm actual privacy policy/retention and subprocessors with business owner before launch.
- HTTPS in transit, provider-managed encryption at rest; iOS file protection/Keychain for local secrets. Service role access is not end-to-end encryption; limit admin access and audit access. If implementing a private vault later, use independently reviewed client-side encryption and key recovery design.
- Do not automatically unpack potentially malicious archives or render untrusted HTML in privileged browser context. If sharing is added, use authenticated/redactable links, safe attachments, abuse reports, scanning/moderation policy and rate limits. Do not build public user content exposure in MVP.
- Back up Neon metadata and test restore; R2 durability is not independent backup. Decide disaster recovery for R2 files (retention/versioning/independent backup) with owner; don't promise complete recovery from provider/account loss without tested policy.
- Keep metadata and object deletions consistent via durable outbox/jobs, idempotency and periodic reconciliation. Account for partial failures across DB/R2 (no cross-service atomic transaction).

## 12. Suggested repository organization

```text
filemanager-cloud/
  app/api/v1/auth/...
  app/api/v1/me/...
  app/api/v1/subscriptions/...
  app/api/v1/webhooks/apple/route.ts
  app/api/v1/nodes/...
  app/api/v1/folders/...
  app/api/v1/uploads/...
  app/api/v1/files/...
  app/api/v1/sync/...
  app/api/v1/trash/...
  app/api/v1/internal/...
  src/auth/         # SIWA, session verification, App Attest
  src/entitlement/  # StoreKit verification + product mapping
  src/storage/      # R2 client, presigner, upload state machine
  src/services/     # owner-scoped nodes, quota, sync, deletion
  src/db/          # PostgreSQL client and schema types
  src/jobs/        # cleanup, reconcile, notification processing
  src/security/    # rate limiting, idempotency, logging/redaction
  src/validation/
  tests/
  drizzle/
  .env.example
  README.md
  openapi.yaml
```

Public path /v1 can be mapped to Next.js /api/v1 by rewrite or use /api/v1 consistently; document final base URL for iOS. Set route runtime to nodejs for server SDKs. Use Vercel Pro and check current function payload/runtime limits; no heavy binary processing in serverless API.

## 13. Testing and acceptance checklist

### Functional

- [ ] Create account, sign in, refresh, logout, restore same cloud account on second device.
- [ ] Verified StoreKit sandbox purchase activates correct quota, renewal updates expiry, refund and expiry disable new uploads, active paid cancellation retains service until expiry.
- [ ] Legacy purchase restore/link flow tested; original purchase cannot be claimed by two accounts.
- [ ] Create, list, search, rename, move, trash/restore, delete folders and files.
- [ ] Small single PUT and large multipart upload/download; verify hashes in end-to-end tests.
- [ ] Rename/move do not duplicate object content.
- [ ] No file appears in listing while uploading/finalizing.
- [ ] Reconnect after airplane mode; resume multipart with correct parts; no duplicate quota.
- [ ] Cross-device changes and conflict response, offline recovery, bootstrap and tombstones.
- [ ] Read-only recovery and account purge flow; local files unaffected.

### Security / abuse

- [ ] Missing, expired, wrong-issuer, wrong-audience, forged or revoked bearer rejected.
- [ ] Apple login nonce/code replay and mismatched audience rejected; refresh reuse detection works.
- [ ] User A cannot list, download, upload into, rename, restore or delete User B's node, upload or version; test direct ID guessing and cursor cross-user reuse.
- [ ] Static/public R2 access denied; signed URL expired or method/object altered returns denial.
- [ ] Single PUT replay cannot overwrite committed bytes; signed exact-length/content-type/conditional header tests pass. Oversized transport is hard-capped or bounded-worker alternative implemented; oversized object never published.
- [ ] Multipart extra part, wrong lengths/ETags, duplicate completion and expired ticket rejected/reconciled.
- [ ] Concurrent quota reservations cannot oversubscribe; quotas remain accurate with trash and failed upload cleanup.
- [ ] Forged, wrong environment, replayed and out-of-order Apple events handled securely; deduped processing.
- [ ] Manipulated isPremium, client user ID, size, plan and object key never override server state.
- [ ] App Attest behavior tested if enabled; no production API/bucket secrets in app/repository/logs.
- [ ] Rate limits and pending-upload caps work across multiple Vercel instances.

### Operational

- [ ] Database migrations + rollback/forward recovery plan documented.
- [ ] Production/staging separated, Vercel environment isolation verified.
- [ ] Cleanup of expired multipart/single sessions, failed finalization, orphaned data, deleted accounts.
- [ ] Retry after Vercel/R2/Neon timeouts with no double reservation or phantom data.
- [ ] Alerting on R2 bytes/API operations, rejected/failed uploads, DB usage, cron failures, stale notifications and purge backlog.
- [ ] Restore exercise for metadata and recovery plan for user file data; secrets rotation tested.
- [ ] OpenAPI specification, example requests/responses, staging URL and test-user subscription setup delivered to iOS developer, without production secrets.

## 14. Delivery milestones

1. **Infrastructure:** production/staging structure, private R2 bucket, Neon migrations, Vercel deployment and health.
2. **Auth and entitlement:** Apple login, bearer/refresh, ownership, StoreKit verification, Apple notification endpoint and quota endpoint.
3. **Upload/download:** direct single/multipart, quota reservations, completion/abort, retry and cleanup with security tests.
4. **File manager:** nodes CRUD, folders, trash, search, pagination, sync changes and offline contract.
5. **Production readiness:** security testing, purge/privacy, documentation, cost monitoring, recovery tests and TestFlight integration.

Developer handover must include repository, reviewed schema migration, OpenAPI file, environment variable list (placeholders only), staging endpoint, test report, operation instructions and secure credential handoff procedure. This document is the implementation contract, not a deployed backend.

## 15. Which links to use

For the first staging upload, use Neon to create the database and Cloudflare to create the bucket. The other links are for deploying the API or building Apple features.

| Link | What you use it for |
|---|---|
| [Neon Console](https://console.neon.tech/) and [connection guide](https://neon.com/docs/connect/connect-from-any-app) | Create staging PostgreSQL and obtain `DATABASE_URL`. |
| [Cloudflare dashboard](https://dash.cloudflare.com/) and [R2 S3 setup](https://developers.cloudflare.com/r2/get-started/s3/) | Create the private bucket and get the S3 endpoint and credentials. |
| [R2 pricing](https://developers.cloudflare.com/r2/pricing/) | Understand storage and request charges before launch. |
| [Vercel dashboard](https://vercel.com/dashboard), [plans](https://vercel.com/docs/plans), and [function limits](https://vercel.com/docs/functions/limitations) | Deploy the Next.js API, add environment settings, and check scheduler and function limits. |
| [Vercel Neon integration](https://vercel.com/marketplace/neon) | Optionally connect Neon from Vercel. You can set the Neon URL manually. |
| [Sign in with Apple](https://developer.apple.com/documentation/signinwithapple/verifying-a-user) | Implement verification of Apple identity during login. |
| [App Store Server API](https://developer.apple.com/documentation/appstoreserverapi) and [notifications](https://developer.apple.com/documentation/appstoreservernotifications) | Verify purchases and process renewal, expiry, and refund updates. |
| [App Attest](https://developer.apple.com/documentation/devicecheck/validating-apps-that-connect-to-your-server) | Evaluate optional iPhone app authenticity checks. |
| [App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/) and [developer agreement](https://developer.apple.com/support/terms/apple-developer-program-license-agreement/) | Reference during the product owner's App Store launch review. |

**Open decisions for owner:** exact app bundle ID/product IDs, final plans and trial quotas, data jurisdiction, recovery window and notification copy, independent file backup policy, legacy subscription account association, App Attest rollout and support policy. Defaults in this brief are proposals and must be approved before production.
