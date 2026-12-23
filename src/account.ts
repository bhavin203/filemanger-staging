import { ApiError, db, folderUsage, input } from './server';
import type { PoolClient } from 'pg';

// Both provider columns are unique individually. Keep the first account's folder
// when the other provider later issues the same subject to a different user.
export async function storageFolder(userId: string, client: Pick<PoolClient, 'query'> = db) {
  const { rows: [user] } = await client.query(`
    SELECT COALESCE(u.apple_sub,u.google_sub) AS authid,
      EXISTS (
        SELECT 1 FROM users other
        WHERE (other.apple_sub=u.google_sub OR other.google_sub=u.apple_sub)
          AND (COALESCE(other.created_at,'-infinity'),other.id)
            < (COALESCE(u.created_at,'-infinity'),u.id)
      ) AS duplicate
    FROM users u WHERE u.id=$1`, [userId]);
  if (!user) throw new ApiError(404, 'NOT_FOUND', 'User not found.');
  if (!user.authid) return `user_~${userId}`;
  const suffix = user.duplicate ? `~${userId}` : '';
  return `user_${encodeURIComponent(user.authid)}${suffix}`;
}

export function validateUploadPrefix(prefix: string) {
  if (Buffer.byteLength(prefix) + 37 > 1024) {
    throw new ApiError(400, 'FOLDER_PATH_TOO_LONG', 'The folder path is too long for storage.');
  }
}

export async function uploadStoragePrefix(userId: string, parentId: string | null, client: PoolClient) {
  const root = await storageFolder(userId, client);
  if (!parentId) return root;

  const { rows: [folder] } = await client.query<{ names: string[] }>(`
    WITH RECURSIVE ancestors AS (
      SELECT id, parent_id, ARRAY[id] AS ids, ARRAY[name] AS names
      FROM nodes WHERE id=$1 AND user_id=$2 AND kind='FOLDER' AND state='ACTIVE'
      UNION ALL
      SELECT parent.id, parent.parent_id, ancestors.ids || parent.id, parent.name || ancestors.names
      FROM ancestors JOIN nodes AS parent ON parent.id=ancestors.parent_id
      WHERE parent.user_id=$2 AND parent.kind='FOLDER' AND parent.state='ACTIVE'
        AND parent.id <> ALL(ancestors.ids)
    )
    SELECT names FROM ancestors WHERE parent_id IS NULL`, [parentId, userId]);
  if (!folder || folder.names.some(name => !input.shape.name.safeParse(name).success)) {
    throw new ApiError(404, 'PARENT_NOT_FOUND', 'Folder not found.');
  }
  return [root, ...folder.names].join('/');
}

export async function atomic<T>(work:(c:PoolClient)=>Promise<T>) {
  const c=await db.connect();
  try {
    await c.query('BEGIN');
    const result=await work(c);
    await c.query('COMMIT');
    return result;
  } catch(e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
}

export async function account(user:string) {
  const [folder, { rows: [storage] }, { rows: pending }] = await Promise.all([
    storageFolder(user),
    db.query('SELECT u.product, s.quota_bytes FROM public.storage_accounts s JOIN public.users u ON u.id=s.user_id WHERE s.user_id=$1', [user]),
    db.query(`SELECT object_key, expected_bytes FROM uploads
      WHERE user_id=$1 AND state IN ('PENDING','FINALIZING') AND expires_at>now()`, [user]),
  ]);
  if (!storage) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Storage account unavailable.');
  const reservations = new Map(pending.map(row => [row.object_key, BigInt(row.expected_bytes)]));
  const { bytes, files, reserved } = await folderUsage(folder, reservations);
  const remaining = BigInt(storage.quota_bytes) - bytes - reserved;
  return {
    storageFolder: folder,
    totalFiles: String(files),
    product: storage.product,
    quotaBytes: storage.quota_bytes,
    usedBytes: String(bytes),
    usedMB: Number(bytes) / 1_000_000,
    reservedBytes: String(reserved),
    availableBytes: String(remaining > 0n ? remaining : 0n),
    uploadAllowed: remaining > 0n,
  };
}

export async function limit(bucket:string,max:number) {
  const r=await db.query(`INSERT INTO api_limits VALUES($1,1,now()+interval '1 minute')
    ON CONFLICT(bucket) DO UPDATE SET hits=CASE WHEN api_limits.reset_at<=now() THEN 1 ELSE api_limits.hits+1 END,
    reset_at=CASE WHEN api_limits.reset_at<=now() THEN excluded.reset_at ELSE api_limits.reset_at END RETURNING hits`,[bucket]);
  if(r.rows[0].hits>max) throw new ApiError(429,'RATE_LIMIT','Try again in a minute.');
}

export async function body(req:Request) {
  const reader=req.body?.getReader();
  const chunks:Uint8Array[]=[];
  let bytes=0;
  while(reader){
    const part=await reader.read();
    if(part.done) break;
    bytes+=part.value.length;
    if(bytes>131072){await reader.cancel();throw new ApiError(413,'TOO_LARGE','Request too large.')}
    chunks.push(part.value);
  }
  try{return JSON.parse(Buffer.concat(chunks).toString()) as unknown}
  catch{throw new ApiError(400,'INVALID_INPUT','Expected JSON.')}
}
