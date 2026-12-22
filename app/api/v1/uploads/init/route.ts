import { owner, input, hash, issueUploadUrl, failure, json, ApiError, uploadView, requireStorage } from '../../../../../src/server';
import { reserveUpload } from '../../../../../src/uploads';

export const runtime = 'nodejs';

export async function POST(req: Request) {
  try {
    const user = await owner(req);
    const key = req.headers.get('idempotency-key');
    if (!key || key.length > 128) throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Provide an Idempotency-Key.');
    const parsed = input.safeParse(await req.json().catch(() => undefined));
    if (!parsed.success) throw new ApiError(400, 'INVALID_INPUT', 'Invalid upload metadata.');
    requireStorage();
    const { name, parentId, sizeBytes, contentType } = parsed.data;
    const digest = hash({ name, parentId, sizeBytes: String(sizeBytes), contentType });
    const row = await reserveUpload(user, parsed.data, key, digest);
    if (row.state !== 'PENDING') return json(uploadView(row));
    return json(await issueUploadUrl(user, row.id), 201);
  } catch (error) { return failure(error); }
}
