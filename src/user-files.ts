import { z } from 'zod';
import { account, body } from './account';
import { ApiError, db, failure, json, owner, signedGet } from './server';

const fileNotFound = () => new ApiError(404, 'NOT_FOUND', 'File not found.');
const previewContentTypes = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif',
  'image/heic', 'image/heif', 'image/bmp', 'image/tiff',
]);

type ListedFile = {
  id: string;
  name: string;
  parentId: string | null;
  sizeBytes: string | null;
  contentType: string | null;
  createdAt: number;
  objectKey: string | null;
};

async function currentUser(req: Request) {
  const userId = await owner(req);
  const { rows: [user] } = await db.query(`
    SELECT id, email, user_type, created_at, updated_at, apple_sub, google_sub
    FROM users WHERE id=$1`, [userId]);
  const authid = user?.apple_sub ?? user?.google_sub ?? null;
  const requestedId = new URL(req.url).searchParams.get('authid');
  if (!user || (requestedId !== null && requestedId !== authid)) {
    throw new ApiError(404, 'NOT_FOUND', 'User not found.');
  }
  return {
    id: userId, authid, email: user.email, user_type: user.user_type,
    provider: user.apple_sub ? 'apple' : user.google_sub ? 'google' : null,
    createdAt: user.created_at, updatedAt: user.updated_at,
  };
}

export async function getUserDetails(req: Request) {
  try {
    const user = await currentUser(req);
    return json({ ...user, ...await account(user.id) });
  } catch (error) { return failure(error); }
}

export async function listFiles(req: Request) {
  try {
    const user = await currentUser(req);
    const params = new URL(req.url).searchParams;
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(100),
      parentId: z.uuid().nullable(),
      cursor: z.uuid().nullable(),
    }).safeParse({ limit: params.get('limit') ?? 50, parentId: params.get('parentId'), cursor: params.get('cursor') });
    if (!query.success) throw new ApiError(400, 'INVALID_INPUT', 'Invalid limit, parentId or cursor.');
    const { limit, cursor, parentId } = query.data;
    const { rows: [page] } = await db.query<{ total: string; files: ListedFile[] }>(`
      SELECT
        (SELECT count(*)::text FROM nodes
         WHERE user_id=$1 AND kind='FILE' AND state='ACTIVE' AND ($4::uuid IS NULL OR parent_id=$4)) AS total,
        COALESCE((
          SELECT json_agg(page ORDER BY page.id)
          FROM (
            SELECT id, name, parent_id AS "parentId", size_bytes::text AS "sizeBytes",
              content_type AS "contentType", floor(extract(epoch FROM created_at)) AS "createdAt",
              object_key AS "objectKey"
            FROM nodes
            WHERE user_id=$1 AND kind='FILE' AND state='ACTIVE'
              AND ($4::uuid IS NULL OR parent_id=$4)
              AND ($2::uuid IS NULL OR id>$2)
            ORDER BY id LIMIT $3
          ) page
        ), '[]'::json) AS files`, [user.id, cursor, limit + 1, parentId]);
    const hasMore = page.files.length > limit;
    const files = await Promise.all(page.files.slice(0, limit).map(async ({ objectKey, ...file }) => {
      const mimeType = file.contentType?.split(';', 1)[0].trim().toLowerCase();
      const previewImageUrl = objectKey && mimeType && previewContentTypes.has(mimeType)
        ? await signedGet(objectKey, mimeType)
        : '';
      return { ...file, previewImageUrl };
    }));
    return json({ files, totalFiles: page.total, nextCursor: hasMore ? files.at(-1)?.id : null });
  } catch (error) { return failure(error); }
}

export async function downloadFile(req: Request) {
  try {
    const user = await currentUser(req);
    const input = z.union([
      z.object({ fileId: z.uuid(), fileName: z.never().optional() }),
      z.object({ fileName: z.string().min(1).max(255), fileId: z.never().optional() }),
    ]);
    const parsed = input.safeParse(await body(req));
    if (!parsed.success) {
      throw new ApiError(400, 'INVALID_INPUT', 'Provide either fileId or fileName.');
    }
    const { fileId, fileName } = parsed.data;
    const { rows } = await db.query(`
      SELECT id,name,object_key FROM nodes
      WHERE user_id=$1 AND kind='FILE' AND state='ACTIVE' AND object_key IS NOT NULL
        AND ${fileId ? 'id' : 'name'}=$2 LIMIT 2`,
    [user.id, fileId ?? fileName]);
    if (!rows.length) throw fileNotFound();
    if (rows.length > 1) throw new ApiError(409, 'AMBIGUOUS_FILE_NAME', 'Multiple files have that name. Use fileId from the file list.');
    const file = rows[0];
    const expiresAt = new Date(Date.now() + 300_000);
    return json({ fileId: file.id, fileName: file.name, method: 'GET', url: await signedGet(file.object_key), expiresAt });
  } catch (error) { return failure(error); }
}
