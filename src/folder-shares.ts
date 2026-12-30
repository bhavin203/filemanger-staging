import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { body } from './account';
import { ApiError, db, failure, json, owner, requireStorage, signedGet } from './server';

type ShareContext = { params: Promise<{ token: string }> };
type SharedFolder = { id: string; name: string; parentId: string | null };
type SharedEntry = {
  id: string;
  name: string;
  kind: 'FILE' | 'FOLDER';
  sizeBytes: string | null;
  contentType: string | null;
};
type SharedFile = Omit<SharedEntry, 'kind'>;

const defaultFolderShareSeconds = 7 * 86_400;
const folderShareInput = z.object({
  folderId: z.uuid(),
  expiresInSeconds: z.number().int().min(60).max(30 * 86_400).default(defaultFolderShareSeconds),
}).strict();
const shareInput = z.union([z.object({ id: z.uuid() }).strict(), folderShareInput]);
const browseQuery = z.object({
  parentId: z.uuid().nullable(),
  cursor: z.uuid().nullable(),
  limit: z.coerce.number().int().min(1).max(100),
});
const downloadInput = z.object({ fileId: z.uuid() }).strict();

const shareNotFound = () => new ApiError(404, 'NOT_FOUND', 'Shared folder or item not found.');

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function shareTokenHash(token: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw shareNotFound();
  return hashToken(token);
}

// Walk from the requested item up to the selected share root. An inactive
// ancestor or an ancestor owned by another account breaks the chain.
const accessibleItem = `
  WITH RECURSIVE share AS (
    SELECT s.folder_id, s.user_id, s.expires_at
    FROM folder_shares s JOIN nodes root ON root.id=s.folder_id AND root.user_id=s.user_id
    WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
      AND root.state='ACTIVE' AND (root.kind='FOLDER' OR root.object_key IS NOT NULL)
  ), ancestors AS (
    SELECT n.id, n.parent_id
    FROM share s JOIN nodes n ON n.id=COALESCE($2::uuid,s.folder_id) AND n.user_id=s.user_id
    WHERE n.state='ACTIVE'
    UNION
    SELECT n.id, n.parent_id
    FROM ancestors a JOIN nodes n ON n.id=a.parent_id
    JOIN share s ON s.user_id=n.user_id AND a.id<>s.folder_id
    WHERE n.kind='FOLDER' AND n.state='ACTIVE'
  ), accessible AS (
    SELECT n.*, s.folder_id, s.expires_at
    FROM share s JOIN nodes n ON n.id=COALESCE($2::uuid,s.folder_id) AND n.user_id=s.user_id
    WHERE EXISTS (SELECT 1 FROM ancestors a WHERE a.id=s.folder_id)
  )`;

async function makeShare(userId: string, item: { id: string; kind: SharedEntry['kind'] }, expiresInSeconds: number, requestUrl: string) {
  const shareId = randomUUID();
  const token = randomBytes(32).toString('base64url');
  const shareUrl = new URL(`/s/${token}`, process.env.SHARE_BASE_URL || requestUrl).href;
  const downloadUrl = item.kind === 'FILE' ? `${shareUrl}/download/${item.id}` : `${shareUrl}/download`;
  // The existing folder_id foreign key points to a node of either kind.
  const { rows: [share] } = await db.query<{ expiresAt: Date }>(`
    INSERT INTO folder_shares (id, folder_id, user_id, token_hash, expires_at)
    SELECT $1, id, user_id, $4, clock_timestamp() + $5::int * interval '1 second'
    FROM nodes WHERE id=$2 AND user_id=$3 AND kind=$6 AND state='ACTIVE'
      AND (kind='FOLDER' OR object_key IS NOT NULL)
    RETURNING expires_at AS "expiresAt"`, [shareId, item.id, userId, hashToken(token), expiresInSeconds, item.kind]);
  if (!share) throw new ApiError(404, 'NOT_FOUND', item.kind === 'FILE' ? 'File not found.' : 'Folder not found.');
  return {
    shareId, shareUrl, downloadUrl, apiPath: `/api/v1/shares/${token}`, expiresAt: share.expiresAt,
  };
}

export async function createFolderShare(req: Request) {
  try {
    const userId = await owner(req);
    const parsed = shareInput.safeParse(await body(req));
    if (!parsed.success) {
      throw new ApiError(400, 'INVALID_INPUT', 'Provide the selected item UUID in id.');
    }
    if ('folderId' in parsed.data) {
      const { folderId, expiresInSeconds } = parsed.data;
      const share = await makeShare(userId, { id: folderId, kind: 'FOLDER' }, expiresInSeconds, req.url);
      return json({ folderId, ...share }, 201);
    }

    const { rows: [item] } = await db.query<{
      id: string; kind: SharedEntry['kind']; name: string;
    }>(`
      SELECT id,kind,name FROM nodes
      WHERE id=$1 AND user_id=$2 AND state='ACTIVE'
        AND (kind='FOLDER' OR object_key IS NOT NULL)`, [parsed.data.id, userId]);
    if (!item) throw new ApiError(404, 'NOT_FOUND', 'File or folder not found.');
    return json({ ...item, ...await makeShare(userId, item, defaultFolderShareSeconds, req.url) }, 201);
  } catch (error) { return failure(error); }
}

