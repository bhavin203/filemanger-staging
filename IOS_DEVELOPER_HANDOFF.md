# File Manager Cloud API for iOS

Use this guide with [the Postman collection](File_Manager_API.postman_collection.json) to test sign-in, token renewal, storage, folders, uploads and downloads. All backend paths below are relative to `base_url`, which includes `/api/v1`.

**Integration status • 22 December 2026**

Local login, refresh, file listing and logout passed. The latest staging deployment is unconfirmed. The last live R2 test could list objects but returned **403 AccessDenied** on writes. The backend owner needs to confirm write access before a real upload can complete. Local upload and download checks used simulated R2 storage.

**Use test accounts and sample files only.** Login trusts the submitted provider and auth ID. Anyone who knows that pair can obtain a session. Treat `user_type` as client-supplied profile data.

## Start in Postman

1. Import `File_Manager_API.postman_collection.json`. Create and select a private environment so the response scripts can save tokens and IDs.
2. Set `base_url` to the backend you are testing. For Postman on the backend computer, use `http://localhost:3000/api/v1`. The collection defaults to `https://filemanger-staging.vercel.app/api/v1`. On a physical iPhone, use a reachable HTTPS deployment. The phone's localhost points to the phone.
3. Set `provider` to `google` or `apple`, choose a unique test `authid`, set `user_type` to `user` and leave `email` blank if unavailable. Reuse the same provider and ID to reopen the same account.
4. Send the requests below individually. Run logout last. If R2 writes are blocked, continue with the session and listing checks.

| Postman request | Check |
|---|---|
| Authentication → 1. Login | HTTP 200. The script saves `access_token`, `refresh_token` and `session_base_url`. The refresh script sends the cookie explicitly. |
| Get my user details | Record `usedBytes`, `availableBytes`, `storageFolder` and `totalFiles`. |
| Create folder → List folders | HTTP 201 on creation. Find the saved `folder_id` in the list. |
| Upload file | Under **Body → form-data**, choose a small file for `file`. Enable `parentId` to use the folder. Success saves `file_id`. |
| List my files → List files in folder | Match the uploaded ID. The folder view applies when you enabled `parentId`. |
| Get download URL by file ID | Open the returned URL within five minutes and compare the downloaded file with the original. |
| Get my user details | Verify the file count and used bytes increased after completion. |
| 2. Refresh token → List my files | Refresh immediately to test rotation. Postman saves the new access token and cookie. |
| Logout | The session is revoked and Postman clears the access token and cookie. Protected requests should return 401. |

## Implement the iOS session

Send JSON with `Content-Type: application/json`. Login and refresh omit the Authorization header. Protected backend calls use `Authorization: Bearer <accessToken>`. Keep the backend JWT off requests to signed R2 URLs.

### Response values

Missing response values use the empty string `""`, including email, root parentId, pending nodeId and the last page cursor. Dates such as `createdAt`, `updatedAt`, `expiresAt` and `urlExpiresAt` are integer Unix seconds. For example, `1797933937` represents 22 December 2026 at 10:05:37 UTC. For nullable dates, handle `""` before decoding an Int64. Request bodies still accept JSON null for a root parentId.

### Login

`POST /auth/login`

```json
{
  "provider": "google",
  "authid": "ios-test-8472",
  "user_type": "user"
}
```

Only `provider` and `authid` are required. Use a stable ID of 1–255 letters, digits, underscores, dots or hyphens. A single dot or double dot is invalid. Email and user type are optional. The server finds or creates the account by provider and auth ID. An email already assigned elsewhere returns `409 EMAIL_ALREADY_LINKED`.

Decode the backend response envelope. Success returns `isError: false` and a `data` array. Read the first element. Errors return `isError: true`, an empty array and a message. Check the HTTP status before indexing the array.

```swift
struct APIResponse<T: Decodable>: Decodable {
    let isError: Bool
    let message: String
    let data: [T]
}

struct Session: Decodable {
    let userId: String
    let accessToken: String
    let expiresIn: Int
}
```

