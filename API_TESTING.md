# Test the File Manager Cloud API in Postman

## 1. Prepare the database and collection

- For a new Neon database, apply migrations 001–007 in order. For an existing staging database, apply only its missing migrations. Migration 006 copies assigned quota to `storage_accounts` and removes the old subscription and login tables. Back up any subscription records you need before running it.
- Import [File_Manager_API.postman_collection.json](File_Manager_API.postman_collection.json). Select a private Postman environment. Set `base_url` to `http://localhost:3000/api/v1` for local development, or use the deployed HTTPS URL ending in `/api/v1` after deploying the matching code.

## 2. Start with Login

1. Configure the backend with matching backend JWT signing keys.
2. Set `provider` to `apple` or `google` and `authid` to a unique test ID in your private environment. Reuse that ID to access the same test account. Email is optional.
3. Send **Login**. Expect HTTP 200 with the saved user and a 24-hour `data[0].accessToken`. The collection automatically saves it as `access_token`.
4. Send the file and user requests. They inherit the backend JWT from the collection. Use **Refresh token** immediately or after expiry. Send only `{"authid":"{{authid}}"}` on the same host with cookies enabled. Run Login first in the selected private environment. The collection sends the saved credential as the fm_refresh cookie and rotates it after refresh. Postman saves the new 24-hour JWT. Login again if the cookie is missing or revoked.

For folder uploads, send **Create folder**, **List folders**, then **Init upload in folder** in place of **Init upload** below. After completion, send **List files in folder**.

## 3. Upload in one request

Select **Upload file** and open **Body → form-data**. Send `POST /upload` with the backend bearer JWT and multipart form-data. Choose one non-empty file under `file`. Optionally set `parentId` to a folder UUID. The API derives the name, MIME type and size. A successful response contains `data[0].state` equal to `COMPLETED` and a `nodeId` for downloads. Reuse the same optional `Idempotency-Key` for retries. The request body limit including form fields is 64 MiB locally and 4.5 MB on Vercel. Use the direct upload flow below for larger files. Check **Get my user details** for storageFolder, usedBytes and totalFiles. Verify with **List my files**. **Get download URL by file ID** uses the file_id saved by **Upload file**. Open the returned URL within five minutes.

## 4. Direct upload and download

Create a file that matches the collection defaults in PowerShell.

```powershell
$sample = Join-Path $env:TEMP 'filemanager-smoke.txt'
[IO.File]::WriteAllText($sample, 'filemanager-smoke')
$sample
```

Send these requests in order.

| Request | Expected result |
|---|---|
| **Get my user details** | `200 OK`. Read the profile and capture the starting `usedBytes`, `reservedBytes`, and `availableBytes` from `data[0]`. |
| **Init upload** | `201 Created`. The collection stores the upload ID and signed URL. |
| **PUT file to R2** | Select the 17-byte file under **Body → binary**. R2 returns a successful `2xx` status. |
| **Complete upload** | `data[0].state` is `COMPLETED` and a `nodeId` is present. |
| **List my files** | Find `filemanager-smoke.txt` in `data[0].files`. |
| **Get download URL by filename** | Open `data[0].url` within five minutes to download the file. If the filename exists more than once, send its `fileId` from the list instead. |
| **Get my user details** | `usedBytes` increased by 17 and the reservation for this upload was released. |

If a PUT URL expires, send **Renew upload URL** before retrying it.
