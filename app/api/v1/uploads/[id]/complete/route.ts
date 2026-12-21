import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db, owner, head, failure, json, ApiError } from '../../../../../../src/server';

export const runtime = 'nodejs';

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await owner(req);
    const { id } = await params;
    if (!z.uuid().safeParse(id).success) throw new ApiError(404, 'NOT_FOUND', 'Upload not found.');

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
      const result = await db.query('SELECT state,node_id FROM uploads WHERE id=$1 AND user_id=$2', [id, user]);
      const existing = result.rows[0];
      if (!existing) throw new ApiError(404, 'NOT_FOUND', 'Upload not found.');
      if (existing.state === 'COMPLETED') return json({ nodeId: existing.node_id, state: 'COMPLETED' });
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
      const account = await client.query('SELECT used_bytes,reserved_bytes FROM storage_accounts WHERE user_id=$1 FOR UPDATE', [user]);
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
      const entitlement = await client.query(
        "SELECT quota_bytes FROM entitlements WHERE user_id=$1 AND status='ACTIVE' AND valid_until>clock_timestamp()",
        [user],
      );
      const parent = current.parent_id ? await client.query(
        "SELECT 1 FROM nodes WHERE id=$1 AND user_id=$2 AND kind='FOLDER' AND state='ACTIVE' FOR SHARE",
        [current.parent_id, user],
      ) : null;

      let rejection: ApiError | undefined;
      if (current.expired) rejection = new ApiError(410, 'UPLOAD_EXPIRED', 'Upload has expired.');
      else if (!matches) rejection = new ApiError(409, 'UPLOAD_MISMATCH', 'Uploaded object does not match declared metadata.');
      else if (!entitlement.rowCount) rejection = new ApiError(403, 'SUBSCRIPTION_REQUIRED', 'Active subscription required.');
      else if (BigInt(storage.used_bytes) + BigInt(current.expected_bytes) > BigInt(entitlement.rows[0].quota_bytes)) {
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
  } catch (error) {
    return failure(error);
  }
}