Decode both login and refresh as `APIResponse<Session>`. Login also includes a `user` profile. Store accessToken in Keychain and retain the login authid. Keep database credentials, signing keys and R2 keys on the backend.

### Refresh and logout

- The access token lasts 24 hours. Use the same host and a persistent URLSession cookie store for login and refresh. Login sets an HTTP-only fm_refresh cookie, renewed for up to 400 days on each refresh.
- On expiry send POST /auth/refresh with JSON {"authid":"<login authid>"} and no bearer header. URLSession sends the cookie automatically. Serialize refresh calls and save the new JWT before retrying the original request once. A missing cookie, mismatched ID or revoked session requires login again.
- For sign-out, send `POST /auth/logout` with the current bearer JWT and clear the saved session.

## Files and storage

| Operation | Request and response |
|---|---|
| Storage | `GET /users/details` returns `quotaBytes`, `usedBytes`, `reservedBytes`, `availableBytes`, `totalFiles` and `storageFolder`. Decode byte counts and totalFiles as decimal strings. usedMB is a number in decimal megabytes. Available space excludes active reservations for objects still missing from R2. |
| Create folder | `POST /folders` with `{"name":"Documents","parentId":null}`. Save `data[0].id`. For a subfolder, pass its parent's UUID. |
| Browse folders | `GET /folders` lists root folders. Add `?parentId=<uuid>` for children. Read `folders` and `nextCursor`. |
| Browse files | `GET /files?limit=50` lists all active files across folders. Add `&parentId=<uuid>` for one folder. Read `files`, `totalFiles` and `nextCursor`. Load `files[].previewImageUrl` directly to display supported raster images. The signed link expires after five minutes. Fetch the list again for a fresh link. An empty string means no preview is available. |
| Download | `POST /files/download-url` with `{"fileId":"<file UUID>"}` or `{"fileName":"photo.jpg"}`. Use `URLSession` to GET the returned `url` before `expiresAt`. Request a fresh link after expiry. |

For both lists, send `cursor=<nextCursor>` with the same filters until `nextCursor` is `""`. File IDs come from `files[].id` or the completed upload's `nodeId`. Prefer IDs when filenames repeat.

