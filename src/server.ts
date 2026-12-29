import { Pool } from 'pg';
import { jwtVerify, importSPKI } from 'jose';
import { S3Client, PutObjectCommand, HeadObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, paginateListObjectsV2 } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';

export const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 5, ssl: { rejectUnauthorized: true } });
const r2 = new S3Client({ region: 'auto', endpoint: process.env.R2_ENDPOINT, credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID ?? '', secretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? '' }, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
const bucket = process.env.R2_BUCKET ?? '';
export const input = z.object({ name: z.string().min(1).max(255).refine(x => x.trim() !== '' && x !== '.' && x !== '..' && !/[\\/\u0000-\u001f\u007f]/u.test(x)), parentId: z.uuid().nullable().default(null), sizeBytes: z.string().regex(/^[1-9]\d{0,9}$/).transform(BigInt).refine(x => x <= 5_000_000_000n), contentType: z.string().min(1).max(200).regex(/^[\x20-\x7e]+$/), replaceFileId: z.null().optional(), expectedRevision: z.null().optional() });
export class ApiError extends Error { constructor(public status: number, public code: string, message: string) { super(message); } }
export function failure(error: unknown, stage?: string): Response {
  const requestId = randomUUID();
  const problem = error instanceof ApiError
    ? error
    : new ApiError(503, 'SERVICE_UNAVAILABLE', 'Please retry later.');
  if (problem.status >= 500) {
    const code = (error as { code?: unknown } | null)?.code;
    // Raw exceptions may include connection strings, SQL parameters or key material.
    const cause = typeof code === 'string' && /^[A-Z0-9_]{3,64}$/.test(code) ? code : undefined;
    console.error(JSON.stringify({ requestId, stage, error: problem.code, cause }));
  }
  return Response.json({ isError: true, data: [], message: problem.message }, {
    status: problem.status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Error-Code': problem.code,
      'X-Request-ID': requestId,
    },
  });
}

function responseValue(value: unknown): unknown {
  if (value === null) return '';
  if (value instanceof Date) return Math.floor(value.getTime() / 1000);
  if (Array.isArray(value)) return value.map(responseValue);
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, responseValue(item)]));
  }
  return value;
}

