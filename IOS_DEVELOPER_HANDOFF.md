# File Manager Cloud — iOS integration guide

This guide covers the cloud flow from the first sign-in through subscription purchase, quota display, and confirmed upload. Keep the app’s existing local file features available independently of cloud sign-in.

## 1. What the iOS developer needs

- A reachable HTTPS API base URL ending in `/api/v1`, such as `https://staging.example.com/api/v1`. A physical iPhone cannot reach a server on your PC through `localhost`.
- The app’s real bundle ID, the **Sign in with Apple** capability, and the subscription product IDs from App Store Connect. The backend owner must configure the same bundle ID, Apple credentials, Sandbox environment, and product-to-quota mapping on staging.
- A temporary test JWT from the backend owner for the upload-only test, or a Sandbox setup for testing the full Apple login and purchase flow. Use a fresh cloud account to test the free-to-paid transition. The development seed already grants 25 GB.
- An iOS networking client, Keychain storage for tokens, and StoreKit 2 for purchases. Keep Apple server keys, JWT signing keys, Neon credentials, and R2 credentials on the backend.

## 2. Backend response format

Paths in this guide are relative to the API base URL. JSON requests use `Content-Type: application/json`. Protected requests also use `Authorization: Bearer <accessToken>`.

A successful single result is wrapped in `data[0]`.

```json
{"isError":false,"data":[{"status":"active"}],"message":"Success."}
```

Check the HTTP status and `isError`. Errors return empty `data`. Read `message` for feedback and capture `X-Error-Code` and `X-Request-ID` from the headers for troubleshooting.

```json
{"isError":true,"data":[],"message":"Sign in required."}
```

## 3. Sign in and manage the session

### Apple sign-in — backend route available

Start when the user opens Cloud Storage and lacks a valid session.

1. Send `POST /auth/challenge` with no bearer token or body. Read `challengeId`, `nonce`, and `expiresAt` from `data[0]`. The challenge is valid for five minutes and can be used once.
2. Start native Sign in with Apple using `AuthenticationServices`. Set the authorization request’s nonce to the lowercase hexadecimal SHA-256 hash of the UTF-8 bytes of the returned `nonce`.
3. On success, read the `ASAuthorizationAppleIDCredential`. Convert its identity token and authorization code from `Data` to UTF-8 strings. Send them to `POST /auth/apple` with the original challenge ID.

```json
{
  "challengeId": "<challenge ID>",
  "identityToken": "<Apple identity token>",
  "authorizationCode": "<Apple authorization code>"
}
```

4. Read `accessToken`, `refreshToken`, `expiresIn`, `userId`, and `refreshExpiresAt` from `data[0]`. Store tokens in Keychain. The backend verifies Apple’s identity and code, creates or finds the internal user, and creates a database session. The JWT is signed by the backend and identifies the user and session.

### Google sign-in — cloud login requires a backend route

The iOS app can run its existing Google Sign-In UI and obtain a Google ID token using the configured server client ID. The current cloud backend only accepts its own access JWTs and has **no Google token exchange route**. The Google ID token cannot authorize cloud API calls.

For a future Google cloud integration, agree on a request such as `POST /auth/google` with `{"idToken":"<Google ID token>"}`. The backend would verify the Google signature, issuer, audience, and expiry, identify the account by Google’s verified subject, and return the same session fields as Apple login. Linking Apple and Google identities to one cloud account requires an explicit account linking flow. Use the available Apple sign-in flow to test real cloud login today.

### Refresh and sign out

- Access JWT lifetime is **15 minutes**. The refresh token rotates within a session that lasts up to **30 days**.
- Call `POST /auth/refresh` with `{"refreshToken":"<current refresh token>"}`. Replace both stored tokens with the new values from `data[0]`. Run one refresh at a time. Reusing an old refresh token revokes the session.
- If a protected request returns `401`, attempt one refresh and retry. Keep the original idempotency key if retrying upload init. If refresh is rejected, clear the session and show sign-in.
- Call `POST /auth/logout` with the current bearer token and clear local session credentials.

## 4. Read subscription and storage allowance

After login, call `GET /me/entitlement`. Use `GET /storage/usage` to refresh the storage display after transfers. Both currently return the same account information.

| Field | How to use it in iOS |
|---|---|
| `appAccountToken` | Parse this UUID and pass it to StoreKit when starting a purchase. Keep it associated with the signed-in cloud account. |
| `plan`, `status`, `validUntil` | Display the plan and validity date. `validUntil` can be null. A new account without a purchase normally has `status: "free"`. The seeded test account has `plan: "unassigned"`. |
| `quotaBytes`, `usedBytes`, `reservedBytes`, `availableBytes` | Decimal byte strings. Decode with `Int64` for calculations. Reserved bytes are held for pending uploads. |
| `uploadAllowed` | Enable upload when true. If the subscription is active but space is exhausted, display the remaining quota. |
| `downloadAllowed` | Indicates entitlement policy. The current backend does not expose a file download route. |

Available bytes are calculated as `max(0, quotaBytes - usedBytes - reservedBytes)`. A subscription must be active and its validity date must be in the future. The backend rechecks quota at upload init. Avoid hardcoding product quotas into the iOS app.

## 5. Purchase and activate a subscription

1. Load the App Store Connect products in StoreKit 2. Use StoreKit’s localized price and product details.
2. Fetch the current cloud account’s entitlement. Turn its `appAccountToken` into a Swift `UUID` and start the purchase with `product.purchase(options: [.appAccountToken(accountUUID)])`.
3. On `.success(let verification)`, require a verified StoreKit transaction and send **`verification.jwsRepresentation`** to `POST /subscriptions/verify` with the backend bearer JWT.

