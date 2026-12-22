import { z } from 'zod';
import { atomic, body, limit } from './account';
import { issueTokens } from './auth';
import { ApiError, failure, json } from './server';

const loginInput = z.object({
  provider: z.enum(['apple', 'google']),
  authid: z.string().regex(/^[A-Za-z0-9_.-]{1,255}$/).refine(id => id !== '.' && id !== '..'),
  email: z.union([z.email(), z.literal('')]).nullish(),
  user_type: z.string().trim().min(1).max(32).optional(),
}).strict();

export async function login(req: Request) {
  let stage = 'login.rate_limit';
  try {
    await limit('login:' + (req.headers.get('x-vercel-forwarded-for') ?? 'local'), 30);
    stage = 'login.input';
    const input = loginInput.safeParse(await body(req));
    if (!input.success) throw new ApiError(400, 'INVALID_INPUT', 'Provide provider and authid. Check optional email and user_type.');
    const { provider, authid, email, user_type } = input.data;
    const quota = process.env.CLOUD_QUOTA_BYTES?.trim() || '5000000000';
    if (!/^[1-9]\d{0,17}$/.test(quota)) throw new ApiError(503, 'INVALID_CLOUD_QUOTA_BYTES', 'Storage configuration unavailable.');
    // Only the fixed provider mapping supplies SQL identifiers.
    const column = provider === 'apple' ? 'apple_sub' : 'google_sub';
    stage = 'login.user';
    return json(await atomic(async client => {
      const { rows: [user] } = await client.query(`
        INSERT INTO users(id,${column},email,user_type,created_at,updated_at)
        VALUES(gen_random_uuid(),$1,$2,COALESCE($3,'user'),now(),now())
        ON CONFLICT(${column}) DO UPDATE SET
          email=COALESCE(excluded.email,users.email),
          user_type=COALESCE($3,users.user_type), updated_at=now()
        RETURNING id,status,email,user_type,created_at,updated_at`, [authid, email || null, user_type ?? null]);
      if (user.status !== 'ACTIVE') throw new ApiError(403, 'ACCOUNT_DISABLED', 'Cloud account is disabled.');
      stage = 'login.storage';
      await client.query('INSERT INTO storage_accounts(user_id,quota_bytes) VALUES($1,$2) ON CONFLICT DO NOTHING', [user.id, quota]);
      stage = 'login.session';
      const token = await issueTokens(client, { userId: user.id });
      stage = 'login.commit';
      return { ...token, user: {
        id: user.id, authid, provider, email: user.email,
        user_type: user.user_type, createdAt: user.created_at, updatedAt: user.updated_at,
      } };
    }));
  } catch (error) {
    const conflict = error as { code?: string; constraint?: string } | null;
    if (conflict?.code === '23505' && conflict.constraint === 'users_verified_email_unique') {
      return failure(new ApiError(409, 'EMAIL_ALREADY_LINKED', 'This email belongs to another account.'));
    }
    return failure(error, stage);
  }
}
