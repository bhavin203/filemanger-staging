# File Manager Cloud — iOS handoff

The iOS app uses its existing Firebase Apple or Google sign-in. The cloud backend uses that verified Firebase account to store the profile, issue a 24-hour backend JWT, and access the user's files. The Firebase flow grants a configured cloud quota independently of purchases.

## 1. Backend configuration

1. Apply migrations 001–006 in order to a new Neon database. For an existing database, apply only the missing migrations. Migration 006 moves assigned quota to storage accounts and drops retired subscription and login tables. Back up historical records you need before applying it to an existing database.
2. Set `FIREBASE_PROJECT_ID` to the existing Firebase project ID used by the iOS app. No Firebase Admin key or new Firebase project is required.
3. Keep `AUTH_JWT_ISSUER`, `AUTH_JWT_AUDIENCE`, and a matching `AUTH_SIGNING_PRIVATE_KEY` and `AUTH_JWT_PUBLIC_KEY` configured. Use a persistent RSA key pair for the backend. Running `dev:seed` replaces the local public key, so use a separate test environment for seeded JWTs.
4. Configure Neon and R2 as before. Optionally set `FIREBASE_CLOUD_QUOTA_BYTES` for new accounts. The default is 5,000,000,000 bytes. The quota is saved when the account is created. Changing the setting applies to new accounts.
5. Deploy the update. Use a reachable HTTPS base URL ending in `/api/v1` on an iPhone.

## 2. Login with Apple or Google

Use the Firebase Auth SDK already in your app. After the user signs in with Apple or Google, read the Firebase user's UID and obtain their **Firebase ID token**. Send `POST /auth/login` with `Authorization: Bearer <Firebase ID token>` and this JSON body:

```json
{
  "provider": "apple",
  "email": "demo@gmail.com",
  "authid": "<Firebase UID>",
  "user_type": "Pro"
}
```

Use `"provider": "google"` for Google. Email is optional. If you send it, it must match Firebase's verified email. Use `email` as the field name. `user_type` is accepted for client compatibility, but the server keeps the account's stored type and does not grant privileges based on this input.

The backend compares `authid` with the verified token's UID, then creates or updates the Neon user by that UID. A verified email already used by a different account returns `409 EMAIL_ALREADY_LINKED`. Existing cloud accounts require trusted account linking before they can be accessed with a new Firebase UID.

Read `data[0].accessToken`, `expiresIn` (86,400 seconds), and `user` from the response. Store the backend access token in Keychain. The user object includes `authid`, `provider`, `email`, `user_type`, `createdAt`, and `updatedAt`.

## 3. Renew the 24-hour backend JWT

1. Ask the Firebase SDK for a current Firebase ID token.
2. Send `POST /auth/refresh` with `Authorization: Bearer <Firebase ID token>` and `{"authid":"<Firebase UID>"}`.
3. Replace the stored backend JWT with `data[0].accessToken`. The refresh request can be used after the old backend JWT expires. If Firebase sign-in has expired, sign the user in again.
4. Send the **backend JWT** as the bearer token to user details, upload, file listing, and download APIs.

A Firebase browser or device sign-out is separate from an already issued backend session. To revoke that backend session before its 24-hour expiry, call `POST /auth/logout` with the backend JWT before clearing it.

## 4. User details and remaining storage

Send `GET /users/details` with the backend JWT. An optional `?authid=<Firebase UID>` checks that the requested UID matches the JWT account. Read the profile, `quotaBytes`, `usedBytes`, `reservedBytes`, `availableBytes`, and `totalFiles` from `data[0]`. Byte counts are decimal strings. Reserved bytes count against remaining storage.

Successful backend responses contain `isError: false` and an array in `data`. Error responses contain `isError: true`, empty `data`, and a `message`. Use the HTTP status and the `X-Error-Code` header to handle errors.

## 5. Upload, list, and download

1. Call `POST /uploads/init` with the backend JWT, `Idempotency-Key: <UUID>`, and the file metadata:

   ```json
   {
     "name": "sample.pdf",
     "parentId": null,
     "sizeBytes": "12345",
     "contentType": "application/pdf"
   }
   ```

2. Use the URL and headers in `data[0]` to PUT the exact bytes directly to R2. Send the signed headers and no backend JWT to R2. The URL lasts up to 15 minutes. Firebase uploads are stored under `users/firebase/<authid>/`.
3. Call `POST /uploads/{uploadId}/complete` after R2 accepts the file. Wait for `data[0].state == "COMPLETED"`. Fetch user details again to see the updated quota counters. Use `GET /uploads/{uploadId}` to check progress or `POST /uploads/{uploadId}/url` to renew a pending URL. Use `POST /uploads/{uploadId}/abort` to cancel.
4. Call `GET /files?limit=50` to list files. Read `data[0].files`, `totalFiles`, and `nextCursor`. Pass the cursor as `cursor` when loading the next page.
5. Call `POST /files/download-url` with `{"fileName":"sample.pdf"}` or `{"fileId":"<ID from the list>"}`. GET the returned R2 URL within five minutes. Use the file ID if the name is ambiguous.

## 6. Test in Postman

Import [File_Manager_API.postman_collection.json](File_Manager_API.postman_collection.json). Use a private Postman environment and set `base_url`, `provider`, `authid`, and `firebase_id_token`. The Login and Refresh requests use the Firebase token and save the returned backend JWT as `test_token`. The file requests use `test_token`.

Run **Login → Get my user details → Init upload → PUT file to R2 → Complete upload → List my files → Get download URL by filename**. Then run **Refresh backend JWT** using a current Firebase ID token. A missing token, mismatched UID, or a token from a different Firebase project must fail.

[Firebase ID token verification](https://firebase.google.com/docs/auth/admin/verify-id-tokens)
