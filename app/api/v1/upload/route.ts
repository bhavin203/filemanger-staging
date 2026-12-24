import { createHash, randomUUID } from 'node:crypto';
import { S3ServiceException } from '@aws-sdk/client-s3';
import { z } from 'zod';
import { atomic, uploadStoragePrefix, validateUploadPrefix } from '../../../../src/account';
import { ApiError, db, failure, hash, input, json, owner, putFile, requireStorage } from '../../../../src/server';
import { completeUpload, reserveUpload } from '../../../../src/uploads';

export const runtime = 'nodejs';

// formData buffers the request. Bound memory even for clients using chunked transfer.
const maxBody = 64 * 1024 * 1024;
const maxFiles = 1000;

type ReportProgress = (totalFiles: number, uploadedFiles: number) => void;

function fileCounts(totalFiles: number, uploadedFiles: number) {
  return { totalFiles, uploadedFiles, remainingFiles: totalFiles - uploadedFiles };
}

function streamProgress(run: (report: ReportProgress) => Promise<Response>) {
  const encoder = new TextEncoder();
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      function send(event: object) {
        if (!cancelled) controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      }

      void (async () => {
        const response = await run((total, uploaded) => {
          send({ type: 'progress', ...fileCounts(total, uploaded) });
        }).catch(error => failure(error));
        send({
          type: 'result',
          status: response.status,
          errorCode: response.headers.get('X-Error-Code') ?? undefined,
          response: await response.json(),
        });
        if (!cancelled) controller.close();
      })().catch(error => {
        if (!cancelled) controller.error(error);
      });
    },
    cancel() { cancelled = true; },
  });
  return new Response(stream, {
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function uploadError(error: unknown) {
  const denied = error instanceof S3ServiceException && error.name === 'AccessDenied';
  const code = denied ? 'R2_ACCESS_DENIED' : 'UPLOAD_FAILED';
  if (process.env.NODE_ENV === 'development' && error instanceof S3ServiceException) {
    const { httpStatusCode, requestId } = error.$metadata;
    const ray = error.$response?.headers?.['cf-ray'];
    // Only expose the service message and correlation IDs, never the raw SDK response.
    let message = error.message.split('\n')[0].replace(/https?:\/\/\S+/gi, '[URL]');
    for (const secret of [process.env.R2_ACCESS_KEY_ID, process.env.R2_SECRET_ACCESS_KEY]) {
      if (secret) message = message.replaceAll(secret, '[redacted]');
    }
    const details = [
      `R2 PutObject HTTP ${httpStatusCode} ${error.name}: ${message.slice(0, 500)}`,
      requestId && `Request ID: ${requestId}`,
      ray && `CF-Ray: ${ray}`,
    ].filter(Boolean).join(' | ');
    console.error(details);
    return new ApiError(502, code, details);
  }
  return new ApiError(502, code, denied
    ? 'R2 denied the upload. Check Object Read & Write permissions for the configured bucket.'
    : 'Could not store the file in R2.');
}

async function readForm(req: Request) {
  const contentType = req.headers.get('content-type') ?? '';
  if (!req.body || !/^multipart\/form-data;/i.test(contentType)) {
    throw new ApiError(400, 'INVALID_INPUT', 'Send multipart form-data with one or more file fields.');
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

function readFile(entry: FormDataEntryValue, parentId: FormDataEntryValue | null, name?: string) {
  if (typeof entry === 'string') {
    throw new ApiError(400, 'INVALID_FILE', 'Received text in "file". Choose the File type and select a local file.');
  }
  if (entry.size === 0) {
    throw new ApiError(400, 'INVALID_FILE', 'Received a zero-byte file. Re-select a non-empty file from disk.');
  }
  const parsed = input.safeParse({
    name: name ?? entry.name,
    parentId,
    sizeBytes: String(entry.size),
    contentType: entry.type || 'application/octet-stream',
  });
  if (!parsed.success) throw new ApiError(400, 'INVALID_INPUT', 'Invalid file metadata or parentId.');
  return { file: entry, metadata: parsed.data };
}

async function prepareFile(file: File) {
  const bytes = Buffer.from(await file.arrayBuffer());
  return { bytes, checksum: createHash('sha256').update(bytes).digest('hex') };
}

async function putObjectOnce(key: string, bytes: Buffer, contentType: string) {
  try {
    await putFile(key, bytes, contentType);
  } catch (error) {
    // A previous attempt may already have written this object.
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (status !== 412) throw error;
  }
}

async function uploadFile(
  user: string, metadata: z.infer<typeof input>, key: string, bytes: Buffer, checksum: string, retryable: boolean,
) {
  const { name, parentId, contentType } = metadata;
  const upload = await reserveUpload(user, metadata, key, hash({ name, parentId, contentType, checksum }));
  if (upload.state === 'PENDING') {
    if (upload.expires_at <= new Date()) throw new ApiError(410, 'UPLOAD_EXPIRED', 'Upload has expired.');
    try {
      await atomic(async client => {
        const pending = await client.query(`
          SELECT 1 FROM uploads
          WHERE id=$1 AND state='PENDING' AND expires_at>clock_timestamp() FOR UPDATE`, [upload.id]);
        if (pending.rowCount) await putObjectOnce(upload.object_key, bytes, contentType);
      });
    } catch (error) {
      if (!retryable) {
        await db.query("UPDATE uploads SET state='CLEANUP_PENDING' WHERE id=$1 AND state='PENDING'", [upload.id]);
      }
      throw uploadError(error);
    }
  }
  return completeUpload(user, upload.id);
}

function folderId(batch: string, path: string) {
  const digest = hash([batch, path]);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

function planUpload(entries: FormDataEntryValue[], destination: FormDataEntryValue | null) {
  const paths = entries.map(entry => {
    if (typeof entry === 'string') throw new ApiError(400, 'INVALID_FILE', 'Send binary file parts.');
    const parts = entry.name.split('/');
    if (entry.name.length > 4096 || parts.length > 33 ||
        (parts.length > 1 && /^[a-z]:/i.test(entry.name)) || parts.some(part => !input.shape.name.safeParse(part).success)) {
      throw new ApiError(400, 'INVALID_FOLDER', 'Use relative filenames like Vacation/Videos/clip.mp4 for every file.');
    }
    return parts;
  });
  // Keep single-folder response paths and retry keys relative to the selected root.
  const name = paths.every(parts => parts.length > 1 && parts[0] === paths[0][0])
    ? paths[0][0] : null;
  const parent = input.shape.parentId.safeParse(destination);
  if (!parent.success) throw new ApiError(400, 'INVALID_INPUT', 'Invalid parentId.');
  const parentId = parent.data;
  const folders = new Map<string, { name: string; parent: string }>();
  if (name) folders.set('', { name, parent: '' });

  function addDirectories(parts: string[]) {
    let path = '';
    for (const name of parts) {
      const child = path ? `${path}/${name}` : name;
      folders.set(child, { name, parent: path });
      path = child;
    }
    return path;
  }

  const prepared = paths.map((segments, index) => {
    const parts = segments.slice(name ? 1 : 0);
    const path = parts.join('/');
    const fileName = parts.pop()!;
    const directory = addDirectories(parts);
    return { path, directory, ...readFile(entries[index], parentId, fileName) };
  });
  const files = prepared.map(entry => entry.path);
  if (folders.size && (new Set(files).size !== files.length || files.some(path => folders.has(path)))) {
    throw new ApiError(400, 'INVALID_FOLDER', 'A path cannot appear twice or be both a file and a directory.');
  }
  if (folders.size > 1000) throw new ApiError(400, 'INVALID_FOLDER', 'A folder upload supports up to 1000 directories.');
  return { prepared, folders, parentId, name };
}

async function uploadBatch(
  user: string, plan: ReturnType<typeof planUpload>, key: string, retryable: boolean, report?: ReportProgress,
) {
  const { prepared, folders, parentId, name } = plan;
  const hasFolders = folders.size > 0;
  report?.(prepared.length, 0);

  const uploads = [];
  for (const { file, ...entry } of prepared) {
    uploads.push({ ...entry, ...await prepareFile(file) });
  }
  // Retain the existing retry keys for flat and hierarchical requests.
  const batch = hasFolders ? hash([
    user, key, parentId, name, [...folders.keys()].sort(),
    uploads.map(({ path, metadata, checksum }) => [path, metadata.contentType, checksum]),
  ]) : hash(['files', key, parentId, uploads.map(({ metadata, checksum }) =>
    [metadata.name, metadata.contentType, checksum])]);
  const ids = new Map([...folders.keys()].map(path => [path, folderId(batch, path)]));
  if (hasFolders) await atomic(async client => {
    await client.query('SELECT 1 FROM storage_accounts WHERE user_id=$1 FOR UPDATE', [user]);
    const prefix = await uploadStoragePrefix(user, parentId, client);
    const rootPrefix = name ? `${prefix}/${name}` : prefix;
    if (parentId) {
      const parent = await client.query(
        "SELECT 1 FROM nodes WHERE id=$1 AND user_id=$2 AND kind='FOLDER' AND state='ACTIVE' FOR UPDATE",
        [parentId, user],
      );
      if (!parent.rowCount) throw new ApiError(404, 'PARENT_NOT_FOUND', 'Folder not found.');
    }
    for (const [path, folder] of folders) {
      validateUploadPrefix(path ? `${rootPrefix}/${path}` : rootPrefix);
      const id = ids.get(path)!;
      const destination = path ? ids.get(folder.parent) ?? parentId : parentId;
      const result = await client.query(`
        INSERT INTO nodes(id,user_id,parent_id,kind,name) VALUES($1,$2,$3,'FOLDER',$4)
        ON CONFLICT (id) DO UPDATE SET name=nodes.name
        WHERE nodes.user_id=excluded.user_id AND nodes.kind='FOLDER' AND nodes.state='ACTIVE'
          AND nodes.parent_id IS NOT DISTINCT FROM excluded.parent_id AND nodes.name=excluded.name
        RETURNING id`, [id, user, destination, folder.name]);
      if (!result.rowCount) throw new ApiError(409, 'FOLDER_CHANGED', 'A folder from this upload is unavailable.');
    }
  });

  const completed = [];
  for (const [index, { path, directory, metadata, bytes, checksum }] of uploads.entries()) {
    const response = await uploadFile(user, { ...metadata, parentId: ids.get(directory) ?? parentId },
      hash([batch, hasFolders ? path : index]), bytes, checksum, retryable);
    if (!response.ok) return response;
    const { data: [{ nodeId }] } = await response.json();
    completed.push(hasFolders ? { path, nodeId } : { name: metadata.name, nodeId });
    report?.(uploads.length, completed.length);
  }
  return json({ folderId: ids.get(''), state: 'COMPLETED', files: completed, ...fileCounts(uploads.length, completed.length) });
}

export async function POST(req: Request) {
  try {
    const user = await owner(req);
    const form = await readForm(req);
    const suppliedKey = req.headers.get('idempotency-key');
    const key = suppliedKey ?? randomUUID();
    if (!key || key.length > 128) throw new ApiError(400, 'INVALID_INPUT', 'Invalid Idempotency-Key.');
    const retryable = suppliedKey !== null;
    const wantsProgress = new URL(req.url).searchParams.get('progress') === '1';
    if (form.has('folder')) {
      throw new ApiError(400, 'INVALID_FOLDER', 'Remove the folder field. Send relative paths in file part filenames.');
    }

    const files = form.getAll('file');
    if (!files.length) {
      throw new ApiError(400, 'INVALID_FILE', 'No file field received. Select a local file under the form-data key "file".');
    }
    if (files.length > maxFiles) throw new ApiError(400, 'INVALID_FILE', `Send up to ${maxFiles} files per request.`);
    const plan = planUpload(files, form.get('parentId') || null);
    requireStorage();
    if (!plan.folders.size && plan.prepared.length === 1) {
      const [{ file, metadata }] = plan.prepared;
      const { bytes, checksum } = await prepareFile(file);
      return await uploadFile(user, metadata, key, bytes, checksum, retryable);
    }

    const run = (report?: ReportProgress) => uploadBatch(user, plan, key, retryable, report);
    return wantsProgress ? streamProgress(run) : await run();
  } catch (error) { return failure(error); }
}
