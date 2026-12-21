import { randomUUID, generateKeyPairSync, createSign } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import pg from 'pg';

if (!process.env.DATABASE_URL || !process.env.AUTH_JWT_ISSUER || !process.env.AUTH_JWT_AUDIENCE) throw Error('Set DATABASE_URL, AUTH_JWT_ISSUER and AUTH_JWT_AUDIENCE in .env.local first.');
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
appendFileSync('.env.local', `\nAUTH_JWT_PUBLIC_KEY="${publicPem.replaceAll('\n', '\\n')}"\n`);
const user = randomUUID(), session = randomUUID();
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: true } });
try {
  await db.query('INSERT INTO users(id) VALUES($1)', [user]);
  await db.query("INSERT INTO sessions(id,user_id,expires_at) VALUES($1,$2,now()+interval '1 day')", [session,user]);
  await db.query("INSERT INTO entitlements(user_id,status,quota_bytes,valid_until) VALUES($1,'ACTIVE',25000000000,now()+interval '1 day')", [user]);
  await db.query('INSERT INTO storage_accounts(user_id) VALUES($1)', [user]);
  const now = Math.floor(Date.now()/1000);
  const b64 = x => Buffer.from(JSON.stringify(x)).toString('base64url');
  const header = { alg: 'RS256', typ: 'JWT', kid: process.env.AUTH_JWT_KEY_ID };
  const data = `${b64(header)}.${b64({sub:user,sid:session,iss:process.env.AUTH_JWT_ISSUER,aud:process.env.AUTH_JWT_AUDIENCE,iat:now,exp:now+3600})}`;
  const signature = createSign('RSA-SHA256').update(data).end().sign(privateKey).toString('base64url');
  console.log(`TEST_TOKEN=${data}.${signature}`);
  console.log(`TEST_USER_ID=${user}`);
  console.log('Restart the development server to load the appended public key. Token expires in one hour.');
} finally { await db.end(); }
