import { db, remove, failure, json, ApiError } from '../../../../../../src/server';
export const runtime='nodejs';
export async function GET(req:Request) {
  try { if(!process.env.CRON_SECRET || req.headers.get('authorization')!==`Bearer ${process.env.CRON_SECRET}`) throw new ApiError(401,'UNAUTHORIZED','Unauthorized.');
    const candidates = await db.query(
      `WITH eligible AS (
        SELECT id FROM uploads
        WHERE (state='CLEANUP_PENDING'
          OR (state IN ('PENDING','FINALIZING') AND expires_at<=clock_timestamp()
              AND (finalization_lease_until IS NULL OR finalization_lease_until<=clock_timestamp())))
          AND last_url_expires_at<=clock_timestamp()-interval '1 hour'
        ORDER BY created_at LIMIT 50 FOR UPDATE SKIP LOCKED
      )
      UPDATE uploads u SET state='CLEANUP_PENDING', finalization_token=NULL, finalization_lease_until=NULL
      FROM eligible WHERE u.id=eligible.id RETURNING u.id,u.user_id,u.object_key`,
    );
    let cleaned = 0;
    let failed = 0;
    for (const upload of candidates.rows) {
      try {
        await remove(upload.object_key);
        const client = await db.connect();
        try {
          await client.query('BEGIN');
          const account = await client.query('SELECT 1 FROM storage_accounts WHERE user_id=$1 FOR UPDATE', [upload.user_id]);
          if (!account.rowCount) throw Error('Missing storage account');
          const result = await client.query(
            "UPDATE uploads SET state='ABORTED' WHERE id=$1 AND state='CLEANUP_PENDING' RETURNING expected_bytes",
            [upload.id],
          );
          if (result.rowCount) {
            await client.query('UPDATE storage_accounts SET reserved_bytes=reserved_bytes-$2 WHERE user_id=$1', [upload.user_id, result.rows[0].expected_bytes]);
          }
          await client.query('COMMIT');
          if (result.rowCount) cleaned++;
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      } catch {
        failed++;
      }
    }
    if (failed) throw new ApiError(503, 'CLEANUP_FAILED', 'Some uploads could not be cleaned up. Please retry.');
    return json({ cleaned, failed });
  } catch(e) { return failure(e); }
}
