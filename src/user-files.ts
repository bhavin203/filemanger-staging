import { z } from 'zod';
import { account, atomic, body } from './account';
import { ApiError, db, failure, json, owner, removeObjects, requireStorage, signedGet } from './server';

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

const deleteInput = z.object({ ids: z.array(z.uuid()).min(1).max(1000) }).strict();

export async function deleteFiles(req: Request) {
  try {
    const user = await currentUser(req);
    const parsed = deleteInput.safeParse(await body(req));
    if (!parsed.success) {
      throw new ApiError(400, 'INVALID_INPUT', 'Provide 1 to 1000 file or folder IDs in ids.');
    }
    const ids = [...new Set(parsed.data.ids.map(id => id.toLowerCase()))];
    const nodes = await atomic(async client => {
      // Serialize tree changes with folder creation, upload reservation and upload completion.
      const account = await client.query('SELECT 1 FROM storage_accounts WHERE user_id=$1 FOR UPDATE', [user.id]);
      if (!account.rowCount) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Storage account unavailable.');

      const { rows: targets } = await client.query<{ id: string; kind: string; object_key: string | null }>(`
        WITH RECURSIVE selected AS (
          SELECT id,kind,object_key FROM nodes
          WHERE user_id=$1 AND id=ANY($2::uuid[]) AND state IN ('ACTIVE','DELETING')
          UNION
          SELECT child.id,child.kind,child.object_key
          FROM selected parent JOIN nodes child ON child.parent_id=parent.id
          WHERE child.user_id=$1 AND parent.kind='FOLDER'
            AND child.state IN ('ACTIVE','DELETING')
        )
        SELECT * FROM selected`, [user.id, ids]);
      const found = new Set(targets.map(row => row.id));
      if (ids.some(id => !found.has(id))) {
        throw new ApiError(404, 'NOT_FOUND', 'One or more files or folders were not found.');
      }

      const targetIds = targets.map(row => row.id);
      const folderIds = targets.filter(row => row.kind === 'FOLDER').map(row => row.id);
      const uploads = await client.query(`
        SELECT 1 FROM uploads WHERE user_id=$1 AND (
          (parent_id=ANY($2::uuid[]) AND state IN ('PENDING','FINALIZING','CLEANUP_PENDING'))
          OR (node_id=ANY($3::uuid[]) AND state='COMPLETED' AND last_url_expires_at>clock_timestamp())
        ) LIMIT 1`, [user.id, folderIds, targetIds]);
      if (uploads.rowCount) {
        throw new ApiError(409, 'UPLOAD_IN_PROGRESS', 'Retry after pending uploads are resolved and upload URLs expire.');
      }
      if (targets.some(row => row.object_key !== null)) requireStorage();

      // Keep the keys until R2 confirms deletion so the same request can be retried.
      await client.query(`
        UPDATE nodes SET state='DELETING'
        WHERE user_id=$1 AND id=ANY($2::uuid[]) AND state='ACTIVE'`, [user.id, targetIds]);
      return targets;
    });

    await removeObjects([...new Set(nodes.flatMap(node => node.object_key === null ? [] : [node.object_key]))]);
    await atomic(async client => {
      await client.query('SELECT 1 FROM storage_accounts WHERE user_id=$1 FOR UPDATE', [user.id]);
      await client.query(`
        WITH deleted AS (
          UPDATE nodes SET state='DELETED'
          WHERE user_id=$1 AND id=ANY($2::uuid[]) AND state='DELETING'
          RETURNING kind,size_bytes
        )
        UPDATE storage_accounts
        SET used_bytes=GREATEST(0, used_bytes - COALESCE(
          (SELECT sum(size_bytes) FROM deleted WHERE kind='FILE'), 0
        ))
        WHERE user_id=$1`, [user.id, nodes.map(node => node.id)]);
    });
    return json({ deletedIds: ids });
  } catch (error) { return failure(error); }
}
