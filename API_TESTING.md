# Test the File Manager Cloud API in Postman

## 1. Prepare the database and collection

- For a new Neon database, apply migrations 001–006 in order. For an existing staging database, apply only its missing migrations. Migration 006 copies assigned quota to `storage_accounts` and removes the old subscription and login tables. Back up any subscription records you need before running it.
- Import [File_Manager_API.postman_collection.json](File_Manager_API.postman_collection.json). Select a private Postman environment. Set `base_url` to `http://localhost:3000/api/v1` for local development, or use the deployed HTTPS URL ending in `/api/v1` after deploying the matching code.

## 2. Choose a login test

| Test | What to set in your Postman environment |
|---|---|
| Full login and refresh | Use the existing iOS Firebase sign-in, then supply its UID as `authid` and its current ID token as `firebase_id_token`. Set `provider` to `apple` or `google`. Send **Login (Apple or Google)**. Postman saves the 24-hour backend JWT as `test_token`. |
| Storage only | From a separate local development configuration, run `npm.cmd run dev:seed`. Restart the server with `npm.cmd run dev` and paste the value after `TEST_TOKEN=` into `test_token`. This one-hour JWT belongs to a 25 GB seeded account. The command changes the local verification key. |

The Firebase login and refresh requests use a Firebase ID token in the Authorization header. All file and user requests use the backend JWT. A test JWT from the seed only exercises the file and storage APIs.

## 3. Smoke test upload and download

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

If a PUT URL expires, send **Renew upload URL** before retrying it. If you chose the full Firebase test, send **Refresh backend JWT** with a current Firebase ID token to test renewal. Postman replaces `test_token` in your selected environment.
