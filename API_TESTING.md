# Test the File Manager API

Run these steps from `C:\projects\filemanager`. The API runs at `http://localhost:3000/api/v1`.

## Start the local server

If `.env.local` is missing, create it with:

```powershell
Copy-Item -LiteralPath .env.example -Destination .env.local
```

Put your pooled Neon URL under `DATABASE_URL` in `.env.local`. Confirm that both SQL migrations have been applied to that database. Add the private staging R2 endpoint, bucket name, and S3 keys for the upload test. Set a random `CRON_SECRET` if you want to test the cleanup endpoint.

```powershell
npm run dev:seed
npm run dev
```

Copy only the value after `TEST_TOKEN=` from the seed output. Run the API tests in a second PowerShell window or in Postman while the server is running. The token expires in one hour. After reseeding, restart the server to load the new verification key.

Backend responses include `isError`, `data`, and `message`. Read a successful single result from `data[0]`. Errors return an empty `data` array and include `X-Error-Code` and `X-Request-ID` response headers. The direct PUT uses Cloudflare R2's response format.

## Postman

1. Import [File_Manager_API.postman_collection.json](File_Manager_API.postman_collection.json) in the Postman desktop app.
2. Create and select a local Postman environment. Set `test_token` to the token from the seed command and `cron_secret` to the value in `.env.local` if testing cleanup. Keep these values and the generated upload URL private.
3. Create the collection's default 17-byte test file with the following command. To use your own file, set the collection variables `file_name`, `file_size_bytes`, and `file_content_type` to match it.

   ```powershell
   $sample = Join-Path $env:TEMP 'filemanager-smoke.txt'
   [IO.File]::WriteAllText($sample, 'filemanager-smoke')
   $sample
   ```

4. Send **Init upload**. It saves the upload ID, signed URL, and required headers into your selected environment. Use **Get upload status** to see `PENDING`. Send **Renew upload URL** whenever you need a fresh URL for a pending upload.
5. Open **PUT file to R2** and select the file under **Body → binary**. Send it, then send **Complete upload**. Expect `COMPLETED` and a `nodeId`. Repeat completion to check that you get the same `nodeId`.
6. Send **Init upload** again before testing **Abort a separate pending upload**. The cleanup route uses the cron secret and may return `cleaned: 0` while the signed URL and cleanup grace period are still active.

## cURL from PowerShell

Copy this block into a second PowerShell window. Set the token before running it.

```powershell
$api = 'http://localhost:3000/api/v1'
$token = '<paste the TEST_TOKEN value>'
$auth = "Authorization: Bearer $token"

$sample = Join-Path $env:TEMP 'filemanager-smoke.txt'
[IO.File]::WriteAllText($sample, 'filemanager-smoke')
$file = Get-Item -LiteralPath $sample
$body = @{
    name = $file.Name
    parentId = $null
    sizeBytes = $file.Length.ToString()
    contentType = 'text/plain'
} | ConvertTo-Json -Compress

function New-TestUpload {
    param([string]$IdempotencyKey)
    $response = $body | curl.exe --silent --show-error --fail-with-body -X POST "$api/uploads/init" -H $auth -H 'Content-Type: application/json' -H "Idempotency-Key: $IdempotencyKey" --data-binary '@-'
    if ($LASTEXITCODE -ne 0) { throw ($response -join [Environment]::NewLine) }
    ($response | ConvertFrom-Json).data[0]
}

# Start an upload and check its status.
$upload = New-TestUpload ([guid]::NewGuid().ToString())
$id = $upload.uploadId
curl.exe --silent --show-error --fail-with-body "$api/uploads/$id" -H $auth

# Renew the signed URL for this same upload.
$renewed = curl.exe --silent --show-error --fail-with-body -X POST "$api/uploads/$id/url" -H $auth
if ($LASTEXITCODE -ne 0) { throw ($renewed -join [Environment]::NewLine) }
$upload = ($renewed | ConvertFrom-Json).data[0]

# Send the bytes directly to R2 with the headers returned by the API.
$headers = $upload.headers
$putArgs = @(
    '--silent', '--show-error', '--fail-with-body', '--upload-file', $file.FullName,
    '-H', "Content-Type: $($headers.'Content-Type')",
    '-H', "Content-Length: $($headers.'Content-Length')",
    '-H', "If-None-Match: $($headers.'If-None-Match')",
    $upload.url
)
curl.exe @putArgs
if ($LASTEXITCODE -ne 0) { throw 'R2 PUT failed. See the response above.' }

# Commit the file and check its final status.
curl.exe --silent --show-error --fail-with-body -X POST "$api/uploads/$id/complete" -H $auth
curl.exe --silent --show-error --fail-with-body "$api/uploads/$id" -H $auth

# Create a separate upload to test cancellation.
$pending = New-TestUpload ([guid]::NewGuid().ToString())
curl.exe --silent --show-error --fail-with-body -X POST "$api/uploads/$($pending.uploadId)/abort" -H $auth
```

To run cleanup, use the same value the local server reads from `.env.local`:

```powershell
$cronSecret = '<paste the CRON_SECRET value>'
curl.exe --silent --show-error --fail-with-body "$api/internal/jobs/run" -H "Authorization: Bearer $cronSecret"
```
