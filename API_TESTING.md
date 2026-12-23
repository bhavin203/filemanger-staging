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

Select **Upload file** and open **Body → form-data**. Send `POST /upload` with the backend bearer JWT and multipart form-data. Add one **File** part named `file` per selected file. Optionally set `parentId` to a folder UUID for all the files. The API derives each name, MIME type and size. On success, `data[0].state` is `COMPLETED`. A single file returns `data[0].nodeId`. Multiple files return `data[0].files`, with `name` and `nodeId` in part order. For retries, resend the same parts in the same order with the same `Idempotency-Key`. The request body limit including all files and fields is 64 MiB locally and 4.5 MB by default on Vercel. Use the direct upload flow below for larger files. Verify with **List my files** and use a `nodeId` to request a download URL.

### Upload a folder in one request using a manifest

Send `POST /upload` with the bearer JWT and `multipart/form-data`. Add one **Text** part named `folder` containing the JSON below. Add two **File** parts both named `file`, selecting `cover.jpg` first and `clip.mp4` second. The `files` array matches the order of the binary parts. All paths are relative to the new folder. `directories` is optional and can include empty folders. Omit the optional form field `parentId` to create the folder at the account root.

In the app, a folder picker can populate these parts automatically from one folder selection. In Postman, attach the files individually under `file` and enter the corresponding paths under `folder`.

```json
{"name":"Vacation","files":["cover.jpg","Videos/clip.mp4"],"directories":["Notes"]}
```

On success, `data[0]` contains `folderId`, `state: "COMPLETED"` and `files` with a `path` and `nodeId` for each uploaded file. Send an `Idempotency-Key` and reuse it with the same parts in the same order to retry. A request that fails partway can leave folders and completed files visible. Retrying with the same key and payload reuses them. The request size limit applies to the whole folder upload. File parts must be non-empty.

In R2, new file objects use the user's storage prefix and their folder path, such as `user_<authid>/Vacation/Videos/<uuid>_clip.mp4`. An empty folder uploaded in the manifest uses a zero-byte folder marker. The API returns the original filename.

### Check file counts and live progress

1. Send a single file to `POST /upload`. Check that `data[0]` still contains `state` and `nodeId`.
2. Send two files under two `file` parts. Check that `data[0].files` has two entries and the counts are `totalFiles: 2`, `uploadedFiles: 2`, and `remainingFiles: 0`.
3. Repeat with the folder example above. Check the same counts, the `folderId`, and the relative paths in `files`. Empty directories do not count as files.
4. Add `?progress=1` to a multi-file or folder upload. Read the response as newline-delimited JSON. Use `curl.exe -N` to see each line as it arrives. Postman can be used to inspect the response after it completes.

```powershell
curl.exe -N "$env:FILEMANAGER_BASE_URL/upload?progress=1" -H "Authorization: Bearer $env:FILEMANAGER_TOKEN" -H "Idempotency-Key: $([guid]::NewGuid())" -F "file=@cover.jpg" -F "file=@clip.mp4"
```

Set `FILEMANAGER_BASE_URL` to the API base URL ending in `/api/v1`, and `FILEMANAGER_TOKEN` to a valid access token. Run the command from the directory containing the sample files.

Each `type: "progress"` line contains `totalFiles`, `uploadedFiles`, and `remainingFiles`. Progress starts once the server has received and parsed the multipart body, and increases when each file completes in storage. The final `type: "result"` line contains `status` and the usual JSON payload in `response`. Once streaming begins, use that final status to determine success, since the HTTP response itself has already started. On a partial failure, the last progress line shows how many files completed. Retry with the same idempotency key and payload.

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