```json
{"signedTransaction":"<StoreKit transaction JWS>"}
```

4. Wait for a successful backend response before finishing the StoreKit transaction. The backend checks Apple’s signature, transaction ownership, and current subscription status. It saves the verified purchase and entitlement in Neon and returns the updated account in `data[0]`.
5. Update the UI from the returned entitlement. Activate upload when `uploadAllowed` is true. A pending or cancelled StoreKit purchase does not unlock storage.
6. Listen to `Transaction.updates` for transactions delivered later. Apply the same verification flow and finish after the backend acknowledges the transaction. On a user-initiated restore, use StoreKit’s restore flow and submit current verified transactions that belong to the signed-in cloud account. The current backend rejects purchases without a matching `appAccountToken`. Legacy purchase recovery and cross-account reassignment need a separate flow.

Apple subscription notifications go directly to the backend. Refresh the entitlement when the app returns to the foreground so the UI reflects renewals, expiry, or refunds.

## 6. Upload a file

### A. Initialize

Get the file’s exact byte count from disk. Compare it with `availableBytes` for UI feedback. Call `POST /uploads/init` with the bearer JWT, JSON body, and `Idempotency-Key: <new UUID>`. Reuse that key and the same metadata if retrying the same init request.

```json
{
  "name": "sample.pdf",
  "parentId": null,
  "sizeBytes": "12345",
  "contentType": "application/pdf"
}
```

Use `parentId: null` for the root. The example assumes the actual file is 12,345 bytes. The API checks entitlement and reserves capacity. It returns `uploadId`, `state`, `expectedBytes`, `expiresAt`, `nodeId`, and, when it issues a new URL, `method`, `url`, `headers`, and `urlExpiresAt`. An init retry can return an existing upload record without a new URL.

### B. Transfer directly to R2

Use a file-backed `URLSession` upload to the exact signed URL. Apply the returned headers, including `Content-Type`, `Content-Length`, and `If-None-Match`. The signed URL authorizes the R2 request. The backend bearer token goes only to your API.

```swift
var request = URLRequest(url: signedURL)
request.httpMethod = "PUT"
for (name, value) in signedHeaders {
    request.setValue(value, forHTTPHeaderField: name)
}
let (_, response) = try await URLSession.shared.upload(for: request, fromFile: fileURL)
guard let http = response as? HTTPURLResponse,
      (200...299).contains(http.statusCode) else {
    throw URLError(.badServerResponse)
}
```

R2 has its own response format. Check its HTTP status. Verify the actual signed headers on the wire with iOS and the staging bucket. The backend checks exact object length and content type on completion. Exact length enforcement during transfer still requires a staging test.

### C. Finalize and update storage

1. After R2 returns a successful status, call `POST /uploads/{uploadId}/complete` with the bearer JWT and no request body.
2. Mark the upload successful when the backend returns `data[0].state == "COMPLETED"` and a `nodeId`. The backend verifies the object, records file metadata, and moves the bytes from reserved to used quota.
3. Call `GET /storage/usage` again to refresh used and remaining space. Preserve the local file until the app has confirmed the remote upload.
4. If completion times out, call `GET /uploads/{uploadId}` or retry completion. A completed upload returns the same node ID. If the PUT result was ambiguous, check completion before assuming the bytes must be sent again.

| Situation | Client action |
|---|---|
| Signed URL expired | Request `POST /uploads/{uploadId}/url` with the bearer JWT for a pending upload. Signed URLs last up to 15 minutes. |
| Upload session expired | Start a new upload when the user retries. Upload sessions last up to 24 hours. |
| User cancels | Call `POST /uploads/{uploadId}/abort` for a pending upload. Reserved space is released after backend cleanup. |
| Quota exceeded or subscription inactive | Read `X-Error-Code`, show the reason, and refresh entitlement. Quota and subscription denials return HTTP 403. |
| Too many pending uploads | Pause the queue and allow pending uploads to finish. The backend allows up to 10 pending or finalizing uploads per user. |

The current upload uses one PUT per file. The file must be greater than zero bytes and no larger than 5,000,000,000 bytes, subject to remaining quota. There is no separate threshold at 10 MB or 50 MB. Multipart resume, file listing, and downloads are future backend work.

## 7. Test from the iPhone

1. **Upload-only test.** Configure the staging API URL and a one-hour development JWT from the backend owner. Call entitlement, upload a small file, complete it, and confirm used space increased by the exact byte count.
2. **Apple Sandbox test.** Sign into the cloud flow with a fresh account and confirm it starts free. Purchase a Sandbox subscription, send the signed transaction, and confirm the server returns the mapped plan, quota, and upload permission. Repeat the upload using that account’s real backend JWT.
3. **Exercise failures.** Check token refresh, cancelling a purchase, losing network after PUT, signed URL renewal, insufficient storage, and expired entitlement. Confirm the UI shows success only after backend finalization.
4. **Handoff result.** Record the environment, product ID, upload size, and expected versus actual result. Keep JWTs, signed transaction payloads, and signed R2 URLs out of tickets and logs.

References: [Apple StoreKit verification](https://developer.apple.com/documentation/StoreKit/VerificationResult) · [Google Sign-In for iOS and backend authentication](https://developers.google.com/identity/sign-in/ios/backend-auth)