export async function revokeFolderShare(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const userId = await owner(req);
    const { id } = await params;
    if (!z.uuid().safeParse(id).success) throw shareNotFound();
    const result = await db.query(`
      UPDATE folder_shares SET revoked_at=COALESCE(revoked_at,clock_timestamp())
      WHERE id=$1 AND user_id=$2`, [id, userId]);
    if (!result.rowCount) throw shareNotFound();
    return json({ shareId: id, revoked: true });
  } catch (error) { return failure(error); }
}

export async function readSharedItem(token: string, parentId: unknown, cursor: unknown, rawLimit: unknown = 50) {
  const tokenHash = shareTokenHash(token);
  const parsed = browseQuery.safeParse({ parentId, cursor, limit: rawLimit });
  if (!parsed.success) throw new ApiError(400, 'INVALID_INPUT', 'Invalid limit, parentId or cursor.');
  const { limit } = parsed.data;
  const { rows: [page] } = await db.query<{
    rootFolderId: string;
    folder: SharedFolder | null;
    file: SharedFile | null;
    entries: SharedEntry[];
    expiresAt: Date;
  }>(`${accessibleItem}
    SELECT f.folder_id AS "rootFolderId", f.expires_at AS "expiresAt",
      CASE WHEN f.kind='FOLDER' THEN json_build_object('id', f.id, 'name', f.name, 'parentId',
        CASE WHEN f.id<>f.folder_id THEN f.parent_id END) END AS folder,
      CASE WHEN f.kind='FILE' THEN json_build_object('id', f.id, 'name', f.name,
        'sizeBytes', f.size_bytes::text, 'contentType', f.content_type) END AS file,
      COALESCE((
        SELECT json_agg(page ORDER BY page.id)
        FROM (
          SELECT id, name, kind, size_bytes::text AS "sizeBytes", content_type AS "contentType"
          FROM nodes
          WHERE f.kind='FOLDER' AND user_id=f.user_id AND parent_id=f.id AND state='ACTIVE'
            AND ($3::uuid IS NULL OR id>$3)
          ORDER BY id LIMIT $4
        ) page
      ), '[]'::json) AS entries
    FROM accessible f
    WHERE f.kind='FOLDER' OR (f.id=f.folder_id AND $2::uuid IS NULL AND $3::uuid IS NULL)`,
  [tokenHash, parsed.data.parentId, parsed.data.cursor, limit + 1]);
  if (!page) throw shareNotFound();
  const { file, folder, expiresAt, rootFolderId } = page;
  if (file) return { file, expiresAt };
  if (!folder) throw shareNotFound();
  const entries = page.entries.slice(0, limit);
  const nextCursor = page.entries.length > limit ? entries.at(-1)?.id : null;
  return { rootFolderId, folder, expiresAt, entries, nextCursor };
}

export async function getSharedItem(req: Request, { params }: ShareContext) {
  try {
    const { token } = await params;
    const query = new URL(req.url).searchParams;
    return json(await readSharedItem(token, query.get('parentId'), query.get('cursor'), query.get('limit') ?? 50));
  } catch (error) { return failure(error); }
}

export async function readSharedArchive(token: string) {
  const { rows } = await db.query<{
    path: string[];
    kind: 'FILE' | 'FOLDER';
    objectKey: string | null;
  }>(`${accessibleItem}, tree AS (
    SELECT id, user_id, kind, object_key, ARRAY[name] AS path, ARRAY[id] AS visited
    FROM accessible WHERE kind='FOLDER'
    UNION ALL
    SELECT n.id, n.user_id, n.kind, n.object_key, t.path || n.name, t.visited || n.id
    FROM tree t JOIN nodes n ON n.parent_id=t.id AND n.user_id=t.user_id
    WHERE t.kind='FOLDER' AND n.state='ACTIVE' AND NOT n.id=ANY(t.visited)
  )
  SELECT path, kind, object_key AS "objectKey"
  FROM tree ORDER BY cardinality(path), path`, [shareTokenHash(token), null]);
  if (!rows.length) throw shareNotFound();
  return rows;
}

async function sharedDownload(token: string, fileId: string) {
  const { rows: [file] } = await db.query<{
    id: string; name: string; object_key: string; expires_at: Date;
  }>(`${accessibleItem}
    SELECT id,name,object_key,expires_at FROM accessible
    WHERE kind='FILE' AND object_key IS NOT NULL`, [shareTokenHash(token), fileId]);
  if (!file) throw shareNotFound();
  const signingDate = new Date();
  const expiresIn = Math.min(300, Math.floor((file.expires_at.getTime() - signingDate.getTime()) / 1000));
  if (expiresIn < 1) throw shareNotFound();
  requireStorage();
  const url = await signedGet(file.object_key, undefined, { signingDate, expiresIn, fileName: file.name });
  return {
    fileId: file.id, fileName: file.name, method: 'GET', url,
    expiresAt: new Date(signingDate.getTime() + expiresIn * 1000),
  };
}

export async function getSharedDownloadUrl(req: Request, { params }: ShareContext) {
  try {
    const { token } = await params;
    const parsed = downloadInput.safeParse(await body(req));
    if (!parsed.success) throw new ApiError(400, 'INVALID_INPUT', 'Provide fileId.');
    return json(await sharedDownload(token, parsed.data.fileId));
  } catch (error) { return failure(error); }
}

export async function redirectSharedDownload(_req: Request, { params }: { params: Promise<{ token: string; fileId: string }> }) {
  try {
    const { token, fileId } = await params;
    if (!z.uuid().safeParse(fileId).success) throw shareNotFound();
    const { url } = await sharedDownload(token, fileId);
    return new Response(null, {
      status: 303,
      headers: { Location: url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
    });
  } catch (error) { return failure(error); }
}
