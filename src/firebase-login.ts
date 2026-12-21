import { importX509, jwtVerify, type JWTPayload } from 'jose';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { atomic, body, limit } from './account';
import { signAccessToken } from './auth';
import { ApiError, failure, json } from './server';

const sessionSeconds = 86_400;
const uidSchema = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/).refine(uid => uid !== '.' && uid !== '..');
const loginInput = z.object({
  provider: z.enum(['apple', 'google']),
  authid: uidSchema,
  email: z.email().optional(),
  user_type: z.string().max(32).optional(),
}).strict();
const refreshInput = z.object({ authid: uidSchema }).strict();
const providers = { 'apple.com': 'apple', 'google.com': 'google' } as const;

let certificates: { values: Record<string, string>; expires: number } | undefined;
let certificateRequest: Promise<Record<string, string>> | undefined;

async function firebaseCertificates() {
  if (certificates && certificates.expires > Date.now()) return certificates.values;
  certificateRequest ??= (async () => {
    try {
      const response = await fetch(
        'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com',
        { signal: AbortSignal.timeout(5000) },
      );
      if (!response.ok) throw new Error('Certificate fetch failed');
      const values = z.record(z.string(), z.string()).parse(await response.json());
      const maxAge = Number(/(?:^|,\s*)max-age=(\d+)/i.exec(response.headers.get('cache-control') ?? '')?.[1] ?? 0);
      certificates = { values, expires: Date.now() + maxAge * 1000 };
      return values;
    } catch {
      throw new ApiError(503, 'FIREBASE_UNAVAILABLE', 'Firebase verification is temporarily unavailable.');
    }
  })().finally(() => { certificateRequest = undefined; });
  return certificateRequest;
}

async function verifyFirebase(req: Request, authid: string) {
  const token = /^Bearer (\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  if (!token || token.length > 16384) throw new ApiError(401, 'FIREBASE_TOKEN_REQUIRED', 'Send a Firebase ID token.');
  const project = process.env.FIREBASE_PROJECT_ID?.trim();
  if (!project) throw new ApiError(503, 'FIREBASE_UNAVAILABLE', 'Firebase sign-in is not configured.');
  let identity: JWTPayload;
  try {
    const verified = await jwtVerify(token, async ({ kid }) => {
      if (!kid) throw new Error('Missing key ID');
      const keys = await firebaseCertificates();
      if (!Object.hasOwn(keys, kid)) throw new Error('Unknown key ID');
      return importX509(keys[kid], 'RS256');
    }, {
      algorithms: ['RS256'],
      audience: project,
      issuer: `https://securetoken.google.com/${project}`,
      requiredClaims: ['sub', 'exp', 'iat', 'auth_time'],
    });
    identity = verified.payload;
    const now = Math.floor(Date.now() / 1000);
    if (identity.aud !== project || !Number.isSafeInteger(identity.iat) || identity.iat! > now
      || typeof identity.auth_time !== 'number' || !Number.isSafeInteger(identity.auth_time)
      || identity.auth_time > now) throw new Error('Invalid Firebase claims');
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(401, 'FIREBASE_TOKEN_INVALID', 'Get a fresh Firebase ID token and try again.');
  }
  if (identity.sub !== authid) throw new ApiError(401, 'AUTH_ID_MISMATCH', 'Firebase user does not match authid.');
  const source = z.object({ sign_in_provider: z.string() }).safeParse(identity.firebase).data?.sign_in_provider;
  if (source !== 'apple.com' && source !== 'google.com') {
    throw new ApiError(403, 'UNSUPPORTED_PROVIDER', 'Sign in with Apple or Google.');
  }
  const email = identity.email_verified === true ? z.email().safeParse(identity.email).data ?? null : null;
  return { uid: authid, provider: providers[source], email };
}

function firebaseError(error: unknown) {
  const conflict = error as { code?: string; constraint?: string } | null;
  if (conflict?.code === '23505' && conflict.constraint === 'users_verified_email_unique') {
    return failure(new ApiError(409, 'EMAIL_ALREADY_LINKED', 'This email already belongs to a cloud account. Sign in through the original account.'));
  }
  return failure(error);
}

async function startSession(client: PoolClient, userId: string) {
  const { rows: [session] } = await client.query(
    "INSERT INTO sessions(id,user_id,expires_at) VALUES(gen_random_uuid(),$1,now()+interval '24 hours') RETURNING id",
    [userId],
  );
  return signAccessToken(userId, session.id, sessionSeconds);
}

export async function firebaseLogin(req: Request) {
  try {
    await limit('firebase-login:' + (req.headers.get('x-vercel-forwarded-for') ?? 'local'), 30);
    const input = loginInput.safeParse(await body(req));
    if (!input.success) throw new ApiError(400, 'INVALID_INPUT', 'Provide provider and authid. Use email for the optional email field.');
    const identity = await verifyFirebase(req, input.data.authid);
    if (identity.provider !== input.data.provider) throw new ApiError(400, 'PROVIDER_MISMATCH', 'Provider does not match Firebase sign-in.');
    if (input.data.email && input.data.email.toLowerCase() !== identity.email?.toLowerCase()) {
      throw new ApiError(400, 'EMAIL_MISMATCH', 'Email does not match the verified Firebase email. Omit it if unavailable.');
    }
    const quota = z.string().regex(/^[1-9]\d{0,17}$/).parse(process.env.FIREBASE_CLOUD_QUOTA_BYTES ?? '5000000000');
    return json(await atomic(async client => {
      const { rows: [user] } = await client.query(`
        INSERT INTO users(id,firebase_uid,firebase_provider,email,created_at,updated_at)
        VALUES(gen_random_uuid(),$1,$2,$3,now(),now())
        ON CONFLICT(firebase_uid) DO UPDATE SET
          firebase_provider=excluded.firebase_provider, email=excluded.email, updated_at=now()
        RETURNING id,status,email,user_type,created_at,updated_at`,
      [identity.uid, identity.provider, identity.email]);
      if (user.status !== 'ACTIVE') throw new ApiError(403, 'ACCOUNT_DISABLED', 'Cloud account is disabled.');
      await client.query('INSERT INTO storage_accounts(user_id,quota_bytes) VALUES($1,$2) ON CONFLICT DO NOTHING', [user.id, quota]);
      const session = await startSession(client, user.id);
      return { ...session, user: {
        id: user.id, authid: identity.uid, provider: identity.provider, email: user.email,
        user_type: user.user_type, createdAt: user.created_at, updatedAt: user.updated_at,
      } };
    }));
  } catch (error) { return firebaseError(error); }
}

export async function firebaseRefresh(req: Request) {
  try {
    await limit('firebase-refresh:' + (req.headers.get('x-vercel-forwarded-for') ?? 'local'), 30);
    const input = refreshInput.safeParse(await body(req));
    if (!input.success) throw new ApiError(400, 'INVALID_INPUT', 'Provide authid.');
    const identity = await verifyFirebase(req, input.data.authid);
    return json(await atomic(async client => {
      const { rows: [user] } = await client.query('SELECT id,status FROM users WHERE firebase_uid=$1 FOR SHARE', [identity.uid]);
      if (!user) throw new ApiError(404, 'LOGIN_REQUIRED', 'Log in before refreshing.');
      if (user.status !== 'ACTIVE') throw new ApiError(403, 'ACCOUNT_DISABLED', 'Cloud account is disabled.');
      return startSession(client, user.id);
    }));
  } catch (error) { return firebaseError(error); }
}