For a folder’s **Share** action, make one call to `POST /folder-shares` with `{"folderId":"<selected folder UUID>"}`. Present `data[0].downloadUrl` in the system share sheet as a URL. When the recipient opens that URL, the browser downloads a ZIP of the selected folder and all its files and subfolders. Use the same request for a top-level folder or a subfolder. Share `data[0].shareUrl` if the recipient should browse in a web page. The other endpoints are only needed for custom browsing, single-file download, or revocation. See the [folder share API guide](API_TESTING.md#share-a-folder).

The backend derives the R2 folder from the session, for example `user_ios-test-8472/<uuid>_photo.jpg`. The app uses `parentId` for its folder hierarchy. Read the returned IDs and signed URLs instead of building bucket paths. Storage totals scan the current R2 prefix including nested and manually added objects. File listings and downloads use database records, including older paths.

## Upload files and directories together

Use the existing **Upload** action. Present one [document picker](https://developer.apple.com/documentation/uikit/providing-access-to-directories) and pass all selected URLs to the same multipart builder. Check mixed selection on the target iOS version and file provider.

```swift
import UIKit
import UniformTypeIdentifiers

let picker = UIDocumentPickerViewController(
    forOpeningContentTypes: [.data, .folder], asCopy: false
)
picker.allowsMultipleSelection = true
// Set picker.delegate and present it from the existing Upload action.
// In documentPicker(_:didPickDocumentsAt:), pass the URLs to this helper.

func collectUpload(_ urls: [URL], appendFile: (URL, String) throws -> Void) throws {
    func visit(_ url: URL, path: String) throws {
        let info = try url.resourceValues(forKeys: [
            .isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey
        ])
        if info.isSymbolicLink == true { return }
        if info.isDirectory == true {
            let children = try FileManager.default.contentsOfDirectory(
                at: url, includingPropertiesForKeys: nil
            )
            for child in children.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
                try visit(child, path: path + "/" + child.lastPathComponent)
            }
        } else if info.isRegularFile == true {
            try appendFile(url, path)
        }
    }

    for url in urls {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        try visit(url, path: url.lastPathComponent)
    }
}
```

In the callback, read the bytes while access is active. Append a binary part named `file` to the same body with the supplied path as its multipart filename. Use a multipart encoder that preserves forward slashes and safely handles header values. Send the finished body once to **POST /upload** with the bearer JWT. Use the original MIME type or `application/octet-stream`. Omit `parentId` for root uploads or set it to the destination folder UUID. No folder flag or manifest is needed.

For example, selecting a loose JPEG and the Images directory can produce filenames `Image_20261130_154757.jpeg`, `Images/photo.jpg` and `Images/Vacation/beach.jpg`. Sending only the local directory URL or stripping the path loses the hierarchy. Empty directories have no parts. See the [upload test](API_TESTING.md#upload-a-folder-using-file-parts).

Use a fresh UUID in `Idempotency-Key` for each upload request. When retrying, send the same parts in the same order with that key. Expect HTTP 200 with `data[0].state` equal to `COMPLETED`. A single file returns `data[0].nodeId`. Multiple files return `data[0].files` with `name` and `nodeId`. A single folder upload returns `data[0].folderId` and `data[0].files` with `path` and `nodeId`. Mixed selections return paths including the top-level directory names and omit `folderId`.

Multi-file and folder responses include `totalFiles`, `uploadedFiles`, and `remainingFiles`. To show file counts while the server saves files to R2, request `POST /upload?progress=1` and read newline-delimited JSON. Update the UI from each `progress` record. Use the final `result` record's `status` and `response` to finish the upload UI. For the initial transfer to the server, track bytes sent using the upload task's progress. See the [progress test example](API_TESTING.md#check-file-counts-and-live-progress).

The complete multipart body must fit within 64 MiB locally and 4.5 MB on Vercel. For larger files, use the following direct upload flow.

### Direct upload for larger files

1. Send **1. Init upload** or **Init upload in folder** using `POST /uploads/init`. Supply a bearer JWT and a required `Idempotency-Key` UUID. Postman generates a new key per send by default. Set a fixed UUID for deliberate retries. Set `file_name`, `file_size_bytes` and `file_content_type` to match the selected file exactly. The example below uses the collection defaults.

   ```json
   {
     "name": "filemanager-smoke.txt",
     "parentId": null,
     "sizeBytes": "17",
     "contentType": "text/plain"
   }
   ```
2. Expect HTTP 201 and `PENDING`. Send **4. PUT file to R2** with the exact raw file bytes under **Body → binary**. Use the returned URL and signed headers, including `Content-Type`, `Content-Length` and `If-None-Match`. In iOS, use a file-backed URLSession upload task. Send no backend bearer token.
3. After a successful PUT, send **5. Complete upload** using `POST /uploads/{uploadId}/complete` with the JWT. Check for `COMPLETED`. Copy `nodeId` into `file_id` for the download request.
4. To resume, check `GET /uploads/{uploadId}`. Renew a pending PUT URL with `POST /uploads/{uploadId}/url` after its 15-minute validity window. Cancel a separate pending upload with `POST /uploads/{uploadId}/abort`. Cleanup can be asynchronous.

## Troubleshooting

Read the backend's `X-Error-Code` header and record `X-Request-ID` when reporting a failure. Omit tokens and signed URLs from logs.

| Response | Action |
|---|---|
| 400 INVALID_FILE | Re-select one local, non-empty file. Confirm the form key is `file` and its type is File. |
| 401 UNAUTHORIZED | Refresh once and retry. Sign in again if refresh fails with 401. |
| 403 QUOTA_EXCEEDED | Check `availableBytes` and pending reservations. |
| 409 AMBIGUOUS_FILE_NAME | Request the download by file ID. |
| 413 | Switch to the direct upload flow. |
| 502 R2_ACCESS_DENIED or direct PUT 403 | For a direct PUT, check signed headers and expiration. Ask the backend owner to verify bucket write access. |
| 503 R2_NOT_CONFIGURED | Ask the backend owner to check the R2 endpoint, bucket and credentials. |
