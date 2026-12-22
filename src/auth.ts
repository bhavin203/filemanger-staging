import { randomBytes, randomUUID } from 'node:crypto';
import { importPKCS8, jwtVerify, SignJWT } from 'jose';
import { ApiError, db, failure, hash, json, jwtSetting, owner, verificationKey } from './server';

import type { PoolClient } from 'pg';
import { z } from 'zod';
import { atomic, body, limit } from './account';

const expiresIn = 86_400;
export const authIdSchema = z.string().regex(/^[A-Za-z0-9_.-]{1,255}$/).refine(id => id !== '.' && id !== '..');
const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const refreshInput = z.union([
  z.object({ authid: authIdSchema }).strict(),
  z.object({ refreshToken: tokenSchema }).strict(), // Existing clients
]);

export function sessionResponse(data: { refreshToken: string } | { loggedOut: true }) {
  const response = json(data);
  const token = 'refreshToken' in data ? data.refreshToken : '';
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  response.headers.append('Set-Cookie',
    `fm_refresh=${token}; Path=/api/v1/auth; HttpOnly; SameSite=Strict; Max-Age=${token ? 34560000 : 0}${secure}`);
  return response;
}

async function signAccessToken(userId: string, sessionId: string) {
  const pem = jwtSetting('AUTH_SIGNING_PRIVATE_KEY');
  let key;
  try {
    key = await importPKCS8(pem, 'RS256');
  } catch {
    throw new ApiError(503, 'INVALID_JWT_PRIVATE_KEY', 'Sign in is temporarily unavailable.');
  }
  const issuedAt = Math.floor(Date.now() / 1000);
  const issuer = jwtSetting('AUTH_JWT_ISSUER');
  const audience = jwtSetting('AUTH_JWT_AUDIENCE');
  const accessToken = await new SignJWT({ sid: sessionId })
    .setProtectedHeader({ alg: 'RS256', kid: process.env.AUTH_JWT_KEY_ID })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(userId)
    .setJti(randomUUID())
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + expiresIn)
    .sign(key);
  const publicKey = await verificationKey();
  try {
    await jwtVerify(accessToken, publicKey, { algorithms: ['RS256'], issuer, audience });
  } catch {
    throw new ApiError(503, 'JWT_KEY_PAIR_INVALID', 'Sign in is temporarily unavailable.');
  }
  return { accessToken, expiresIn, userId };
}

export async function issueTokens(client: PoolClient, identity: { userId: string } | { refreshToken: string; authid?: string }) {
  const refreshToken = randomBytes(32).toString('base64url');
  const digest = hash(refreshToken);
  // Honor existing expiry dates until the first rotation, so expired tokens stay invalid.
  // A conditional update consumes each token once, even during concurrent refreshes.
  const { rows: [session] } = 'userId' in identity
    ? await client.query(`
        INSERT INTO sessions(id,user_id,expires_at,refresh_hash)
        VALUES(gen_random_uuid(),$1,now()+interval '24 hours',$2)
        RETURNING id,user_id`, [identity.userId, digest])
    : await client.query(`
        UPDATE sessions s SET refresh_hash=$2, refresh_expires_at=NULL, expires_at=now()+interval '24 hours'
        FROM users u
        WHERE s.refresh_hash=$1 AND s.revoked_at IS NULL
          AND (s.refresh_expires_at IS NULL OR s.refresh_expires_at>clock_timestamp())
          AND s.user_id=u.id AND u.status='ACTIVE'
          AND ($3::text IS NULL OR u.apple_sub=$3 OR u.google_sub=$3)
        RETURNING s.id,s.user_id`, [hash(identity.refreshToken), digest, identity.authid ?? null]);
  if (!session) throw new ApiError(401, 'INVALID_REFRESH_TOKEN', 'Session unavailable. Sign in again.');
  const access = await signAccessToken(session.user_id, session.id);
  return { ...access, refreshToken };
}

export async function refresh(req: Request) {
  try {
    await limit('refresh:' + (req.headers.get('x-vercel-forwarded-for') ?? 'local'), 30);
    const input = refreshInput.safeParse(await body(req));
    if (!input.success) throw new ApiError(400, 'INVALID_INPUT', 'Provide authid.');
    if ('refreshToken' in input.data) {
      const legacy = input.data;
      return sessionResponse(await atomic(client => issueTokens(client, legacy)));
    }
    const { authid } = input.data;
    const cookie = /(?:^|;\s*)fm_refresh=([^;]+)/.exec(req.headers.get('cookie') ?? '')?.[1];
    const refreshToken = tokenSchema.safeParse(cookie).data;
    if (!refreshToken) throw new ApiError(401, 'SESSION_REQUIRED', 'Sign in again with cookies enabled.');
    return sessionResponse(await atomic(client => issueTokens(client, { authid, refreshToken })));
  } catch (error) { return failure(error); }
}

export async function logout(req: Request) {
  try {
    const userId = await owner(req);
    const token = req.headers.get('authorization')!.slice(7);
    const { payload } = await jwtVerify(token, await verificationKey(), { algorithms: ['RS256'] });
    await db.query('UPDATE sessions SET revoked_at=now(),refresh_hash=NULL WHERE id=$1 AND user_id=$2', [payload.sid, userId]);
    return sessionResponse({ loggedOut: true });
  } catch (error) { return failure(error); }
}
