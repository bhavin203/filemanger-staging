import { createHash, randomUUID } from 'node:crypto';
import { ApiError, db, failure, hash, input, owner, putFile, requireStorage } from '../../../../src/server';
import { completeUpload, reserveUpload } from '../../../../src/uploads';

export const runtime = 'nodejs';

// formData buffers the request. Bound memory even for clients using chunked transfer.
const maxBody = 64 * 1024 * 1024;

async function readForm(req: Request) {
  const contentType = req.headers.get('content-type') ?? '';
  if (!req.body || !/^multipart\/form-data;/i.test(contentType)) {
    throw new ApiError(400, 'INVALID_INPUT', 'Send multipart form-data with one file field.');
  }
  const tooLarge = new ApiError(413, 'TOO_LARGE', 'Use the direct upload flow for larger files.');
  if (Number(req.headers.get('content-length')) > maxBody) throw tooLarge;
  let size = 0;
  const stream = req.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > maxBody) throw tooLarge;
      controller.enqueue(chunk);
    },
  }));
  try {
    return await new Response(stream, { headers: { 'Content-Type': contentType } }).formData();
  } catch {
    if (size > maxBody) throw tooLarge;
    throw new ApiError(400, 'INVALID_INPUT', 'Invalid multipart form-data.');
  }
}

export async function POST(req: Request) {
  try {
    const user = await owner(req);
    const form = await readForm(req);
    const files = form.getAll('file');
    if (!files.length) {
      throw new ApiError(400, 'INVALID_FILE', 'No file field received. Select a local file under the form-data key "file".');
    }
    if (files.length > 1) {
      throw new ApiError(400, 'INVALID_FILE', 'Received multiple entries for "file". Send only one file.');
    }
    const [file] = files;
    if (typeof file === 'string') {
      throw new ApiError(400, 'INVALID_FILE', 'Received text in "file". Choose the File type and select a local file.');
    }
    if (file.size === 0) {
      throw new ApiError(400, 'INVALID_FILE', 'Received a zero-byte file. Re-select a non-empty file from disk.');
    }
    const parsed = input.safeParse({
      name: file.name,
      parentId: form.get('parentId') || null,
      sizeBytes: String(file.size),
      contentType: file.type || 'application/octet-stream',
    });
    if (!parsed.success) throw new ApiError(400, 'INVALID_INPUT', 'Invalid file metadata or parentId.');
    const key = req.headers.get('idempotency-key') ?? randomUUID();
    if (!key || key.length > 128) throw new ApiError(400, 'INVALID_INPUT', 'Invalid Idempotency-Key.');
    requireStorage();
    const bytes = Buffer.from(await file.arrayBuffer());
    const checksum = createHash('sha256').update(bytes).digest('hex');
    const { name, parentId, contentType } = parsed.data;
    const upload = await reserveUpload(user, parsed.data, key, hash({ name, parentId, contentType, checksum }));
    if (upload.state === 'PENDING') {
      if (upload.expires_at <= new Date()) throw new ApiError(410, 'UPLOAD_EXPIRED', 'Upload has expired.');
      try {
        await putFile(upload.object_key, bytes, contentType);
      } catch (error) {
        // A previous attempt with the same content may have already written the object.
        const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (status !== 412) {
          if (!req.headers.has('idempotency-key')) {
            await db.query("UPDATE uploads SET state='CLEANUP_PENDING' WHERE id=$1 AND state='PENDING'", [upload.id]);
          }
          if (status === 403 && error instanceof Error && error.name === 'AccessDenied') {
            throw new ApiError(502, 'R2_ACCESS_DENIED', 'R2 denied the upload. Check Object Read & Write permissions for the configured bucket.');
          }
          throw new ApiError(502, 'UPLOAD_FAILED', 'Could not store the file in R2.');
        }
      }
    }
    return await completeUpload(user, upload.id);
  } catch (error) { return failure(error); }
}
