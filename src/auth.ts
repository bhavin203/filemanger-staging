import { randomBytes, randomUUID } from 'node:crypto';
import { importPKCS8, jwtVerify, SignJWT } from 'jose';
import { ApiError, db, failure, hash, json, jwtSetting, owner, verificationKey } from './server';

import type { PoolClient } from 'pg';
import { z } from 'zod';
import { atomic, body, limit } from './account';

const expiresIn = 86_400;
const refreshInput = z.object({ refreshToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();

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

export async function issueTokens(client: PoolClient, identity: { userId: string } | { refreshToken: string }) {
  const refreshToken = randomBytes(32).toString('base64url');
  const digest = hash(refreshToken);
  // A conditional update consumes each token once, even during concurrent refreshes.
  const { rows: [session] } = 'userId' in identity
    ? await client.query(`
        INSERT INTO sessions(id,user_id,expires_at,refresh_hash,refresh_expires_at)
        VALUES(gen_random_uuid(),$1,now()+interval '24 hours',$2,now()+interval '720 hours')
        RETURNING id,user_id,refresh_expires_at`, [identity.userId, digest])
    : await client.query(`
        UPDATE sessions s SET refresh_hash=$2, expires_at=now()+interval '24 hours'
        FROM users u
        WHERE s.refresh_hash=$1 AND s.revoked_at IS NULL AND s.refresh_expires_at>clock_timestamp()
          AND s.user_id=u.id AND u.status='ACTIVE'
        RETURNING s.id,s.user_id,s.refresh_expires_at`, [hash(identity.refreshToken), digest]);
  if (!session) throw new ApiError(401, 'INVALID_REFRESH_TOKEN', 'Session unavailable. Sign in again.');
  const access = await signAccessToken(session.user_id, session.id);
  return { ...access, refreshToken, refreshExpiresAt: session.refresh_expires_at };
}

export async function refresh(req: Request) {
  try {
    await limit('refresh:' + (req.headers.get('x-vercel-forwarded-for') ?? 'local'), 30);
    const input = refreshInput.safeParse(await body(req));
    if (!input.success) throw new ApiError(400, 'INVALID_INPUT', 'Provide refreshToken.');
    return json(await atomic(client => issueTokens(client, input.data)));
  } catch (error) { return failure(error); }
}

export async function logout(req: Request) {
  try {
    const userId = await owner(req);
    const token = req.headers.get('authorization')!.slice(7);
    const { payload } = await jwtVerify(token, await verificationKey(), { algorithms: ['RS256'] });
    await db.query('UPDATE sessions SET revoked_at=now(),refresh_hash=NULL WHERE id=$1 AND user_id=$2', [payload.sid, userId]);
    return json({ loggedOut: true });
  } catch (error) { return failure(error); }
}
