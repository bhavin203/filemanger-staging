import { completeUpload } from '../../../../../../src/uploads';
import { z } from 'zod';
import { owner, failure, ApiError } from '../../../../../../src/server';

export const runtime = 'nodejs';

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await owner(req);
    const { id } = await params;
    if (!z.uuid().safeParse(id).success) throw new ApiError(404, 'NOT_FOUND', 'Upload not found.');

    return await completeUpload(user, id);
  } catch (error) { return failure(error); }
}
