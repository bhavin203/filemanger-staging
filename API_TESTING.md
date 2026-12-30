# Test the File Manager Cloud API in Postman

## 1. Prepare the database and collection

- For a new Neon database, apply migrations 001–011 in order. For an existing staging database, apply only its missing migrations. Migration 006 copies assigned quota to `storage_accounts` and removes the old subscription and login tables. Back up any subscription records you need before running it.
- Import [File_Manager_API.postman_collection.json](File_Manager_API.postman_collection.json). Select a private Postman environment. Set `base_url` to `http://localhost:3000/api/v1` for local development, or use the deployed HTTPS URL ending in `/api/v1` after deploying the matching code.

## 2. Start with Login

1. Configure the backend with matching backend JWT signing keys.
2. Set `provider` to `apple` or `google` and `authid` to a unique test ID in your private environment. Reuse that ID to access the same test account. Email is optional.
3. Send **Login**. Expect HTTP 200 with the saved user and a 24-hour `data[0].accessToken`. The collection automatically saves it as `access_token`.
4. Send the file and user requests. They inherit the backend JWT from the collection. Use **Refresh token** immediately or after expiry. Send only `{"authid":"{{authid}}"}` on the same host with cookies enabled. Run Login first in the selected private environment. The collection sends the saved credential as the fm_refresh cookie and rotates it after refresh. Postman saves the new 24-hour JWT. Login again if the cookie is missing or revoked.

For folder uploads, send **Create folder**, **List folders**, then **Init upload in folder** in place of **Init upload** below. After completion, send **List files in folder**.

### Share a file or folder

Send `POST /api/v1/folder-shares` with the owner bearer JWT and `{"id":"<selected item UUID>"}`. Use the selected row's `id` from the file or folder list. The server looks up the item type.

| Item | Request body | Result |
|---|---|---|
| File | `{"id":"<file UUID>"}` | A browser page and a direct download link for the selected file, both valid for 7 days. |
| Folder | `{"id":"<folder UUID>"}` | A ZIP download URL for the selected folder and its descendants valid for 7 days. |

Both return HTTP 201 with the same fields in `data[0]` (`id`, `name`, `kind`, `shareId`, `shareUrl`, `downloadUrl`, `apiPath`, and `expiresAt`). `kind` is `FILE` or `FOLDER`, and `expiresAt` is in Unix seconds. Open `shareUrl` to view the item in a browser. Opening a file's `downloadUrl` redirects to a fresh R2 URL that lasts up to five minutes, bounded by the share's expiration. Call `DELETE /api/v1/folder-shares/{shareId}` to revoke either kind of share.

A missing or invalid ID returns HTTP 400. An item that doesn't exist or belongs to another account returns HTTP 404. In Postman, set `item_id` and run **Create share link**. For a file, open the returned `shareUrl` and choose **Download file**. Check that opening `downloadUrl` skips the page and downloads the same file.

### Share a folder

A link gives anyone who has it read-only access to the selected folder and its current contents at every depth. A subfolder link starts at that subfolder and covers its descendants. New active files and subfolders appear in existing links. Deleted items disappear.

| Request | Authentication | Input and output |
|---|---|---|
| `POST /api/v1/folder-shares` | Owner bearer JWT | Send `{"id":"<folder UUID>"}` for the shared response format above. Existing clients can still send `folderId` with optional `expiresInSeconds` from 60 to 2592000 to receive the original folder response format. |
| `GET /api/v1/shares/{token}` | Share token in URL | Open `apiPath` from the create response. For a file share, returns `file` (`id`, `name`, `sizeBytes`, `contentType`) and `expiresAt`. For a folder share, returns `rootFolderId`, `folder` (`id`, `name`, `parentId`), `entries`, `nextCursor`, and `expiresAt`. Each entry has `id`, `name`, `kind`, `sizeBytes`, and `contentType`. |
| `POST /api/v1/shares/{token}/download-url` | Share token in URL | Send `{"fileId":"<file entry UUID>"}`. Returns `fileId`, `fileName`, `method`, `url`, and `expiresAt` in `data[0]`. GET the signed R2 URL directly. |
| `DELETE /api/v1/folder-shares/{id}` | Owner bearer JWT | Use `shareId` as `id`. Returns `data[0]` with `shareId` and `revoked: true`. Repeating the request as the owner succeeds. |

All four endpoints use the existing `{isError,data,message}` envelope. Timestamps are Unix seconds. At the share root, `folder.parentId` is `""`. Missing size and content type are also `""`. To enter a folder, pass its entry ID as `?parentId=<id>`. The listing returns one level at a time. Use `limit=1` through `100` (default 50) and carry the same `parentId` with `cursor=<nextCursor>` until `nextCursor` is `""`.

The iOS Share button only needs the create request. In Postman, run **Create share link** with a folder ID and then **Download shared folder ZIP** to test the recipient's link, or paste `data[0].downloadUrl` into a browser. This link returns a ZIP attachment with the selected folder as its root, including nested folders, empty folders, and files. Open it without a bearer token. Downloading the whole folder streams the files from R2 through the API server, so deployment request-duration limits apply. After revocation or expiry, a new request for the ZIP returns HTTP 404.

