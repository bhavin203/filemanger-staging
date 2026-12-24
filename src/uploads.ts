import { randomUUID } from 'node:crypto';
import { atomic, uploadStoragePrefix, validateUploadPrefix } from './account';
import type { z } from 'zod';
import { ApiError, db, failure, head, input, json } from './server';

export async function reserveUpload(user: string, p: z.infer<typeof input>, key: string, digest: string) {
  return atomic(async client => {
    const { rows: [account] } = await client.query(`
      SELECT used_bytes,reserved_bytes,quota_bytes FROM storage_accounts
      WHERE user_id=$1 FOR UPDATE`, [user]);
    if (!account) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Storage account unavailable.');

    const { rows: [previous] } = await client.query(
      'SELECT * FROM uploads WHERE user_id=$1 AND idempotency_key=$2', [user, key],
    );
    if (previous) {
      if (previous.request_hash !== digest) {
        throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'Key was used for another request.');
      }
      return previous;
    }

    const { parentId, name, sizeBytes, contentType } = p;
    if (BigInt(account.used_bytes) + BigInt(account.reserved_bytes) + sizeBytes > BigInt(account.quota_bytes)) {
      throw new ApiError(403, 'QUOTA_EXCEEDED', 'Cloud storage quota exceeded.');
    }
    const prefix = await uploadStoragePrefix(user, parentId, client);
    validateUploadPrefix(prefix);
    const { rows: [pending] } = await client.query(
      "SELECT count(*)::int AS n FROM uploads WHERE user_id=$1 AND state IN ('PENDING','FINALIZING')", [user],
    );
    if (pending.n >= 10) throw new ApiError(429, 'UPLOAD_LIMIT', 'Too many pending uploads.');

    const baseKey = `${prefix}/${randomUUID()}`;
    const namedKey = `${baseKey}_${name}`;
    const objectKey = Buffer.byteLength(namedKey) <= 1024 ? namedKey : baseKey;
    const { rows: [upload] } = await client.query(`
      INSERT INTO uploads(id,user_id,parent_id,name,object_key,expected_bytes,content_type,state,
        expires_at,last_url_expires_at,idempotency_key,request_hash)
      VALUES(gen_random_uuid(),$1,$2,$3,$4,$5,$6,'PENDING',now()+interval '24 hours',now(),$7,$8)
      RETURNING *`, [user, parentId, name, objectKey, String(sizeBytes), contentType, key, digest]);
    await client.query('UPDATE storage_accounts SET reserved_bytes=reserved_bytes+$2 WHERE user_id=$1', [user, String(sizeBytes)]);
    return upload;
  });
}

export async function completeUpload(user: string, id: string) {
  const token = randomUUID();
  const claim = await db.query(
    `UPDATE uploads SET state='FINALIZING', finalization_token=$3,
       finalization_lease_until=clock_timestamp()+interval '2 minutes'
     WHERE id=$1 AND user_id=$2 AND expires_at>clock_timestamp()
       AND (state='PENDING' OR (state='FINALIZING' AND
            (finalization_lease_until IS NULL OR finalization_lease_until<=clock_timestamp())))
     RETURNING object_key, expected_bytes, content_type`,
    [id, user, token],
  );
  const upload = claim.rows[0];
  if (!upload) {
    const result = await db.query(`
      SELECT u.state,u.node_id,n.state AS node_state
      FROM uploads u LEFT JOIN nodes n ON n.id=u.node_id
      WHERE u.id=$1 AND u.user_id=$2`, [id, user]);
    const existing = result.rows[0];
    if (!existing) throw new ApiError(404, 'NOT_FOUND', 'Upload not found.');
    if (existing.state === 'COMPLETED') {
      if (existing.node_state !== 'ACTIVE') throw new ApiError(410, 'FILE_DELETED', 'File is unavailable.');
      return json({ nodeId: existing.node_id, state: 'COMPLETED' });
    }
    throw new ApiError(409, 'UPLOAD_NOT_READY', 'Upload is unavailable or still finalizing.');
  }

  let metadata;
  try {
    metadata = await head(upload.object_key);
  } catch (error) {
    await db.query(
      "UPDATE uploads SET state='PENDING',finalization_token=NULL,finalization_lease_until=NULL WHERE id=$1 AND finalization_token=$2",
      [id, token],
    );
    if ((error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 404) {
      throw new ApiError(409, 'OBJECT_NOT_FOUND', 'Uploaded object is not available yet.');
    }
    throw error;
  }
  const matches = BigInt(metadata.ContentLength ?? -1) === BigInt(upload.expected_bytes)
    && metadata.ContentType === upload.content_type;

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const account = await client.query('SELECT used_bytes,reserved_bytes,quota_bytes FROM storage_accounts WHERE user_id=$1 FOR UPDATE', [user]);
    const result = await client.query(
      `SELECT *, expires_at<=clock_timestamp() AS expired FROM uploads WHERE id=$1 AND finalization_token=$2 AND state='FINALIZING'
       AND finalization_lease_until>clock_timestamp() FOR UPDATE`,
      [id, token],
    );
    const current = result.rows[0];
    if (!current) throw new ApiError(409, 'UPLOAD_NOT_READY', 'Retry upload completion.');
    const storage = account.rows[0];
    if (!storage || BigInt(storage.reserved_bytes) < BigInt(current.expected_bytes)) {
      throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Storage account unavailable.');
    }
    const parent = current.parent_id ? await client.query(
      "SELECT 1 FROM nodes WHERE id=$1 AND user_id=$2 AND kind='FOLDER' AND state='ACTIVE' FOR SHARE",
      [current.parent_id, user],
    ) : null;

    let rejection: ApiError | undefined;
    if (current.expired) rejection = new ApiError(410, 'UPLOAD_EXPIRED', 'Upload has expired.');
    else if (!matches) rejection = new ApiError(409, 'UPLOAD_MISMATCH', 'Uploaded object does not match declared metadata.');
    else if (BigInt(storage.used_bytes) + BigInt(current.expected_bytes) > BigInt(storage.quota_bytes)) {
      rejection = new ApiError(403, 'QUOTA_EXCEEDED', 'Cloud storage quota exceeded.');
    } else if (parent && !parent.rowCount) rejection = new ApiError(409, 'PARENT_CHANGED', 'Destination folder is unavailable.');
    if (rejection) {
      await client.query("UPDATE uploads SET state='CLEANUP_PENDING',finalization_token=NULL,finalization_lease_until=NULL WHERE id=$1", [id]);
      await client.query('COMMIT');
      return failure(rejection);
    }

    const nodeId = randomUUID();
    await client.query(
      "INSERT INTO nodes(id,user_id,parent_id,kind,name,object_key,size_bytes,content_type) VALUES($1,$2,$3,'FILE',$4,$5,$6,$7)",
      [nodeId, user, current.parent_id, current.name, current.object_key, current.expected_bytes, current.content_type],
    );
    await client.query('UPDATE storage_accounts SET reserved_bytes=reserved_bytes-$2,used_bytes=used_bytes+$2 WHERE user_id=$1', [user, current.expected_bytes]);
    await client.query("UPDATE uploads SET state='COMPLETED',node_id=$2,finalization_token=NULL,finalization_lease_until=NULL WHERE id=$1", [id, nodeId]);
    await client.query('COMMIT');
    return json({ nodeId, state: 'COMPLETED' });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