export function json(data: unknown, status = 200): Response {
  const items = Array.isArray(data) ? data : data == null ? [] : [data];
  return Response.json({ isError: false, data: responseValue(items), message: 'Success.' }, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
export function jwtSetting(name: string) {
  const value = process.env[name]?.trim().replace(/^(['"])([\s\S]*)\1$/, '$2').trim();
  if (!value) throw new ApiError(503, 'MISSING_' + name, 'Sign in is temporarily unavailable.');
  return value.replace(/\\r\\n|\\n/g, '\n');
}

export async function verificationKey() {
  const pem = jwtSetting('AUTH_JWT_PUBLIC_KEY');
  try {
    return await importSPKI(pem, 'RS256');
  } catch {
    throw new ApiError(503, 'INVALID_JWT_PUBLIC_KEY', 'Sign in is temporarily unavailable.');
  }
}

export async function owner(req: Request): Promise<string> {
  const match = /^Bearer (.+)$/.exec(req.headers.get('authorization') ?? '');
  if (!match) throw new ApiError(401,'UNAUTHORIZED','Sign in required.');
  const issuer = jwtSetting('AUTH_JWT_ISSUER');
  const audience = jwtSetting('AUTH_JWT_AUDIENCE');
  const key = await verificationKey();
  const keyId = process.env.AUTH_JWT_KEY_ID;
  let userId: string;
  let sessionId: string;
  try {
    const { payload, protectedHeader } = await jwtVerify(match[1], key, { algorithms: ['RS256'], issuer, audience, requiredClaims: ['exp', 'sub', 'sid'] });
    if (keyId && keyId !== protectedHeader.kid) throw Error('key ID');
    userId = z.uuid().parse(payload.sub);
    sessionId = z.uuid().parse(payload.sid);
  } catch { throw new ApiError(401,'UNAUTHORIZED','Invalid or expired session.'); }
  const result = await db.query('SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=$1 AND s.user_id=$2 AND s.revoked_at IS NULL AND s.expires_at>now() AND u.status=$3',[sessionId,userId,'ACTIVE']);
  if (!result.rowCount) throw new ApiError(401,'UNAUTHORIZED','Invalid or expired session.');
  return userId;
}
export function hash(x: unknown) { return createHash('sha256').update(JSON.stringify(x)).digest('hex'); }
export function requireStorage() {
  const { R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = process.env;
  if (!bucket || !R2_ENDPOINT || R2_ENDPOINT.includes('//account.r2.') ||
      !R2_ACCESS_KEY_ID || R2_ACCESS_KEY_ID === 'replace-me' ||
      !R2_SECRET_ACCESS_KEY || R2_SECRET_ACCESS_KEY === 'replace-me') {
    throw new ApiError(503, 'R2_NOT_CONFIGURED', 'Configure the R2 endpoint, bucket and access keys on the server.');
  }
}

export async function folderUsage(folder: string, reservations: Map<string, bigint>) {
  requireStorage();
  const prefix = folder + '/';
  let bytes = 0n;
  let files = 0n;
  let reserved = 0n;
  for (const size of reservations.values()) reserved += size;
  try {
    const pages = paginateListObjectsV2({ client: r2 }, { Bucket: bucket, Prefix: prefix });
    for await (const page of pages) {
      for (const object of page.Contents ?? []) {
        const key = object.Key;
        if (!key?.startsWith(prefix) || (key.endsWith('/') && object.Size === 0)) continue;
        if (object.Size === undefined) throw new Error('Missing object size');
        bytes += BigInt(object.Size);
        files++;
        // Direct uploads can reach R2 before the client finalizes them.
        reserved -= reservations.get(key) ?? 0n;
      }
    }
  } catch {
    throw new ApiError(502, 'R2_LIST_FAILED', 'Could not read storage usage from R2.');
  }
  return { bytes, files, reserved };
}

export async function putFile(key: string, bytes: Buffer, contentType: string) {
  await r2.send(new PutObjectCommand({
    Bucket: bucket, Key: key, Body: bytes, ContentLength: bytes.length, ContentType: contentType, IfNoneMatch: '*',
  }));
}

export async function issueUploadUrl(userId: string, uploadId: string) {
  requireStorage();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT *, clock_timestamp() AS signing_time FROM uploads WHERE id=$1 AND user_id=$2 FOR UPDATE', [uploadId, userId]);
    const upload = result.rows[0];
    if (!upload) throw new ApiError(404,'NOT_FOUND','Upload not found.');
    if (upload.state !== 'PENDING' || upload.expires_at <= upload.signing_time) throw new ApiError(410,'UPLOAD_EXPIRED','Upload is unavailable.');
    const available = await client.query(
      'SELECT 1 FROM storage_accounts WHERE user_id=$1 AND reserved_bytes >= $2 AND used_bytes + $2 <= quota_bytes',
      [userId, upload.expected_bytes],
    );
    if (!available.rowCount) throw new ApiError(403, 'QUOTA_EXCEEDED', 'Cloud storage quota exceeded.');

    const signingDate = new Date(Math.floor(upload.signing_time.getTime() / 1000) * 1000);
    const expiresIn = Math.min(900, Math.floor((upload.expires_at.getTime() - signingDate.getTime()) / 1000));
    if (expiresIn < 1) throw new ApiError(410,'UPLOAD_EXPIRED','Upload is unavailable.');
    const urlExpiresAt = new Date(signingDate.getTime() + expiresIn * 1000);
    const headers = { 'Content-Type': upload.content_type, 'Content-Length': String(upload.expected_bytes), 'If-None-Match': '*' };
    const url = await getSignedUrl(r2, new PutObjectCommand({ Bucket: bucket, Key: upload.object_key, ContentType: headers['Content-Type'], ContentLength: Number(upload.expected_bytes), IfNoneMatch: '*' }), {
      signingDate, expiresIn, signableHeaders: new Set(['content-type','content-length','if-none-match']),
    });
    await client.query('UPDATE uploads SET last_url_expires_at=GREATEST(last_url_expires_at,$2) WHERE id=$1', [uploadId, urlExpiresAt]);
    await client.query('COMMIT');
    return { ...uploadView(upload), method: 'PUT', url, headers, urlExpiresAt };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}
export async function head(key:string) { return r2.send(new HeadObjectCommand({Bucket:bucket,Key:key})); }
export async function remove(key:string) { return r2.send(new DeleteObjectCommand({Bucket:bucket,Key:key})); }

export async function removeObjects(keys: string[]) {
  if (!keys.length) return;
  requireStorage();
  try {
    for (let offset = 0; offset < keys.length; offset += 1000) {
      const { Errors } = await r2.send(new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: {
          Objects: keys.slice(offset, offset + 1000).map(Key => ({ Key })),
          Quiet: true,
        },
      }));
      if (Errors?.length) throw new Error('R2 could not delete every object');
    }
  } catch {
    throw new ApiError(502, 'R2_DELETE_FAILED', 'Could not delete all objects from storage. Retry the same selection.');
  }
}

export function attachmentDisposition(fileName: string) {
  const encoded = encodeURIComponent(fileName)
    .replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
  return `attachment; filename*=UTF-8''${encoded}`;
}

export async function readObjectStream(key: string, abortSignal: AbortSignal) {
  const { Body, ContentLength } = await r2.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal });
  if (!Body) throw new ApiError(502, 'R2_READ_FAILED', 'Could not read the file from storage.');
  return { stream: Body.transformToWebStream(), size: ContentLength };
}

export async function signedGet(
  key: string,
  previewContentType?: string,
  options?: { signingDate: Date; expiresIn: number; fileName: string },
) {
  const disposition = previewContentType ? 'inline'
    : options ? attachmentDisposition(options.fileName) : 'attachment';
  return getSignedUrl(r2, new GetObjectCommand({
    Bucket: bucket,
    Key: key,
    ResponseContentDisposition: disposition,
    ResponseContentType: previewContentType,
  }), { expiresIn: options?.expiresIn ?? 300, signingDate: options?.signingDate });
}
export function uploadView(row: any) { return { uploadId:row.id,state:row.state,expiresAt:row.expires_at,expectedBytes:String(row.expected_bytes),nodeId:row.node_id }; }
