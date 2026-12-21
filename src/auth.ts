import { randomUUID } from 'node:crypto';
import { importPKCS8, importSPKI, jwtVerify, SignJWT } from 'jose';
import { ApiError, db, failure, json, owner } from './server';

function setting(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Sign in is temporarily unavailable.');
  return value.replaceAll('\\n', '\n');
}

async function verificationKey() {
  return importSPKI(setting('AUTH_JWT_PUBLIC_KEY'), 'RS256');
}

export async function signAccessToken(userId: string, sessionId: string, expiresIn: number) {
  const key = await importPKCS8(setting('AUTH_SIGNING_PRIVATE_KEY'), 'RS256');
  const issuedAt = Math.floor(Date.now() / 1000);
  const issuer = setting('AUTH_JWT_ISSUER');
  const audience = setting('AUTH_JWT_AUDIENCE');
  const accessToken = await new SignJWT({ sid: sessionId })
    .setProtectedHeader({ alg: 'RS256', kid: process.env.AUTH_JWT_KEY_ID })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(userId)
    .setJti(randomUUID())
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + expiresIn)
    .sign(key);
  await jwtVerify(accessToken, await verificationKey(), { algorithms: ['RS256'], issuer, audience });
  return { accessToken, expiresIn, userId };
}

export async function logout(req: Request) {
  try {
    const userId = await owner(req);
    const token = req.headers.get('authorization')!.slice(7);
    const { payload } = await jwtVerify(token, await verificationKey(), { algorithms: ['RS256'] });
    await db.query('UPDATE sessions SET revoked_at=now() WHERE id=$1 AND user_id=$2', [payload.sid, userId]);
    return json({ loggedOut: true });
  } catch (error) { return failure(error); }
}
