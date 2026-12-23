import { z } from 'zod';
import { atomic, body } from '../../../../../src/account';
import { ApiError, failure, json, owner } from '../../../../../src/server';

export const runtime = 'nodejs';

const productInput = z.object({
  product: z.string().trim().min(1).max(255).regex(/^[a-z0-9._-]+$/i),
}).strict();

function productQuota(product: string) {
  const id = product.toLowerCase();
  const plans = ['weekly', 'monthly', 'yearly'].filter(plan => id.includes(plan));
  if (plans.length !== 1) {
    throw new ApiError(400, 'INVALID_INPUT', 'Include exactly one plan in the product ID (weekly, monthly or yearly).');
  }
  return plans[0] === 'yearly' ? '25000000000' : '5000000000';
}

export async function POST(req: Request) {
  try {
    const user = await owner(req);
    if (new URL(req.url).searchParams.has('product')) {
      throw new ApiError(400, 'INVALID_INPUT', 'Send product in the JSON body.');
    }
    const parsed = productInput.safeParse(await body(req));
    if (!parsed.success) throw new ApiError(400, 'INVALID_INPUT', 'Provide a product ID such as com.filemanager.yearly.');
    const { product } = parsed.data;
    const quota = productQuota(product);
    await atomic(async client => {
      const profile = await client.query(
        "UPDATE public.users SET product=$2 WHERE id=$1 AND status='ACTIVE'", [user, product],
      );
      if (!profile.rowCount) throw new ApiError(403, 'ACCOUNT_DISABLED', 'Cloud account is disabled.');
      const storage = await client.query(
        'UPDATE public.storage_accounts SET quota_bytes=$2 WHERE user_id=$1 AND used_bytes + reserved_bytes <= $2',
        [user, quota],
      );
      if (!storage.rowCount) {
        throw new ApiError(409, 'QUOTA_CONFLICT', 'Storage is unavailable or used and reserved bytes exceed the requested quota.');
      }
    });
    return json({ product, quotaBytes: quota });
  } catch (error) { return failure(error); }
}
