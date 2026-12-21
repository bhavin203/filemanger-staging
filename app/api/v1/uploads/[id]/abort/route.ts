import { db, owner, failure, json, ApiError } from '../../../../../../src/server';
import { z } from 'zod';

export const runtime = 'nodejs';

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await owner(req);
    const { id } = await params;
    if (!z.uuid().safeParse(id).success) throw new ApiError(404, 'NOT_FOUND', 'Upload not found.');
    const result = await db.query(
      "UPDATE uploads SET state='CLEANUP_PENDING' WHERE id=$1 AND user_id=$2 AND state='PENDING' RETURNING state",
      [id, user],
    );
    if (result.rowCount) return json({ state: 'CLEANUP_PENDING' });
    const existing = await db.query('SELECT state FROM uploads WHERE id=$1 AND user_id=$2', [id, user]);
    const state = existing.rows[0]?.state;
    if (!state) throw new ApiError(404, 'NOT_FOUND', 'Upload not found.');
    if (state === 'CLEANUP_PENDING' || state === 'ABORTED') return json({ state });
    throw new ApiError(409, 'UPLOAD_NOT_PENDING', 'Upload cannot be aborted.');
  } catch (error) {
    return failure(error);
  }
}