1. Share a main folder that has a file and at least two levels of nested folders. Open `shareUrl` in a browser and use **Browse shared folder** and **Browse shared subfolder** in Postman. Request **Download shared file** with an ID discovered in the listing.
2. Set `item_id` to a subfolder ID and create a new share. Verify its root has an empty `parentId`. Requests for a parent or sibling folder or a file outside the selected subtree return HTTP 404.
3. Revoke the share. Browsing and requesting new download URLs now return HTTP 404. An R2 URL issued before revocation can work until its expiry, up to five minutes and bounded by the share expiry.

### Delete files and folders

Send `DELETE /api/v1/delFiles` with the backend bearer JWT and a JSON body such as `{"ids":["{{file_id}}","{{folder_id}}"]}`. Use IDs from the file and folder lists. The same array accepts one ID, multiple file IDs, multiple folder IDs, or a mix, up to 1,000 IDs. Deleting a folder deletes its nested folders and files.

On success, `data[0].deletedIds` contains the distinct IDs submitted in the request. Check that the items disappear from the lists, their objects are gone from R2, and their bytes are available again. Use disposable test items. Send the same request again to verify HTTP 404 with the `NOT_FOUND` error code. Any missing, already deleted, or other account's ID causes the entire selection to return HTTP 404. HTTP 409 means a selected file still has a valid upload URL or a selected folder contains uploads awaiting completion or cleanup. If R2 deletion fails, retry the same selection.

## 3. Upload in one request

Select **Upload file** and open **Body → form-data**. Send `POST /upload` with the backend bearer JWT and multipart form-data. Add one **File** part named `file` per selected file. Optionally set `parentId` to a folder UUID for all the files. The API derives each name, MIME type and size. On success, `data[0].state` is `COMPLETED`. A single file returns `data[0].nodeId`. Multiple files return `data[0].files`, with `name` and `nodeId` in part order. For retries, resend the same parts in the same order with the same `Idempotency-Key`. The request body limit including all files and fields is 64 MiB locally and 4.5 MB by default on Vercel. Use the direct upload flow below for larger files. Verify with **List my files** and use a `nodeId` to request a download URL.

### Update storage product

After login, select **User details and files → Update my product**. The request inherits the user's bearer token. Any signed-in user can select their own plan without purchase verification. Use HTTPS outside localhost.

Send `POST /api/v1/users/product` with JSON `{"product":"com.file.yearly29"}`. The API stores the full ID. It looks for weekly, monthly or yearly anywhere in the ID, ignoring case. With migration 010, joined names such as `brand.basicWeeklyPro`, `proMONTHLY2027` and `premiumYearlyPlus` work too. There is no list of allowed brands or full product IDs. `com.filemanager.weekly` and `com.filemanager.monthly` allow 5 GB. `com.filemanager.yearly` and `com.file.yearly29` allow 25 GB. Short names still work. Unknown or conflicting plans return HTTP 400 without changing storage. Confirm `product` and `quotaBytes` with **Get my user details**. Unassigned accounts return an empty product and retain their original quota.

The quota is a total storage cap. This endpoint does not verify purchases, renew plans or reset usage. Call it after confirming eligibility. If recorded usage plus reservations exceeds the new quota, HTTP 409 leaves both values unchanged.

### Upload a folder using file parts

Send a binary `file` part for each file. Include the selected folder name in the multipart filename, using forward slashes. Plain filenames stay at the destination root. You can mix loose files and multiple folders. Do not send a `folder` field.

To test directly from PowerShell with Node 22, set `$env:UPLOAD_TOKEN` to your bearer token and run the following from the directory containing `Images`. This sends all files inside Images, including nested files. A client sending only basenames cannot preserve folders.

```powershell
@'
const fs = require('node:fs');
const path = require('node:path');
const body = new FormData();
function add(name) {
  const info = fs.lstatSync(name);
  if (info.isDirectory()) {
    for (const child of fs.readdirSync(name)) add(path.join(name, child));
  } else if (info.isFile()) {
    body.append('file', new Blob([fs.readFileSync(name)]), name.split(path.sep).join('/'));
  }
}
add('Images');
// add('Image_20261130_154757.jpeg'); // Optional loose file
fetch('http://localhost:3000/api/v1/upload', {
  method: 'POST', headers: { Authorization: 'Bearer ' + process.env.UPLOAD_TOKEN }, body
}).then(response => response.json()).then(console.log);
'@ | node
```

For a single folder, `data[0]` includes `folderId` and paths relative to that folder. For mixed uploads, `files[].path` includes each top-level folder name and there is no single `folderId`. Each file has a `nodeId`. Send an `Idempotency-Key` and reuse it with the same parts in the same order to retry. A request that fails partway can leave folders and completed files visible. Retrying with the same key and payload reuses them. The request size limit applies to the whole folder upload. File parts must be non-empty.

In R2, new file objects use the user's storage prefix and their folder path, such as `user_<authid>/Vacation/Videos/<uuid>_clip.mp4`. Empty directories are skipped because they have no file parts. The API returns the original filename.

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
