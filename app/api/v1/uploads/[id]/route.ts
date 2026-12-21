import { db, owner, failure, json, ApiError, uploadView } from '../../../../../src/server';
import { z } from 'zod';

export const runtime = 'nodejs';

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await owner(req);
    const { id } = await params;
    if (!z.uuid().safeParse(id).success) throw new ApiError(404, 'NOT_FOUND', 'Upload not found.');
    const result = await db.query('SELECT * FROM uploads WHERE id=$1 AND user_id=$2', [id, user]);
    if (!result.rowCount) throw new ApiError(404, 'NOT_FOUND', 'Upload not found.');
    return json(uploadView(result.rows[0]));
  } catch (error) {
    return failure(error);
  }
}
